import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Tiktoken } from 'js-tiktoken/lite';
import o200kBase from 'js-tiktoken/ranks/o200k_base';

import { AdapterError } from './protocol.ts';
import type {
  Adapter,
  AttemptResult,
  AttemptStage,
  AttemptStatus,
  Branch,
  Compaction,
  EvidenceRef,
  GroupId,
  HistoryCheck,
  HistoryMessage,
  ImportedMessage,
  Probe,
  QuestionScore,
  QuestionSection,
  RequestCheck,
  Route,
  SampleMessage,
  Session,
} from './protocol.ts';
import {
  appendResult,
  attemptPaths,
  recoverResults,
  writeAttemptMarker,
  writeFileAtomic,
  type AttemptPaths,
} from './journal.ts';
import {
  renderSummary,
  resolveQuestionSections,
  scoreAnswer,
  selectAttempts,
} from './report.ts';
import { loadSample, type LoadedSample } from './sample.ts';

export const GROUP_IDS: readonly GroupId[] = [
  'codex-native',
  'dsh-default',
  'dsh-retain-20k',
  'pi-default',
];
export const BRANCH_ORDER: readonly Branch[] = ['empty', 'before', 'after'];
export const DEFAULT_TIMEOUTS: TimeoutConfig = {
  prepare: 30_000,
  compact: 600_000,
  probe: 300_000,
};
const CLOSE_TIMEOUT_MS = 1_000;

const COMPACTION_KINDS: Record<GroupId, Compaction['kind']> = {
  'codex-native': 'codex-remote-v2',
  'dsh-default': 'dsh-basic',
  'dsh-retain-20k': 'dsh-basic',
  'pi-default': 'pi-builtin',
};
const COMPACTION_SETTINGS: Record<
  GroupId,
  { kind: Compaction['kind']; retainTokens: number | null }
> = {
  'codex-native': { kind: 'codex-remote-v2', retainTokens: null },
  'dsh-default': { kind: 'dsh-basic', retainTokens: null },
  'dsh-retain-20k': { kind: 'dsh-basic', retainTokens: 20_000 },
  'pi-default': { kind: 'pi-builtin', retainTokens: null },
};

export type RunMode = 'offline' | 'smoke' | 'full';

export type TimeoutConfig = {
  prepare: number;
  compact: number;
  probe: number;
};

export type RunSelection = {
  firstMessage: number;
  lastMessage: number;
  questionIds: readonly string[];
};

export type RunInput = {
  sampleDir: string;
  mode: RunMode;
  implementationRef: string;
  adapterConfigSha256: string;
  model?: { id: string; effort: string };
  smoke?: RunSelection;
  timeoutMs?: Partial<TimeoutConfig>;
  runsDir?: string;
  resume?: string;
};

export type ExperimentAdapters = Record<GroupId, Adapter>;

export type RunConfig = {
  schemaVersion: 1;
  mode: RunMode;
  model: { id: string; effort: string } | null;
  adapterConfigSha256: string;
  smoke: {
    firstMessage: number;
    lastMessage: number;
    questionIds: string[];
  } | null;
  timeoutMs: TimeoutConfig;
};

export type RunSampleManifest = {
  historySha256: string;
  questionsSha256: string;
  answersSha256: string;
  selectedHistorySha256: string;
  promptSha256: string;
  messages: number;
  questionIds: string[];
  selection: {
    firstMessage: number;
    lastMessage: number;
    questionIds: string[];
  } | null;
};

export type RunGroupManifest = {
  version: string | null;
  route: Route | null;
  routeError: string | null;
  routeStatus: 'failed' | 'missing' | null;
  compaction: {
    kind: Compaction['kind'];
    retainTokens: number | null;
  };
};

export type RunManifest = {
  schemaVersion: 1;
  runId: string;
  mode: RunMode;
  startedAt: string;
  implementationRef: string;
  adapterConfigSha256: string;
  configSha256: string;
  nodeVersion: string;
  config: RunConfig;
  sample: RunSampleManifest;
  groups: Record<GroupId, RunGroupManifest>;
};

export type RunOutcome = {
  runId: string;
  runDir: string;
  manifest: RunManifest;
  results: AttemptResult[];
  summary: string;
};

export class RunError extends Error {
  code: string;

  constructor(code: string, message = code) {
    super(message);
    this.name = 'RunError';
    this.code = code;
  }
}

type NormalizedInput = {
  config: RunConfig;
  configSha256: string;
  implementationRef: string;
};

type RunContext = {
  adapters: ExperimentAdapters;
  config: RunConfig;
  sample: LoadedSample;
  sections: Record<string, QuestionSection>;
  selectedHistorySha256: string;
  historyTokens: number;
  runId: string;
  runDir: string;
  resultsPath: string;
  manifest: RunManifest;
  results: AttemptResult[];
  selected: Map<string, AttemptResult | null>;
  nextAttempts: Map<string, number>;
  cleanup: Promise<void>[];
};

type AttemptState = {
  group: GroupId;
  branch: Branch;
  attempt: number;
  startedAt: string;
  paths: AttemptPaths;
  session: Session | null;
  sessionId: string | null;
  status: AttemptStatus | null;
  stage: AttemptStage;
  error: { code: string; message: string } | null;
  history: HistoryCheck | null;
  historyOk: boolean;
  compaction: Compaction | null;
  probe: Probe | null;
  score: QuestionScore[] | null;
  evidence: EvidenceRef[];
};

type Failure = {
  status: 'failed' | 'missing';
  code: string;
};

type ProbeIssue = Failure;

type CapturedError = Failure & {
  probe: Probe | null;
  compaction: Compaction | null;
  evidence: EvidenceRef[];
};

class OperationTimeout extends Error {
  constructor() {
    super('TIMEOUT');
    this.name = 'OperationTimeout';
  }
}

let tokenizer: Tiktoken | null = null;

export async function runExperiment(
  input: RunInput,
  adapters: ExperimentAdapters,
): Promise<RunOutcome> {
  const normalized = normalizeInput(input);
  const sample = await loadSample(
    input.sampleDir,
    normalized.config.smoke ?? undefined,
  );
  const fullHistory = sample.fullMessages ?? sample.messages;
  const sections = resolveQuestionSections(fullHistory, sample.answers);
  const selectedHistorySha256 = hashHistory(sample.messages);
  const historyTokens = countHistoryTokens(sample.messages);
  const runsDir = resolve(input.runsDir ?? 'runs');

  let runId: string;
  let runDir: string;
  let manifest: RunManifest;
  let results: AttemptResult[];

  if (input.resume !== undefined) {
    runId = input.resume;
    runDir = resolve(runsDir, runId);
    manifest = await readManifest(runDir);
    assertResume(manifest, runId, normalized, sample, selectedHistorySha256);
    results = await recoverResults(runDir, runId, sample.promptSha256);
  } else {
    const created = await createRunDir(runsDir);
    runId = created.runId;
    runDir = created.runDir;
    manifest = createManifest(
      runId,
      normalized,
      sample,
      selectedHistorySha256,
    );
    await writeManifest(runDir, manifest);
    results = [];
  }

  const ctx: RunContext = {
    adapters,
    config: normalized.config,
    sample,
    sections,
    selectedHistorySha256,
    historyTokens,
    runId,
    runDir,
    resultsPath: join(runDir, 'results.jsonl'),
    manifest,
    results,
    selected: initialSelection(results),
    nextAttempts: initialNextAttempts(results),
    cleanup: [],
  };

  const previousGroups = manifest.groups;
  const nextGroups = await preflight(ctx);
  manifest.groups = mergePreflightGroups(
    ctx,
    previousGroups,
    nextGroups,
    input.resume !== undefined,
  );
  await writeManifest(runDir, manifest);

  for (const group of GROUP_IDS) {
    if (manifest.groups[group].routeError !== null) {
      await recordGroupFailure(ctx, group);
    }
  }

  const realMode = ctx.config.mode !== 'offline';
  const blocked =
    realMode &&
    GROUP_IDS.some((group) => manifest.groups[group].routeError !== null);
  if (blocked) {
    for (const group of GROUP_IDS) {
      if (manifest.groups[group].routeError === null) {
        await recordNotRunGroup(ctx, group);
      }
    }
  } else {
    for (const group of GROUP_IDS) {
      if (manifest.groups[group].routeError === null) {
        await runEmptyGroup(ctx, group);
      }
    }
    for (const group of GROUP_IDS) {
      if (manifest.groups[group].routeError !== null) {
        continue;
      }
      const empty = ctx.selected.get(resultKey(group, 'empty'));
      const route = manifest.groups[group].route;
      if (
        empty?.status === 'ok' &&
        empty.probe !== null &&
        route !== null
      ) {
        manifest.groups[group].route = mergeRouteCapabilities(
          route,
          empty.probe.actualRoute,
        );
      }
    }
    await writeManifest(runDir, manifest);

    for (const group of GROUP_IDS) {
      if (manifest.groups[group].routeError === null) {
        await runPairGroup(ctx, group);
      }
    }
  }

  while (ctx.cleanup.length > 0) {
    await Promise.allSettled(ctx.cleanup.splice(0));
  }
  const resultsText = await readResultsText(ctx.resultsPath);
  const summary = renderSummary(manifest, resultsText);
  await writeFile(join(runDir, 'summary.md'), summary, 'utf8');

  return {
    runId,
    runDir,
    manifest,
    results: ctx.results,
    summary,
  };
}

function normalizeInput(input: RunInput): NormalizedInput {
  if (input === null || typeof input !== 'object') {
    throw new RunError('INPUT_INVALID', 'run input must be an object');
  }
  if (input.mode !== 'offline' && input.mode !== 'smoke' && input.mode !== 'full') {
    throw new RunError('INPUT_INVALID', 'mode must be offline, smoke, or full');
  }
  if (typeof input.sampleDir !== 'string' || input.sampleDir.length === 0) {
    throw new RunError('INPUT_INVALID', 'sampleDir must be a non-empty string');
  }
  if (
    typeof input.implementationRef !== 'string' ||
    input.implementationRef.length === 0 ||
    typeof input.adapterConfigSha256 !== 'string' ||
    input.adapterConfigSha256.length === 0
  ) {
    throw new RunError(
      'INPUT_INVALID',
      'implementationRef and adapterConfigSha256 must be non-empty strings',
    );
  }

  let model: RunConfig['model'] = null;
  if (input.model !== undefined) {
    if (
      !isRecord(input.model) ||
      typeof input.model.id !== 'string' ||
      input.model.id.length === 0 ||
      typeof input.model.effort !== 'string' ||
      input.model.effort.length === 0
    ) {
      throw new RunError(
        'INPUT_INVALID',
        'model.id and model.effort must be non-empty strings',
      );
    }
    model = { id: input.model.id, effort: input.model.effort };
  }
  if (input.mode !== 'offline' && model === null) {
    throw new RunError(
      'INPUT_INVALID',
      'model.id and model.effort are required for smoke and full modes',
    );
  }

  let smoke: RunConfig['smoke'] = null;
  if (input.smoke !== undefined) {
    if (
      !isRecord(input.smoke) ||
      !isPositiveInteger(input.smoke.firstMessage) ||
      !isPositiveInteger(input.smoke.lastMessage) ||
      input.smoke.firstMessage > input.smoke.lastMessage ||
      !Array.isArray(input.smoke.questionIds) ||
      input.smoke.questionIds.length === 0 ||
      input.smoke.questionIds.some(
        (questionId) => typeof questionId !== 'string' || questionId.length === 0,
      )
    ) {
      throw new RunError('INPUT_INVALID', 'smoke selection is invalid');
    }
    const questionIds = [...input.smoke.questionIds];
    if (new Set(questionIds).size !== questionIds.length) {
      throw new RunError('INPUT_INVALID', 'smoke questionIds must be unique');
    }
    questionIds.sort();
    smoke = {
      firstMessage: input.smoke.firstMessage,
      lastMessage: input.smoke.lastMessage,
      questionIds,
    };
  }
  if (input.mode === 'smoke' && smoke === null) {
    throw new RunError('INPUT_INVALID', 'smoke selection is required in smoke mode');
  }

  const timeoutMs = normalizeTimeouts(input.timeoutMs);
  if (
    input.runsDir !== undefined &&
    (typeof input.runsDir !== 'string' || input.runsDir.length === 0)
  ) {
    throw new RunError('INPUT_INVALID', 'runsDir must be a non-empty string');
  }
  if (
    input.resume !== undefined &&
    (typeof input.resume !== 'string' ||
      input.resume.length === 0 ||
      input.resume === '.' ||
      input.resume === '..' ||
      input.resume.includes('/') ||
      input.resume.includes('\\'))
  ) {
    throw new RunError('INPUT_INVALID', 'resume must be a run ID');
  }

  const config: RunConfig = {
    schemaVersion: 1,
    mode: input.mode,
    model,
    adapterConfigSha256: input.adapterConfigSha256,
    smoke,
    timeoutMs,
  };
  return {
    config,
    configSha256: sha256Hex(JSON.stringify(config)),
    implementationRef: input.implementationRef,
  };
}

function normalizeTimeouts(input: Partial<TimeoutConfig> | undefined): TimeoutConfig {
  const timeoutMs = { ...DEFAULT_TIMEOUTS };
  if (input !== undefined) {
    if (!isRecord(input)) {
      throw new RunError('INPUT_INVALID', 'timeoutMs must be an object');
    }
    for (const key of ['prepare', 'compact', 'probe'] as const) {
      const value = input[key];
      if (value !== undefined) {
        if (!isPositiveInteger(value)) {
          throw new RunError(
            'INPUT_INVALID',
            `timeoutMs.${key} must be a positive integer`,
          );
        }
        timeoutMs[key] = value;
      }
    }
  }
  return timeoutMs;
}

function createManifest(
  runId: string,
  normalized: NormalizedInput,
  sample: LoadedSample,
  selectedHistorySha256: string,
): RunManifest {
  return {
    schemaVersion: 1,
    runId,
    mode: normalized.config.mode,
    startedAt: new Date().toISOString(),
    implementationRef: normalized.implementationRef,
    adapterConfigSha256: normalized.config.adapterConfigSha256,
    configSha256: normalized.configSha256,
    nodeVersion: process.version,
    config: normalized.config,
    sample: {
      historySha256: sample.historySha256,
      questionsSha256: sample.questionsSha256,
      answersSha256: sample.answersSha256,
      selectedHistorySha256,
      promptSha256: sample.promptSha256,
      messages: sample.messages.length,
      questionIds: Object.keys(sample.questions).sort(),
      selection: normalized.config.smoke
        ? {
            firstMessage: normalized.config.smoke.firstMessage,
            lastMessage: normalized.config.smoke.lastMessage,
            questionIds: [...normalized.config.smoke.questionIds],
          }
        : null,
    },
    groups: initialGroups(),
  };
}

function initialGroups(): Record<GroupId, RunGroupManifest> {
  const groups = {} as Record<GroupId, RunGroupManifest>;
  for (const group of GROUP_IDS) {
    groups[group] = {
      version: null,
      route: null,
      routeError: null,
      routeStatus: null,
      compaction: { ...COMPACTION_SETTINGS[group] },
    };
  }
  return groups;
}

async function createRunDir(
  runsDir: string,
): Promise<{ runId: string; runDir: string }> {
  await mkdir(runsDir, { recursive: true });
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const stamp = new Date()
      .toISOString()
      .replace(/[-:.TZ]/g, '')
      .slice(0, 14);
    const runId = `run-${stamp}-${randomUUID().slice(0, 8)}`;
    const runDir = join(runsDir, runId);
    try {
      await mkdir(runDir);
      return { runId, runDir };
    } catch (error) {
      if (!isAlreadyExists(error)) {
        throw error;
      }
    }
  }
  throw new RunError('RUN_ID_COLLISION', 'could not create a unique run directory');
}

async function writeManifest(runDir: string, manifest: RunManifest): Promise<void> {
  await writeFileAtomic(
    join(runDir, 'manifest.json'),
    JSON.stringify(manifest, null, 2) + '\n',
  );
}

async function readManifest(runDir: string): Promise<RunManifest> {
  let text: string;
  try {
    text = await readFile(join(runDir, 'manifest.json'), 'utf8');
  } catch (error) {
    if (isNotFound(error)) {
      throw new RunError('RESUME_NOT_FOUND', 'resume manifest not found');
    }
    throw error;
  }

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new RunError('RESUME_MANIFEST_INVALID', 'resume manifest is not valid JSON');
  }
  if (
    !isRecord(value) ||
    value.schemaVersion !== 1 ||
    typeof value.runId !== 'string' ||
    typeof value.startedAt !== 'string' ||
    typeof value.implementationRef !== 'string' ||
    typeof value.adapterConfigSha256 !== 'string' ||
    typeof value.configSha256 !== 'string' ||
    !isRecord(value.sample)
  ) {
    throw new RunError('RESUME_MANIFEST_INVALID', 'resume manifest is invalid');
  }

  const groups = isRecord(value.groups) ? value.groups : {};
  for (const group of GROUP_IDS) {
    if (!isRecord(groups[group])) {
      groups[group] = {
        version: null,
        route: null,
        routeError: null,
        routeStatus: null,
        compaction: { ...COMPACTION_SETTINGS[group] },
      };
    }
  }
  value.groups = groups;
  return value as unknown as RunManifest;
}

function assertResume(
  manifest: RunManifest,
  runId: string,
  normalized: NormalizedInput,
  sample: LoadedSample,
  selectedHistorySha256: string,
): void {
  if (manifest.runId !== runId) {
    throw new RunError('RESUME_MANIFEST_INVALID', 'resume manifest runId does not match');
  }
  if (manifest.implementationRef !== normalized.implementationRef) {
    throw new RunError(
      'RESUME_IMPLEMENTATION_MISMATCH',
      'resume implementation ref does not match',
    );
  }
  if (
    manifest.adapterConfigSha256 !== normalized.config.adapterConfigSha256
  ) {
    throw new RunError(
      'RESUME_ADAPTER_CONFIG_MISMATCH',
      'resume adapter config digest does not match',
    );
  }
  if (manifest.configSha256 !== normalized.configSha256) {
    throw new RunError(
      'RESUME_CONFIG_MISMATCH',
      'resume config digest does not match',
    );
  }
  if (
    manifest.sample.historySha256 !== sample.historySha256 ||
    manifest.sample.questionsSha256 !== sample.questionsSha256 ||
    manifest.sample.answersSha256 !== sample.answersSha256
  ) {
    throw new RunError(
      'RESUME_SAMPLE_MISMATCH',
      'resume sample hashes do not match',
    );
  }
  if (manifest.sample.promptSha256 !== sample.promptSha256) {
    throw new RunError(
      'RESUME_PROMPT_MISMATCH',
      'resume prompt hash does not match',
    );
  }
  if (
    typeof manifest.sample.selectedHistorySha256 === 'string' &&
    manifest.sample.selectedHistorySha256 !== selectedHistorySha256
  ) {
    throw new RunError(
      'RESUME_SAMPLE_MISMATCH',
      'resume selected history hash does not match',
    );
  }
}

async function preflight(
  ctx: RunContext,
): Promise<Record<GroupId, RunGroupManifest>> {
  const groups = initialGroups();
  for (const group of GROUP_IDS) {
    const entry = groups[group];
    const adapter = ctx.adapters?.[group];
    if (adapter === undefined) {
      entry.routeError = 'ADAPTER_MISSING';
      entry.routeStatus = 'failed';
      continue;
    }

    try {
      const resolved = await withTimeout(
        ctx.config.timeoutMs.prepare,
        (signal) => adapter.resolveRoute(signal),
      );
      entry.version = resolved.version;
      entry.route = resolved.route;
      const issue = validateRoute(resolved.route, ctx.config);
      if (issue !== null) {
        entry.routeError = issue.code;
        entry.routeStatus = issue.status;
      }
    } catch (error) {
      const captured = captureError(error, 'PREFLIGHT_FAILED', 'failed');
      entry.version = null;
      entry.route = null;
      entry.routeError = captured.code;
      entry.routeStatus = captured.status;
    }
  }
  return groups;
}

function mergePreflightGroups(
  ctx: RunContext,
  previous: Record<GroupId, RunGroupManifest>,
  next: Record<GroupId, RunGroupManifest>,
  resume: boolean,
): Record<GroupId, RunGroupManifest> {
  const merged = {} as Record<GroupId, RunGroupManifest>;
  for (const group of GROUP_IDS) {
    const before = previous[group];
    const after = next[group];
    const hasSuccess = BRANCH_ORDER.some(
      (branch) =>
        ctx.selected.get(resultKey(group, branch))?.status === 'ok',
    );
    if (resume && hasSuccess) {
      assertRouteUnchanged(ctx, group, before, after);
    }
    const retainedRoute =
      resume && hasSuccess
        ? before.route ?? successfulRoute(ctx, group)
        : null;
    if (!resume || !hasSuccess) {
      merged[group] = after;
    } else if (after.route === null) {
      merged[group] =
        retainedRoute === null
          ? after
          : {
              ...after,
              version: after.version ?? before.version,
              route: retainedRoute,
            };
    } else {
      merged[group] = {
        ...after,
        route: mergeRouteCapabilities(
          retainedRoute ?? after.route,
          after.route,
        ),
      };
    }
  }
  return merged;
}

function mergeRouteCapabilities(base: Route, observed: Route | null): Route {
  return {
    ...base,
    api: observed?.api ?? base.api,
    endpoint: observed?.endpoint ?? base.endpoint,
    contextWindow: observed?.contextWindow ?? base.contextWindow,
    maxInputTokens: observed?.maxInputTokens ?? base.maxInputTokens,
    outputReserve: observed?.outputReserve ?? base.outputReserve,
  };
}

function successfulRoute(ctx: RunContext, group: GroupId): Route | null {
  for (const branch of BRANCH_ORDER) {
    const result = ctx.selected.get(resultKey(group, branch));
    if (result?.status === 'ok' && result.probe !== null) {
      return result.probe.actualRoute;
    }
  }
  return null;
}

function assertRouteUnchanged(
  ctx: RunContext,
  group: GroupId,
  previous: RunGroupManifest,
  next: RunGroupManifest,
): void {
  if (
    previous.version !== null &&
    next.version !== null &&
    previous.version !== next.version
  ) {
    throw new RunError(
      'RESUME_ROUTE_MISMATCH',
      'resume route version changed; start a new run ID',
    );
  }
  if (previous.route !== null && next.route !== null) {
    for (const field of ['provider', 'model', 'effort'] as const) {
      const left = previous.route[field];
      const right = next.route[field];
      if (left !== null && right !== null && left !== right) {
        throw new RunError(
          'RESUME_ROUTE_MISMATCH',
          'resume route changed; start a new run ID',
        );
      }
    }
  }

  let reference: Route | null = null;
  for (const branch of BRANCH_ORDER) {
    const result = ctx.selected.get(resultKey(group, branch));
    if (result?.status !== 'ok' || result.probe === null) {
      continue;
    }
    const actual = result.probe.actualRoute;
    if (reference === null) {
      reference = actual;
    } else {
      for (const field of ['provider', 'model', 'effort'] as const) {
        const left = reference[field];
        const right = actual[field];
        if (left !== null && right !== null && left !== right) {
          throw new RunError(
            'RESUME_ROUTE_MISMATCH',
            'existing successful branches used different routes; start a new run ID',
          );
        }
      }
    }
    for (const route of [previous.route, next.route]) {
      if (route === null) {
        continue;
      }
      for (const field of ['provider', 'model', 'effort'] as const) {
        const expected = route[field];
        const observed = actual[field];
        if (
          expected !== null &&
          observed !== null &&
          expected !== observed
        ) {
          throw new RunError(
            'RESUME_ROUTE_MISMATCH',
            'existing successful branch route changed; start a new run ID',
          );
        }
      }
    }
  }
}

function validateRoute(route: Route, config: RunConfig): ProbeIssue | null {
  if (config.model === null) {
    return null;
  }
  if (typeof route.model !== 'string' || route.model.length === 0) {
    return { status: 'missing', code: 'ROUTE_EVIDENCE_MISSING' };
  }
  if (route.model !== config.model.id) {
    return { status: 'failed', code: 'ROUTE_MISMATCH' };
  }
  if (typeof route.effort !== 'string' || route.effort.length === 0) {
    return { status: 'missing', code: 'EFFORT_EVIDENCE_MISSING' };
  }
  if (route.effort !== config.model.effort) {
    return { status: 'failed', code: 'EFFORT_MISMATCH' };
  }
  return null;
}

async function recordGroupFailure(ctx: RunContext, group: GroupId): Promise<void> {
  const entry = ctx.manifest.groups[group];
  await recordGroupStatus(
    ctx,
    group,
    entry.routeStatus ?? 'failed',
    entry.routeError ?? 'PREFLIGHT_FAILED',
  );
}

async function recordNotRunGroup(ctx: RunContext, group: GroupId): Promise<void> {
  await recordGroupStatus(ctx, group, 'missing', 'NOT_RUN');
}

async function recordGroupStatus(
  ctx: RunContext,
  group: GroupId,
  status: 'failed' | 'missing',
  code: string,
): Promise<void> {
  for (const branch of BRANCH_ORDER) {
    if (ctx.selected.get(resultKey(group, branch))?.status === 'ok') {
      continue;
    }
    await recordFailureAttempt(ctx, group, branch, status, code, 'prepare');
  }
}

async function runEmptyGroup(ctx: RunContext, group: GroupId): Promise<void> {
  if (ctx.selected.get(resultKey(group, 'empty'))?.status === 'ok') {
    return;
  }

  const state = await createAttemptState(ctx, group, 'empty');
  try {
    await openState(ctx, state);
    if (state.session !== null) {
      await probeState(ctx, state);
    }
  } catch (error) {
    applyCaptured(
      ctx,
      state,
      captureError(error, 'RUN_FAILED', 'failed'),
      state.stage,
    );
  } finally {
    await finalizeStates(ctx, [state]);
  }
}

async function runPairGroup(ctx: RunContext, group: GroupId): Promise<void> {
  const before = ctx.selected.get(resultKey(group, 'before')) ?? null;
  const after = ctx.selected.get(resultKey(group, 'after')) ?? null;
  if (before?.status === 'ok' && after?.status === 'ok') {
    return;
  }

  const needed: Branch[] = [];
  if (before?.status !== 'ok') {
    needed.push('before');
  }
  if (after?.status !== 'ok') {
    needed.push('after');
  }

  const capacity = ctx.config.mode === 'offline' ? null : checkCapacity(ctx, group);
  if (capacity !== null) {
    for (const branch of needed) {
      await recordFailureAttempt(
        ctx,
        group,
        branch,
        capacity.status,
        capacity.code,
        'prepare',
      );
    }
    return;
  }

  const states: Partial<Record<Branch, AttemptState>> = {};
  for (const branch of needed) {
    states[branch] = await createAttemptState(ctx, group, branch);
  }

  try {
    for (const branch of BRANCH_ORDER) {
      const state = states[branch];
      if (state !== undefined) {
        await openState(ctx, state);
      }
    }
    for (const branch of BRANCH_ORDER) {
      const state = states[branch];
      if (state !== undefined && state.session !== null) {
        await importAndCheck(ctx, state);
      }
    }

    const bothNeeded = states.before !== undefined && states.after !== undefined;
    const bothReady =
      bothNeeded &&
      states.before?.historyOk === true &&
      states.after?.historyOk === true;

    if (bothNeeded && !bothReady) {
      for (const branch of BRANCH_ORDER) {
        const state = states[branch];
        if (state !== undefined && state.status === null) {
          setFailure(state, 'missing', 'PAIR_NOT_RUN', 'import');
        }
      }
    } else {
      const beforeState = states.before;
      if (beforeState !== undefined && beforeState.historyOk) {
        await probeState(ctx, beforeState);
      }
      const afterState = states.after;
      if (
        afterState !== undefined &&
        afterState.historyOk &&
        (await compactState(ctx, afterState))
      ) {
        await probeState(ctx, afterState);
      }
    }
  } catch (error) {
    const captured = captureError(error, 'RUN_FAILED', 'failed');
    for (const branch of BRANCH_ORDER) {
      const state = states[branch];
      if (state !== undefined && state.status === null) {
        applyCaptured(ctx, state, captured, state.stage);
      }
    }
  } finally {
    await finalizeStates(
      ctx,
      BRANCH_ORDER.map((branch) => states[branch]).filter(
        (state): state is AttemptState => state !== undefined,
      ),
    );
  }
}

async function createAttemptState(
  ctx: RunContext,
  group: GroupId,
  branch: Branch,
): Promise<AttemptState> {
  const key = resultKey(group, branch);
  const attempt = ctx.nextAttempts.get(key) ?? 1;
  ctx.nextAttempts.set(key, attempt + 1);
  const paths = attemptPaths(ctx.runDir, group, branch, attempt);
  const startedAt = new Date().toISOString();
  await writeAttemptMarker(paths, {
    runId: ctx.runId,
    group,
    branch,
    attempt,
    startedAt,
    stage: 'prepare',
  });
  const state: AttemptState = {
    group,
    branch,
    attempt,
    startedAt,
    paths,
    session: null,
    sessionId: null,
    status: null,
    stage: 'prepare',
    error: null,
    history: null,
    historyOk: false,
    compaction: null,
    probe: null,
    score: null,
    evidence: [],
  };
  addEvidence(state, paths.evidenceRef);
  return state;
}

async function recordFailureAttempt(
  ctx: RunContext,
  group: GroupId,
  branch: Branch,
  status: 'failed' | 'missing',
  code: string,
  stage: AttemptStage,
): Promise<void> {
  const state = await createAttemptState(ctx, group, branch);
  setFailure(state, status, code, stage);
  await finalizeState(ctx, state);
}

async function openState(ctx: RunContext, state: AttemptState): Promise<void> {
  if (state.session !== null) {
    return;
  }
  const adapter = ctx.adapters[state.group];
  try {
    const session = await withTimeout(
      ctx.config.timeoutMs.prepare,
      (signal) =>
        adapter.openSession(
          {
            cwd: state.paths.workDir,
            evidenceDir: state.paths.evidenceDir,
            branch: state.branch,
          },
          signal,
        ),
      (lateSession) => {
        ctx.cleanup.push(closeLateSession(lateSession));
      },
    );
    state.session = session;
    state.sessionId =
      typeof session.id === 'string' && session.id.length > 0
        ? session.id
        : null;
  } catch (error) {
    applyCaptured(
      ctx,
      state,
      captureError(error, 'OPEN_SESSION_FAILED', 'failed'),
      'prepare',
    );
  }
}

async function importAndCheck(ctx: RunContext, state: AttemptState): Promise<void> {
  if (state.session === null) {
    return;
  }

  let imported: ImportedMessage[];
  try {
    imported = await withTimeout(
      ctx.config.timeoutMs.prepare,
      (signal) => state.session!.importHistory(ctx.sample.messages, signal),
    );
  } catch (error) {
    applyCaptured(
      ctx,
      state,
      captureError(error, 'IMPORT_FAILED', 'failed'),
      'import',
    );
    return;
  }

  let read: { messages: HistoryMessage[]; evidence: EvidenceRef };
  try {
    read = await withTimeout(
      ctx.config.timeoutMs.prepare,
      (signal) => state.session!.readHistory(signal),
    );
  } catch (error) {
    applyCaptured(
      ctx,
      state,
      captureError(error, 'READBACK_MISSING', 'missing'),
      'import',
    );
    return;
  }

  const importRef: EvidenceRef = {
    path: `evidence/${state.group}/${state.branch}/${state.attempt}/import-map.jsonl`,
    selector: null,
  };
  await writeFileAtomic(
    join(state.paths.evidenceDir, 'import-map.jsonl'),
    imported
      .map(
        (entry) =>
          JSON.stringify({
            sampleMessage: entry.sampleMessage,
            nativeId: entry.nativeId,
          }) + '\n',
      )
      .join(''),
  );
  addEvidence(state, importRef);
  addEvidence(state, read.evidence);

  const history = buildHistoryCheck(
    ctx.sample.messages,
    read.messages,
    ctx.selectedHistorySha256,
    [read.evidence, importRef],
    imported,
  );
  state.history = history;
  if (history.projectedSha256 !== history.expectedSha256) {
    setFailure(state, 'failed', 'HISTORY_MISMATCH', 'import');
    return;
  }
  state.historyOk = true;
  state.stage = 'import';
}

async function compactState(
  ctx: RunContext,
  state: AttemptState,
): Promise<boolean> {
  if (state.session === null) {
    return false;
  }
  try {
    const compaction = await withTimeout(
      ctx.config.timeoutMs.compact,
      (signal) => state.session!.compact(signal),
    );
    state.compaction = compaction;
    addCompactionEvidence(state, state.compaction);
    const issue = validateCompaction(state.group, state.compaction);
    if (issue !== null) {
      setFailure(state, issue.status, issue.code, 'compact');
      return false;
    }
    state.stage = 'compact';
    return true;
  } catch (error) {
    applyCaptured(
      ctx,
      state,
      captureError(error, 'COMPACTION_FAILED', 'failed'),
      'compact',
    );
    return false;
  }
}

function validateCompaction(
  group: GroupId,
  compaction: Compaction,
): ProbeIssue | null {
  if (compaction.kind !== COMPACTION_KINDS[group]) {
    return { status: 'failed', code: 'COMPACTION_PATH_MISMATCH' };
  }
  if (compaction.checkpointId.length === 0) {
    return { status: 'missing', code: 'COMPACTION_EVIDENCE_MISSING' };
  }
  if (compaction.evidence.length === 0) {
    return { status: 'missing', code: 'COMPACTION_EVIDENCE_MISSING' };
  }
  return null;
}

async function probeState(ctx: RunContext, state: AttemptState): Promise<void> {
  if (state.session === null) {
    return;
  }

  let probe: Probe;
  try {
    probe = await withTimeout(
      ctx.config.timeoutMs.probe,
      (signal) => state.session!.probe(ctx.sample.prompt, signal),
    );
  } catch (error) {
    applyCaptured(
      ctx,
      state,
      captureError(error, 'PROBE_FAILED', 'failed'),
      'probe',
    );
    return;
  }

  state.probe = probe;
  addProbeEvidence(state, state.probe);
  state.score = scoreProbe(ctx, state.probe);
  const evaluation = evaluateProbe(ctx, state, state.probe);
  state.status = evaluation.status;
  state.stage = evaluation.stage;
  state.error =
    evaluation.status === 'ok'
      ? null
      : {
          code: evaluation.code ?? 'PROBE_FAILED',
          message: evaluation.code ?? 'PROBE_FAILED',
        };
}

function evaluateProbe(
  ctx: RunContext,
  state: AttemptState,
  probe: Probe,
): { status: 'ok' | 'failed' | 'missing'; code: string | null; stage: AttemptStage } {
  const issues: ProbeIssue[] = [];
  const check = probe.requestCheck ?? null;

  if (probe.finalText === null) {
    issues.push({ status: 'missing', code: 'ANSWER_MISSING' });
  }

  if (check === null) {
    issues.push({ status: 'missing', code: 'REQUEST_EVIDENCE_MISSING' });
  } else {
    if (check.promptSha256 === null) {
      issues.push({ status: 'missing', code: 'PROMPT_EVIDENCE_MISSING' });
    } else if (check.promptSha256 !== ctx.sample.promptSha256) {
      issues.push({ status: 'failed', code: 'PROMPT_MISMATCH' });
    }

    if (check.evidence === null) {
      issues.push({ status: 'missing', code: 'REQUEST_EVIDENCE_MISSING' });
    }

    if (state.branch === 'before') {
      if (check.historySha256 === null) {
        issues.push({ status: 'missing', code: 'HISTORY_EVIDENCE_MISSING' });
      } else if (check.historySha256 !== ctx.selectedHistorySha256) {
        issues.push({ status: 'failed', code: 'HISTORY_MISMATCH' });
      }
    } else if (state.branch === 'after') {
      const checkpointId = state.compaction?.checkpointId ?? null;
      if (checkpointId === null || check.checkpointId === null) {
        issues.push({ status: 'missing', code: 'CHECKPOINT_EVIDENCE_MISSING' });
      } else if (check.checkpointId !== checkpointId) {
        issues.push({ status: 'failed', code: 'CHECKPOINT_MISMATCH' });
      }
    }
  }

  const expectedRoute = ctx.manifest.groups[state.group].route;
  if (expectedRoute !== null) {
    if (probe.actualRoute.provider !== expectedRoute.provider) {
      issues.push({ status: 'failed', code: 'ROUTE_MISMATCH' });
    }
  }
  if (ctx.config.model !== null) {
    if (probe.actualRoute.model !== ctx.config.model.id) {
      issues.push({ status: 'failed', code: 'ROUTE_MISMATCH' });
    }
    if (probe.actualRoute.effort === null) {
      issues.push({ status: 'missing', code: 'EFFORT_EVIDENCE_MISSING' });
    } else if (probe.actualRoute.effort !== ctx.config.model.effort) {
      issues.push({ status: 'failed', code: 'EFFORT_MISMATCH' });
    }
  }

  if (probe.usage === null || !Number.isFinite(probe.usage.inputTotal)) {
    issues.push({ status: 'missing', code: 'USAGE_MISSING' });
  }

  const failed = issues.find((issue) => issue.status === 'failed');
  if (failed !== undefined) {
    return { status: 'failed', code: failed.code, stage: 'probe' };
  }
  const missing = issues.find((issue) => issue.status === 'missing');
  if (missing !== undefined) {
    return { status: 'missing', code: missing.code, stage: 'probe' };
  }
  return { status: 'ok', code: null, stage: 'done' };
}

function scoreProbe(ctx: RunContext, probe: Probe): QuestionScore[] | null {
  if (probe.finalText === null) {
    return null;
  }
  try {
    return scoreAnswer(probe.finalText, ctx.sample.answers, ctx.sections);
  } catch {
    return null;
  }
}

function addProbeEvidence(state: AttemptState, probe: Probe): void {
  for (const evidence of probe.evidence) {
    addEvidence(state, evidence);
  }
  if (probe.usage !== null) {
    addEvidence(state, probe.usage.evidence);
  }
  const requestCheck = probe.requestCheck;
  if (requestCheck !== null && requestCheck !== undefined && requestCheck.evidence !== null) {
    addEvidence(state, requestCheck.evidence);
  }
  if (state.branch === 'before' && state.history !== null) {
    state.history.requestHistorySha256 =
      probe.requestCheck?.historySha256 ?? null;
  }
}

function addCompactionEvidence(
  state: AttemptState,
  compaction: Compaction,
): void {
  for (const evidence of compaction.evidence) {
    addEvidence(state, evidence);
  }
}

function addCapturedEvidence(
  state: AttemptState,
  captured: CapturedError,
): void {
  for (const evidence of captured.evidence) {
    addEvidence(state, evidence);
  }
}

function applyCaptured(
  ctx: RunContext,
  state: AttemptState,
  captured: CapturedError,
  stage: AttemptStage,
): void {
  state.status = captured.status;
  state.stage = stage;
  state.error = { code: captured.code, message: captured.code };
  if (captured.probe !== null) {
    state.probe = captured.probe;
    addProbeEvidence(state, captured.probe);
    state.score = scoreProbe(ctx, captured.probe);
  }
  if (captured.compaction !== null) {
    state.compaction = captured.compaction;
    addCompactionEvidence(state, captured.compaction);
  }
  addCapturedEvidence(state, captured);
}

function setFailure(
  state: AttemptState,
  status: 'failed' | 'missing',
  code: string,
  stage: AttemptStage,
): void {
  state.status = status;
  state.stage = stage;
  state.error = { code, message: code };
}

async function finalizeStates(
  ctx: RunContext,
  states: readonly AttemptState[],
): Promise<void> {
  for (const state of states) {
    const closeFailure = await closeState(ctx, state);
    if (closeFailure !== null) {
      applyCloseFailure(state, closeFailure);
    }
  }
  for (const state of states) {
    await finalizeState(ctx, state);
  }
}

async function closeState(
  ctx: RunContext,
  state: AttemptState,
): Promise<CapturedError | null> {
  if (state.session === null) {
    return null;
  }
  const session = state.session;
  state.session = null;
  try {
    await withTimeout(
      Math.min(ctx.config.timeoutMs.prepare, CLOSE_TIMEOUT_MS),
      () => session.close(),
    );
    return null;
  } catch (error) {
    return captureError(error, 'CLOSE_FAILED', 'missing');
  }
}

async function closeLateSession(session: Session): Promise<void> {
  try {
    await withTimeout(CLOSE_TIMEOUT_MS, () => session.close());
  } catch {
    // The attempt already timed out; late cleanup is best effort.
  }
}

function applyCloseFailure(
  state: AttemptState,
  failure: CapturedError,
): void {
  if (state.status !== 'ok' && state.status !== null) {
    return;
  }
  state.status = failure.status;
  state.error = { code: failure.code, message: failure.code };
}

async function finalizeState(
  ctx: RunContext,
  state: AttemptState,
): Promise<void> {
  const status = state.status ?? 'missing';
  const code =
    state.error?.code ??
    (status === 'missing' ? 'INTERRUPTED_BEFORE_WRITE' : 'FAILED');
  const result: AttemptResult = {
    schemaVersion: 1,
    runId: ctx.runId,
    group: state.group,
    branch: state.branch,
    attempt: state.attempt,
    startedAt: state.startedAt,
    endedAt: new Date().toISOString(),
    status,
    stage: state.stage,
    sessionId: state.sessionId,
    promptSha256: ctx.sample.promptSha256,
    history: state.history,
    compaction: state.compaction,
    probe: state.probe,
    score: state.score,
    error:
      status === 'ok'
        ? null
        : { code, message: code },
    evidence: state.evidence,
  };
  await appendResult(ctx.resultsPath, result);
  ctx.results.push(result);
  updateSelection(ctx, result);
}

function buildHistoryCheck(
  expected: readonly SampleMessage[],
  actual: readonly { role: string; text: string }[],
  expectedSha256: string,
  evidence: EvidenceRef[],
  imported: readonly ImportedMessage[],
): HistoryCheck {
  const projectedSha256 = hashHistory(actual);
  let firstMismatch: HistoryCheck['firstMismatch'] = null;
  if (projectedSha256 !== expectedSha256) {
    const common = Math.min(expected.length, actual.length);
    for (let index = 0; index < common; index += 1) {
      const left = expected[index];
      const right = actual[index];
      if (left === undefined || right === undefined) {
        break;
      }
      if (right.role !== left.role) {
        firstMismatch = { message: sampleMessageAt(expected, imported, index), field: 'role' };
        break;
      }
      if (right.text !== left.text) {
        firstMismatch = { message: sampleMessageAt(expected, imported, index), field: 'text' };
        break;
      }
    }
    if (firstMismatch === null && expected.length !== actual.length) {
      const index = Math.min(expected.length, actual.length);
      const message =
        index < expected.length
          ? sampleMessageAt(expected, imported, index)
          : (expected.at(-1)?.sampleMessage ?? imported.at(-1)?.sampleMessage ?? 0) + 1;
      firstMismatch = { message, field: 'count' };
    }
  }
  return {
    expectedSha256,
    projectedSha256,
    requestHistorySha256: null,
    firstMismatch,
    evidence,
  };
}

function sampleMessageAt(
  expected: readonly SampleMessage[],
  imported: readonly ImportedMessage[],
  index: number,
): number {
  return (
    expected[index]?.sampleMessage ??
    imported[index]?.sampleMessage ??
    index + 1
  );
}

function hashHistory(
  messages: readonly { role: string; text: string }[],
): string {
  const hash = createHash('sha256');
  for (const message of messages) {
    hash.update(
      JSON.stringify({ role: message.role, text: message.text }) + '\n',
      'utf8',
    );
  }
  return hash.digest('hex');
}

function countHistoryTokens(messages: readonly SampleMessage[]): number {
  tokenizer ??= new Tiktoken(o200kBase);
  let total = 0;
  for (const message of messages) {
    total += tokenizer.encode(message.text, [], []).length;
  }
  return total;
}

function checkCapacity(
  ctx: RunContext,
  group: GroupId,
): { status: 'failed' | 'missing'; code: string } | null {
  const empty = ctx.selected.get(resultKey(group, 'empty'));
  const usage = empty?.probe?.usage ?? null;
  const route = ctx.manifest.groups[group].route;
  if (empty?.status !== 'ok' || usage === null || route === null) {
    return { status: 'missing', code: 'CAPACITY_UNKNOWN' };
  }

  const requiredInput = ctx.historyTokens + usage.inputTotal;
  let boundaryKnown = false;

  if (route.maxInputTokens !== null) {
    boundaryKnown = true;
    if (requiredInput > route.maxInputTokens) {
      return { status: 'failed', code: 'CAPACITY_EXCEEDED' };
    }
  }
  if (route.contextWindow !== null && route.outputReserve !== null) {
    boundaryKnown = true;
    if (requiredInput + route.outputReserve > route.contextWindow) {
      return { status: 'failed', code: 'CAPACITY_EXCEEDED' };
    }
  }
  if (!boundaryKnown) {
    return { status: 'missing', code: 'CAPACITY_UNKNOWN' };
  }
  return null;
}

function initialSelection(
  results: readonly AttemptResult[],
): Map<string, AttemptResult | null> {
  const map = new Map<string, AttemptResult | null>();
  for (const entry of selectAttempts(results)) {
    map.set(resultKey(entry.group, entry.branch), entry.result);
  }
  return map;
}

function initialNextAttempts(
  results: readonly AttemptResult[],
): Map<string, number> {
  const map = new Map<string, number>();
  for (const group of GROUP_IDS) {
    for (const branch of BRANCH_ORDER) {
      map.set(resultKey(group, branch), 1);
    }
  }
  for (const result of results) {
    const key = resultKey(result.group, result.branch);
    map.set(key, Math.max(map.get(key) ?? 1, result.attempt + 1));
  }
  return map;
}

function updateSelection(ctx: RunContext, result: AttemptResult): void {
  const key = resultKey(result.group, result.branch);
  const current = ctx.selected.get(key) ?? null;
  if (result.status === 'ok' || current?.status !== 'ok') {
    ctx.selected.set(key, result);
  }
}

function resultKey(group: GroupId, branch: Branch): string {
  return `${group}/${branch}`;
}

function addEvidence(state: AttemptState, evidence: EvidenceRef): void {
  if (
    state.evidence.some(
      (existing) =>
        existing.path === evidence.path &&
        existing.selector === evidence.selector,
    )
  ) {
    return;
  }
  state.evidence.push({ ...evidence });
}

function captureError(
  error: unknown,
  fallbackCode: string,
  fallbackStatus: 'failed' | 'missing',
): CapturedError {
  if (error instanceof OperationTimeout) {
    return {
      status: 'failed',
      code: 'TIMEOUT',
      probe: null,
      compaction: null,
      evidence: [],
    };
  }
  if (error instanceof AdapterError) {
    return {
      status: error.status,
      code: error.code,
      probe: error.probe,
      compaction: error.compaction,
      evidence: error.evidence,
    };
  }
  return {
    status: fallbackStatus,
    code: fallbackCode,
    probe: null,
    compaction: null,
    evidence: [],
  };
}

async function withTimeout<T>(
  ms: number,
  operation: (signal: AbortSignal) => Promise<T>,
  onLate?: (value: T) => void,
): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const operationPromise = operation(controller.signal);
  operationPromise.then(
    (value) => {
      if (timedOut) {
        onLate?.(value);
      }
    },
    () => {},
  );
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(new OperationTimeout());
    }, ms);
  });
  try {
    const result = await Promise.race([operationPromise, timeout]);
    if (timedOut) {
      throw new OperationTimeout();
    }
    return result;
  } catch (error) {
    if (timedOut) {
      throw new OperationTimeout();
    }
    throw error;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function readResultsText(resultsPath: string): Promise<string> {
  try {
    return await readFile(resultsPath, 'utf8');
  } catch (error) {
    if (isNotFound(error)) {
      return '';
    }
    throw error;
  }
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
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

function isAlreadyExists(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'EEXIST'
  );
}


const invokedDirectly = (import.meta as ImportMeta & { main?: boolean }).main === true ||
  (process.argv[1] !== undefined &&
    resolve(process.argv[1]) === fileURLToPath(import.meta.url));

if (invokedDirectly) {
  try {
    const { runCli } = await import('./cli.ts');
    process.exitCode = await runCli(process.argv.slice(2), runExperiment, GROUP_IDS);
  } catch {
    process.stderr.write('cli-failed\n');
    process.exitCode = 1;
  }
}
