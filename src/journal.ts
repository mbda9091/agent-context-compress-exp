import {
  appendFile,
  mkdir,
  readFile,
  readdir,
  rename,
  truncate,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';

import { parseResultsJsonl } from './report.ts';
import type {
  AttemptResult,
  AttemptStage,
  Branch,
  EvidenceRef,
  GroupId,
} from './protocol.ts';

export type AttemptMarker = {
  runId: string;
  group: GroupId;
  branch: Branch;
  attempt: number;
  startedAt: string;
  stage: AttemptStage;
};

export type AttemptPaths = {
  attemptDir: string;
  evidenceDir: string;
  workDir: string;
  markerPath: string;
  evidenceRef: EvidenceRef;
};

const GROUPS: readonly GroupId[] = [
  'codex-native',
  'dsh-default',
  'dsh-retain-20k',
  'pi-default',
];
const BRANCHES: readonly Branch[] = ['empty', 'before', 'after'];
const STAGES: readonly AttemptStage[] = [
  'prepare',
  'import',
  'compact',
  'probe',
  'score',
  'done',
];

export function attemptPaths(
  runDir: string,
  group: GroupId,
  branch: Branch,
  attempt: number,
): AttemptPaths {
  const relative = `evidence/${group}/${branch}/${attempt}`;
  const attemptDir = join(runDir, relative);
  return {
    attemptDir,
    evidenceDir: attemptDir,
    workDir: join(runDir, 'work', group, branch, String(attempt)),
    markerPath: join(attemptDir, 'attempt.json'),
    evidenceRef: {
      path: `${relative}/attempt.json`,
      selector: null,
    },
  };
}

export async function writeFileAtomic(
  filePath: string,
  content: string,
): Promise<void> {
  const temporary = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  try {
    await writeFile(temporary, content, 'utf8');
    await rename(temporary, filePath);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

export async function writeAttemptMarker(
  paths: AttemptPaths,
  marker: AttemptMarker,
): Promise<void> {
  await mkdir(paths.evidenceDir, { recursive: true });
  await mkdir(paths.workDir, { recursive: true });
  await writeFileAtomic(
    paths.markerPath,
    JSON.stringify(marker, null, 2) + '\n',
  );
}

export async function appendResult(
  resultsPath: string,
  result: AttemptResult,
): Promise<void> {
  await appendFile(resultsPath, JSON.stringify(result) + '\n', 'utf8');
}

/**
 * Read completed result rows and compensate an unterminated tail from attempt
 * markers. Invalid complete lines are still reported through parseResultsJsonl.
 */
export async function recoverResults(
  runDir: string,
  runId: string,
  promptSha256: string,
): Promise<AttemptResult[]> {
  const resultsPath = join(runDir, 'results.jsonl');
  let bytes = Buffer.alloc(0);
  try {
    bytes = await readFile(resultsPath);
  } catch (error) {
    if (!isNotFound(error)) {
      throw error;
    }
  }

  const truncated = bytes.length > 0 && bytes[bytes.length - 1] !== 0x0a;
  const lastNewline = truncated ? bytes.lastIndexOf(0x0a) : bytes.length - 1;
  const cutoff = truncated ? lastNewline + 1 : bytes.length;
  const completeText = bytes.subarray(0, cutoff).toString('utf8');
  const results = parseResultsJsonl(completeText, runId);

  if (truncated) {
    await truncate(resultsPath, cutoff);
  }

  const markers = await readAttemptMarkers(runDir, runId);
  const keys = new Set(results.map(resultKey));
  const missing: AttemptResult[] = [];
  for (const { marker, paths } of markers) {
    const key = `${marker.group}/${marker.branch}/${marker.attempt}`;
    if (keys.has(key)) {
      continue;
    }
    keys.add(key);
    missing.push({
      schemaVersion: 1,
      runId,
      group: marker.group,
      branch: marker.branch,
      attempt: marker.attempt,
      startedAt: marker.startedAt,
      endedAt: new Date().toISOString(),
      status: 'missing',
      stage: marker.stage,
      sessionId: null,
      promptSha256,
      history: null,
      compaction: null,
      probe: null,
      score: null,
      error: {
        code: 'INTERRUPTED_BEFORE_WRITE',
        message: 'INTERRUPTED_BEFORE_WRITE',
      },
      evidence: [paths.evidenceRef],
    });
  }

  missing.sort(compareAttempts);
  for (const result of missing) {
    await appendResult(resultsPath, result);
    results.push(result);
  }
  return results;
}

async function readAttemptMarkers(
  runDir: string,
  runId: string,
): Promise<Array<{ marker: AttemptMarker; paths: AttemptPaths }>> {
  const evidenceRoot = join(runDir, 'evidence');
  let groupEntries;
  try {
    groupEntries = await readdir(evidenceRoot, { withFileTypes: true });
  } catch (error) {
    if (isNotFound(error)) {
      return [];
    }
    throw error;
  }

  const markers: Array<{ marker: AttemptMarker; paths: AttemptPaths }> = [];
  for (const groupEntry of groupEntries) {
    if (!groupEntry.isDirectory() || !isGroupId(groupEntry.name)) {
      continue;
    }
    const group = groupEntry.name;
    const branchEntries = await readdir(join(evidenceRoot, group), {
      withFileTypes: true,
    });
    for (const branchEntry of branchEntries) {
      if (!branchEntry.isDirectory() || !isBranch(branchEntry.name)) {
        continue;
      }
      const branch = branchEntry.name;
      const attemptEntries = await readdir(
        join(evidenceRoot, group, branch),
        { withFileTypes: true },
      );
      for (const attemptEntry of attemptEntries) {
        if (!attemptEntry.isDirectory()) {
          continue;
        }
        const directoryAttempt = Number(attemptEntry.name);
        if (!isPositiveInteger(directoryAttempt)) {
          continue;
        }
        const paths = attemptPaths(runDir, group, branch, directoryAttempt);
        let markerText: string;
        try {
          markerText = await readFile(paths.markerPath, 'utf8');
        } catch (error) {
          if (isNotFound(error)) {
            continue;
          }
          throw error;
        }
        let value: unknown;
        try {
          value = JSON.parse(markerText);
        } catch {
          throw new Error('attempt marker is not valid JSON');
        }
        if (!isRecord(value)) {
          throw new Error('attempt marker must be an object');
        }
        if (value.runId !== undefined && value.runId !== runId) {
          throw new Error('attempt marker runId does not match');
        }
        if (value.group !== undefined && value.group !== group) {
          throw new Error('attempt marker group does not match its path');
        }
        if (value.branch !== undefined && value.branch !== branch) {
          throw new Error('attempt marker branch does not match its path');
        }
        const attempt = isPositiveInteger(value.attempt)
          ? value.attempt
          : directoryAttempt;
        if (attempt !== directoryAttempt) {
          throw new Error('attempt marker attempt does not match its path');
        }
        const startedAt =
          typeof value.startedAt === 'string'
            ? value.startedAt
            : new Date().toISOString();
        const stage = isStage(value.stage) ? value.stage : 'prepare';
        markers.push({
          marker: { runId, group, branch, attempt, startedAt, stage },
          paths,
        });
      }
    }
  }
  markers.sort((left, right) =>
    compareAttempts(left.marker, right.marker),
  );
  return markers;
}

function compareAttempts(
  left: { group: GroupId; branch: Branch; attempt: number },
  right: { group: GroupId; branch: Branch; attempt: number },
): number {
  const groupDiff = GROUPS.indexOf(left.group) - GROUPS.indexOf(right.group);
  if (groupDiff !== 0) {
    return groupDiff;
  }
  const branchDiff =
    BRANCHES.indexOf(left.branch) - BRANCHES.indexOf(right.branch);
  if (branchDiff !== 0) {
    return branchDiff;
  }
  return left.attempt - right.attempt;
}

function resultKey(result: AttemptResult): string {
  return `${result.group}/${result.branch}/${result.attempt}`;
}

function isGroupId(value: string): value is GroupId {
  return (GROUPS as readonly string[]).includes(value);
}

function isBranch(value: string): value is Branch {
  return (BRANCHES as readonly string[]).includes(value);
}

function isStage(value: unknown): value is AttemptStage {
  return typeof value === 'string' && (STAGES as readonly string[]).includes(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}
