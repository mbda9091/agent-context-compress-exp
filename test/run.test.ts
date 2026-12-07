import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { AdapterError } from '../src/protocol.ts';
import type {
  AttemptResult,
  Branch,
  Compaction,
  EvidenceRef,
  GroupId,
  HistoryMessage,
  Probe,
  RequestCheck,
  Route,
  SampleMessage,
  Session,
  Usage,
} from '../src/protocol.ts';
import {
  attemptPaths,
  writeAttemptMarker,
} from '../src/journal.ts';
import {
  RunError,
  runExperiment,
  type ExperimentAdapters,
  type RunInput,
} from '../src/run.ts';

const GROUPS: readonly GroupId[] = [
  'codex-native',
  'dsh-default',
  'dsh-retain-20k',
  'pi-default',
];
const BRANCHES: readonly Branch[] = ['empty', 'before', 'after'];
const COMPACTION_KINDS: Record<GroupId, Compaction['kind']> = {
  'codex-native': 'codex-remote-v2',
  'dsh-default': 'dsh-basic',
  'dsh-retain-20k': 'dsh-basic',
  'pi-default': 'pi-builtin',
};
const CORRECT_FINAL_TEXT = JSON.stringify({
  Q01: 'alpha',
  Q02: 'epsilon',
});

type SampleFixture = {
  root: string;
  sampleDir: string;
  runsDir: string;
  historyText: string;
};

type SessionInfo = {
  group: GroupId;
  branch: Branch;
  session: ReplaySession;
};

type ProbeInfo = SessionInfo & {
  prompt: string;
  signal: AbortSignal;
};

class ReplayWorld {
  readonly log: string[] = [];
  readonly adapters: ExperimentAdapters;
  readonly model: string;
  readonly effort: string;
  readonly routeOverrides: Partial<Record<GroupId, Partial<Route>>> = {};
  finalText: string | null = CORRECT_FINAL_TEXT;
  inputByBranch: Record<Branch, number> = {
    empty: 100,
    before: 500,
    after: 400,
  };
  routeHook:
    | ((group: GroupId) => Promise<{ version: string; route: Route }> | { version: string; route: Route } | undefined)
    | null = null;
  openHook:
    | ((
        group: GroupId,
        branch: Branch,
        input: { cwd: string; evidenceDir: string; branch: Branch },
      ) => void | Promise<void>)
    | null = null;
  importHook: ((info: SessionInfo) => void | Promise<void>) | null = null;
  readHook:
    | ((info: SessionInfo) => Promise<{ messages: HistoryMessage[]; evidence: EvidenceRef }> | { messages: HistoryMessage[]; evidence: EvidenceRef } | undefined)
    | null = null;
  compactHook: ((info: SessionInfo) => Promise<Compaction> | Compaction | undefined) | null = null;
  probeHook: ((info: ProbeInfo) => Promise<Probe> | Probe) | null = null;
  closeHook: ((group: GroupId, branch: Branch) => void | Promise<void>) | null = null;

  constructor(model = 'test-model', effort = 'high') {
    this.model = model;
    this.effort = effort;
    const adapters = {} as ExperimentAdapters;
    for (const group of GROUPS) {
      adapters[group] = {
        resolveRoute: async () => {
          this.log.push(`route:${group}`);
          const hooked = this.routeHook ? await this.routeHook(group) : undefined;
          return hooked ?? { version: 'replay-1', route: this.routeFor(group) };
        },
        openSession: async (input) => {
          this.log.push(`open:${group}:${input.branch}`);
          if (this.openHook) {
            await this.openHook(group, input.branch, input);
          }
          return new ReplaySession(this, group, input.branch);
        },
      };
    }
    this.adapters = adapters;
  }

  routeFor(group: GroupId): Route {
    return {
      provider: `replay-${group}`,
      model: this.model,
      api: null,
      endpoint: null,
      effort: this.effort,
      contextWindow: 200_000,
      maxInputTokens: null,
      outputReserve: 1_000,
      ...this.routeOverrides[group],
    };
  }

  evidence(session: ReplaySession, label: string): EvidenceRef {
    return {
      path: `replay/${session.group}/${session.branch}/${session.id}/${label}.jsonl`,
      selector: `line ${this.log.length + 1}`,
    };
  }

  resetLog(): void {
    this.log.length = 0;
  }
}

class ReplaySession implements Session {
  readonly id: string;
  readonly world: ReplayWorld;
  readonly group: GroupId;
  readonly branch: Branch;
  imported: SampleMessage[] = [];
  compaction: Compaction | null = null;

  constructor(world: ReplayWorld, group: GroupId, branch: Branch) {
    this.world = world;
    this.group = group;
    this.branch = branch;
    this.id = `${group}-${branch}-${Math.random().toString(36).slice(2, 8)}`;
  }

  async importHistory(
    messages: readonly SampleMessage[],
    _signal: AbortSignal,
  ): Promise<Array<{ sampleMessage: number; nativeId: string }>> {
    this.world.log.push(`import:${this.group}:${this.branch}`);
    if (this.world.importHook) {
      await this.world.importHook(this.info());
    }
    this.imported = [...messages];
    return messages.map((message, index) => ({
      sampleMessage: message.sampleMessage,
      nativeId: `native-${index + 1}`,
    }));
  }

  async readHistory(
    _signal: AbortSignal,
  ): Promise<{ messages: HistoryMessage[]; evidence: EvidenceRef }> {
    this.world.log.push(`read:${this.group}:${this.branch}`);
    if (this.world.readHook) {
      const hooked = await this.world.readHook(this.info());
      if (hooked !== undefined) {
        return hooked;
      }
    }
    return {
      messages: this.imported.map(({ role, text }) => ({ role, text })),
      evidence: this.world.evidence(this, 'read'),
    };
  }

  async compact(_signal: AbortSignal): Promise<Compaction> {
    this.world.log.push(`compact:${this.group}:${this.branch}`);
    const hooked = this.world.compactHook
      ? await this.world.compactHook(this.info())
      : undefined;
    const compaction = hooked ?? this.defaultCompaction();
    this.compaction = compaction;
    return compaction;
  }

  async probe(prompt: string, signal: AbortSignal): Promise<Probe> {
    this.world.log.push(`probe:${this.group}:${this.branch}`);
    if (this.world.probeHook) {
      return this.world.probeHook({
        ...this.info(),
        prompt,
        signal,
      });
    }
    return this.buildProbe(prompt);
  }

  async close(): Promise<void> {
    this.world.log.push(`close:${this.group}:${this.branch}`);
    if (this.world.closeHook) {
      await this.world.closeHook(this.group, this.branch);
    }
  }

  buildProbe(prompt: string, overrides: Partial<Probe> = {}): Probe {
    const usage: Usage = {
      inputTotal: this.world.inputByBranch[this.branch],
      cacheRead: null,
      cacheWrite: null,
      output: null,
      evidence: this.world.evidence(this, 'usage'),
    };
    const requestCheck: RequestCheck = {
      promptSha256: sha256(prompt),
      historySha256:
        this.branch === 'empty' ? null : hashHistory(this.imported),
      checkpointId:
        this.branch === 'after'
          ? this.compaction?.checkpointId ?? null
          : null,
      evidence: this.world.evidence(this, 'request'),
    };
    return {
      requestId: `request-${this.id}`,
      responseId: null,
      actualRoute: this.world.routeFor(this.group),
      finalText: this.world.finalText,
      usage,
      evidence: [this.world.evidence(this, 'probe')],
      requestCheck,
      ...overrides,
    };
  }

  private defaultCompaction(): Compaction {
    const call: Usage = {
      inputTotal: 5,
      cacheRead: null,
      cacheWrite: null,
      output: null,
      evidence: this.world.evidence(this, 'compact-usage'),
    };
    return {
      kind: COMPACTION_KINDS[this.group],
      checkpointId: `checkpoint-${this.id}`,
      effort: null,
      retainedMessageIds: [1, 2],
      retainedTokensEstimated: 10,
      retainTarget: null,
      usage: { scope: 'request', calls: [call] },
      evidence: [this.world.evidence(this, 'compaction')],
    };
  }

  private info(): SessionInfo {
    return { group: this.group, branch: this.branch, session: this };
  }
}

async function createSample(t: TestContext): Promise<SampleFixture> {
  const root = await mkdtemp(join(tmpdir(), 'context-compaction-run-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sampleDir = join(root, 'sample');
  await mkdir(sampleDir, { recursive: true });

  const messages = [
    { role: 'user' as const, text: 'alpha beta gamma' },
    { role: 'assistant' as const, text: 'delta epsilon' },
    { role: 'user' as const, text: 'zeta' },
  ];
  const historyText =
    messages.map((message) => JSON.stringify(message)).join('\n') + '\n';
  const questions = {
    Q01: 'What is alpha?',
    Q02: 'What is epsilon?',
  };
  const answers = {
    Q01: {
      answer: 'alpha',
      accept: [],
      evidence: { message: 1, excerpt: 'alpha' },
    },
    Q02: {
      answer: 'epsilon',
      accept: [],
      evidence: { message: 2, excerpt: 'epsilon' },
    },
  };
  const questionsText = JSON.stringify(questions, null, 2);
  const answersText = JSON.stringify(answers, null, 2);
  const manifest = {
    messages: messages.length,
    historySha256: sha256(historyText),
    questionsSha256: sha256(questionsText),
    answersSha256: sha256(answersText),
  };

  await Promise.all([
    writeFile(join(sampleDir, 'history.jsonl'), historyText, 'utf8'),
    writeFile(join(sampleDir, 'questions.json'), questionsText, 'utf8'),
    writeFile(join(sampleDir, 'answers.json'), answersText, 'utf8'),
    writeFile(
      join(sampleDir, 'manifest.json'),
      JSON.stringify(manifest, null, 2) + '\n',
      'utf8',
    ),
  ]);

  return {
    root,
    sampleDir,
    runsDir: join(root, 'runs'),
    historyText,
  };
}

function inputFor(sample: SampleFixture, overrides: Partial<RunInput> = {}): RunInput {
  return {
    sampleDir: sample.sampleDir,
    mode: 'offline',
    implementationRef: 'git-test-baseline',
    adapterConfigSha256: sha256('adapter-config-test'),
    runsDir: sample.runsDir,
    ...overrides,
  };
}

async function readResults(runDir: string): Promise<AttemptResult[]> {
  const text = await readFile(join(runDir, 'results.jsonl'), 'utf8');
  return text
    .trimEnd()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as AttemptResult);
}

function resultsFor(
  results: readonly AttemptResult[],
  group: GroupId,
  branch: Branch,
): AttemptResult[] {
  return results
    .filter((result) => result.group === group && result.branch === branch)
    .sort((left, right) => left.attempt - right.attempt);
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function hashHistory(messages: readonly { role: string; text: string }[]): string {
  const hash = createHash('sha256');
  for (const message of messages) {
    hash.update(
      JSON.stringify({ role: message.role, text: message.text }) + '\n',
      'utf8',
    );
  }
  return hash.digest('hex');
}

test('runs preflight, all empties, then before/after with one compact each', async (t) => {
  const sample = await createSample(t);
  const world = new ReplayWorld();
  const outcome = await runExperiment(inputFor(sample), world.adapters);
  const results = await readResults(outcome.runDir);

  assert.equal(results.length, 12);
  assert.ok(results.every((result) => result.status === 'ok'));
  assert.match(outcome.summary, /ok 12/);

  for (const group of GROUPS) {
    const empty = resultsFor(results, group, 'empty');
    const before = resultsFor(results, group, 'before');
    const after = resultsFor(results, group, 'after');
    assert.equal(empty.length, 1);
    assert.equal(before.length, 1);
    assert.equal(after.length, 1);
    assert.equal(empty[0]?.attempt, 1);
    assert.equal(before[0]?.attempt, 1);
    assert.equal(after[0]?.attempt, 1);
    assert.equal(after[0]?.compaction?.kind, COMPACTION_KINDS[group]);
    assert.ok((after[0]?.compaction?.evidence.length ?? 0) > 0);

    for (const branch of BRANCHES) {
      const marker = JSON.parse(
        await readFile(
          join(
            outcome.runDir,
            'evidence',
            group,
            branch,
            '1',
            'attempt.json',
          ),
          'utf8',
        ),
      ) as Record<string, unknown>;
      assert.equal(marker.group, group);
      assert.equal(marker.branch, branch);
      assert.equal(marker.attempt, 1);
      assert.equal(marker.runId, outcome.runId);
      assert.equal(typeof marker.startedAt, 'string');
    }
  }

  const importMapText = await readFile(
    join(
      outcome.runDir,
      'evidence',
      'codex-native',
      'before',
      '1',
      'import-map.jsonl',
    ),
    'utf8',
  );
  const importMap = importMapText
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(
    importMap.map((entry) => entry.sampleMessage),
    [1, 2, 3],
  );
  assert.ok(importMap.every((entry) => typeof entry.nativeId === 'string'));
  assert.equal(importMapText.includes('alpha beta gamma'), false);

  const lastEmptyProbe = Math.max(
    ...GROUPS.map((group) =>
      world.log.indexOf(`probe:${group}:empty`),
    ),
  );
  const firstPairOpen = world.log.findIndex(
    (entry) =>
      entry.startsWith('open:') &&
      (entry.endsWith(':before') || entry.endsWith(':after')),
  );
  assert.ok(lastEmptyProbe >= 0);
  assert.ok(firstPairOpen > lastEmptyProbe);

  for (const group of GROUPS) {
    const beforeProbe = world.log.indexOf(`probe:${group}:before`);
    assert.ok(world.log.indexOf(`import:${group}:before`) < beforeProbe);
    assert.ok(world.log.indexOf(`read:${group}:after`) < beforeProbe);
    assert.ok(
      world.log.indexOf(`compact:${group}:after`) <
        world.log.indexOf(`probe:${group}:after`),
    );
    assert.equal(
      world.log.filter((entry) => entry === `compact:${group}:after`).length,
      1,
    );
  }

  assert.equal(
    world.log.filter((entry) => entry.startsWith('route:')).length,
    4,
  );
  assert.equal(
    world.log.filter((entry) => entry.startsWith('compact:')).length,
    4,
  );
  assert.equal(
    await readFile(join(outcome.runDir, 'summary.md'), 'utf8'),
    outcome.summary,
  );
  const manifestOnDisk = JSON.parse(
    await readFile(join(outcome.runDir, 'manifest.json'), 'utf8'),
  ) as Record<string, unknown>;
  assert.equal(manifestOnDisk.runId, outcome.runId);
  assert.equal(manifestOnDisk.schemaVersion, 1);
});

test('writes attempt.json before opening each session', async (t) => {
  const sample = await createSample(t);
  const world = new ReplayWorld();
  const checked: string[] = [];
  world.openHook = async (group, branch, input) => {
    const marker = JSON.parse(
      await readFile(join(input.evidenceDir, 'attempt.json'), 'utf8'),
    ) as Record<string, unknown>;
    assert.equal(marker.group, group);
    assert.equal(marker.branch, branch);
    assert.equal(marker.stage, 'prepare');
    checked.push(`${group}/${branch}`);
  };

  await runExperiment(inputFor(sample), world.adapters);

  assert.equal(checked.length, 12);
  assert.equal(new Set(checked).size, 12);
});

test('runs a smoke selection with matching real routes and capacity', async (t) => {
  const sample = await createSample(t);
  const world = new ReplayWorld();
  const outcome = await runExperiment(
    inputFor(sample, {
      mode: 'smoke',
      model: { id: 'test-model', effort: 'high' },
      smoke: {
        firstMessage: 1,
        lastMessage: 2,
        questionIds: ['Q01', 'Q02'],
      },
    }),
    world.adapters,
  );
  const results = await readResults(outcome.runDir);

  assert.equal(results.length, 12);
  assert.ok(results.every((result) => result.status === 'ok'));
  assert.equal(outcome.manifest.sample.messages, 2);
  assert.equal(outcome.manifest.sample.selection?.firstMessage, 1);
  const manifestText = JSON.stringify(outcome.manifest);
  assert.equal(manifestText.includes(sample.sampleDir), false);
  assert.equal(manifestText.includes(sample.runsDir), false);
  assert.equal(outcome.manifest.sample.selection?.lastMessage, 2);
  assert.equal(outcome.manifest.sample.historySha256, sha256(sample.historyText));
  assert.notEqual(
    outcome.manifest.sample.selectedHistorySha256,
    outcome.manifest.sample.historySha256,
  );
  for (const result of results.filter((entry) => entry.branch !== 'empty')) {
    assert.equal(result.history?.expectedSha256, outcome.manifest.sample.selectedHistorySha256);
  }
});

test('does not probe when one of the two readbacks has the wrong history', async (t) => {
  const sample = await createSample(t);
  const world = new ReplayWorld();
  world.readHook = (info) => {
    if (info.group === 'dsh-default' && info.branch === 'after') {
      return {
        messages: info.session.imported.slice(0, 1).map(({ role, text }) => ({
          role,
          text,
        })),
        evidence: world.evidence(info.session, 'read'),
      };
    }
    return undefined;
  };

  const outcome = await runExperiment(inputFor(sample), world.adapters);
  const results = await readResults(outcome.runDir);
  const before = resultsFor(results, 'dsh-default', 'before')[0];
  const after = resultsFor(results, 'dsh-default', 'after')[0];

  assert.equal(before?.status, 'missing');
  assert.equal(before?.error?.code, 'PAIR_NOT_RUN');
  assert.equal(after?.status, 'failed');
  assert.equal(after?.error?.code, 'HISTORY_MISMATCH');
  assert.equal(after?.history?.firstMismatch?.field, 'count');
  assert.equal(
    world.log.some(
      (entry) =>
        entry === 'probe:dsh-default:before' ||
        entry === 'probe:dsh-default:after',
    ),
    false,
  );
  assert.equal(
    world.log.filter((entry) => entry === 'compact:dsh-default:after').length,
    0,
  );
  assert.ok(world.log.includes('import:dsh-default:before'));
  assert.ok(world.log.includes('read:dsh-default:before'));
});

test('keeps probe data from a domain error and still probes after', async (t) => {
  const sample = await createSample(t);
  const world = new ReplayWorld();
  world.probeHook = ({ group, branch, prompt, session }) => {
    if (group === 'codex-native' && branch === 'before') {
      throw new AdapterError({
        code: 'FIRST_REQUEST_FAILED',
        status: 'failed',
        message: 'SECRET PATH /tmp/private',
        probe: session.buildProbe(prompt, { finalText: CORRECT_FINAL_TEXT }),
      });
    }
    return session.buildProbe(prompt);
  };

  const outcome = await runExperiment(inputFor(sample), world.adapters);
  const results = await readResults(outcome.runDir);
  const before = resultsFor(results, 'codex-native', 'before')[0];
  const after = resultsFor(results, 'codex-native', 'after')[0];

  assert.equal(before?.status, 'failed');
  assert.equal(before?.error?.code, 'FIRST_REQUEST_FAILED');
  assert.equal(before?.probe?.usage?.inputTotal, 500);
  assert.ok((before?.score?.length ?? 0) > 0);
  assert.ok(before?.score?.every((score) => score.verdict === 'correct'));
  assert.equal(before?.history?.requestHistorySha256 !== null, true);
  assert.equal(after?.status, 'ok');
  assert.ok(world.log.includes('probe:codex-native:after'));
  assert.ok(
    world.log.indexOf('close:codex-native:before') <
      world.log.indexOf('close:codex-native:after'),
  );
  assert.doesNotMatch(outcome.summary, /SECRET PATH/);
  assert.doesNotMatch(JSON.stringify(results), /SECRET PATH/);
});

test('times out a host that ignores cancellation and still runs its partner', async (t) => {
  const sample = await createSample(t);
  const world = new ReplayWorld();
  let aborted = false;
  world.probeHook = ({ group, branch, prompt, session, signal }) => {
    if (group === 'dsh-retain-20k' && branch === 'before') {
      signal.addEventListener('abort', () => {
        aborted = true;
      });
      return new Promise<Probe>(() => {});
    }
    return session.buildProbe(prompt);
  };

  const outcome = await runExperiment(
    inputFor(sample, { timeoutMs: { probe: 25 } }),
    world.adapters,
  );
  const results = await readResults(outcome.runDir);
  const before = resultsFor(results, 'dsh-retain-20k', 'before')[0];
  const after = resultsFor(results, 'dsh-retain-20k', 'after')[0];

  assert.equal(aborted, true);
  assert.equal(before?.status, 'failed');
  assert.equal(before?.error?.code, 'TIMEOUT');
  assert.equal(after?.status, 'ok');
  assert.ok(world.log.includes('probe:dsh-retain-20k:after'));
  assert.ok(world.log.includes('close:dsh-retain-20k:before'));
});

test('validates actual request evidence before marking a probe ok', async (t) => {
  const cases: ReadonlyArray<{
    name: string;
    branch: Branch;
    mutate: (probe: Probe) => Probe;
    status: AttemptResult['status'];
    code: string;
  }> = [
    {
      name: 'missing prompt hash',
      branch: 'before',
      mutate: (probe) => ({
        ...probe,
        requestCheck: { ...probe.requestCheck!, promptSha256: null },
      }),
      status: 'missing',
      code: 'PROMPT_EVIDENCE_MISSING',
    },
    {
      name: 'wrong prompt hash',
      branch: 'before',
      mutate: (probe) => ({
        ...probe,
        requestCheck: { ...probe.requestCheck!, promptSha256: '0'.repeat(64) },
      }),
      status: 'failed',
      code: 'PROMPT_MISMATCH',
    },
    {
      name: 'missing request history hash',
      branch: 'before',
      mutate: (probe) => ({
        ...probe,
        requestCheck: { ...probe.requestCheck!, historySha256: null },
      }),
      status: 'missing',
      code: 'HISTORY_EVIDENCE_MISSING',
    },
    {
      name: 'wrong request history hash',
      branch: 'before',
      mutate: (probe) => ({
        ...probe,
        requestCheck: { ...probe.requestCheck!, historySha256: '0'.repeat(64) },
      }),
      status: 'failed',
      code: 'HISTORY_MISMATCH',
    },
    {
      name: 'missing checkpoint',
      branch: 'after',
      mutate: (probe) => ({
        ...probe,
        requestCheck: { ...probe.requestCheck!, checkpointId: null },
      }),
      status: 'missing',
      code: 'CHECKPOINT_EVIDENCE_MISSING',
    },
    {
      name: 'wrong checkpoint',
      branch: 'after',
      mutate: (probe) => ({
        ...probe,
        requestCheck: { ...probe.requestCheck!, checkpointId: 'other' },
      }),
      status: 'failed',
      code: 'CHECKPOINT_MISMATCH',
    },
    {
      name: 'missing request evidence',
      branch: 'before',
      mutate: (probe) => ({
        ...probe,
        requestCheck: { ...probe.requestCheck!, evidence: null },
      }),
      status: 'missing',
      code: 'REQUEST_EVIDENCE_MISSING',
    },
    {
      name: 'missing usage',
      branch: 'before',
      mutate: (probe) => ({ ...probe, usage: null }),
      status: 'missing',
      code: 'USAGE_MISSING',
    },
    {
      name: 'wrong provider',
      branch: 'before',
      mutate: (probe) => ({
        ...probe,
        actualRoute: { ...probe.actualRoute, provider: 'other-provider' },
      }),
      status: 'failed',
      code: 'ROUTE_MISMATCH',
    },
    {
      name: 'wrong model',
      branch: 'before',
      mutate: (probe) => ({
        ...probe,
        actualRoute: { ...probe.actualRoute, model: 'other-model' },
      }),
      status: 'failed',
      code: 'ROUTE_MISMATCH',
    },
    {
      name: 'wrong effort',
      branch: 'before',
      mutate: (probe) => ({
        ...probe,
        actualRoute: { ...probe.actualRoute, effort: 'low' },
      }),
      status: 'failed',
      code: 'EFFORT_MISMATCH',
    },
  ];

  for (const testCase of cases) {
    await t.test(testCase.name, async (t) => {
      const sample = await createSample(t);
      const world = new ReplayWorld();
      world.probeHook = ({ group, branch, prompt, session }) => {
        const probe = session.buildProbe(prompt);
        return group === 'codex-native' && branch === testCase.branch
          ? testCase.mutate(probe)
          : probe;
      };

      const outcome = await runExperiment(
        inputFor(sample, {
          mode: 'full',
          model: { id: 'test-model', effort: 'high' },
        }),
        world.adapters,
      );
      const result = resultsFor(
        await readResults(outcome.runDir),
        'codex-native',
        testCase.branch,
      )[0];

      assert.equal(result?.status, testCase.status);
      assert.equal(result?.error?.code, testCase.code);
      assert.ok(result?.probe !== null);
      assert.ok(result?.score !== null);
    });
  }
});

test('keeps usage and marks every question invalid when the answer format is bad', async (t) => {
  const sample = await createSample(t);
  const world = new ReplayWorld();
  world.finalText = '{"Q01": 42, "Q02":';

  const outcome = await runExperiment(inputFor(sample), world.adapters);
  const results = await readResults(outcome.runDir);

  assert.ok(results.every((result) => result.status === 'ok'));
  for (const result of results) {
    assert.ok(result.probe?.usage !== null);
    assert.ok(result.score !== null);
    assert.ok(result.score.every((score) => score.verdict === 'invalid'));
  }
});

test('stops before import when a real-mode capacity check fails', async (t) => {
  const sample = await createSample(t);
  const world = new ReplayWorld();
  for (const group of GROUPS) {
    world.routeOverrides[group] = {
      contextWindow: 1,
      outputReserve: 0,
    };
  }

  const outcome = await runExperiment(
    inputFor(sample, {
      mode: 'full',
      model: { id: 'test-model', effort: 'high' },
    }),
    world.adapters,
  );
  const results = await readResults(outcome.runDir);

  for (const group of GROUPS) {
    const before = resultsFor(results, group, 'before')[0];
    const after = resultsFor(results, group, 'after')[0];
    assert.equal(before?.status, 'failed');
    assert.equal(before?.error?.code, 'CAPACITY_EXCEEDED');
    assert.equal(after?.status, 'failed');
    assert.equal(after?.error?.code, 'CAPACITY_EXCEEDED');
  }
  assert.equal(
    world.log.some(
      (entry) => entry.endsWith(':before') || entry.endsWith(':after'),
    ),
    false,
  );
});

test('records preflight failures per branch and still shows the routes', async (t) => {
  const sample = await createSample(t);
  const world = new ReplayWorld();
  world.routeHook = (group) => {
    if (group === 'codex-native') {
      throw new AdapterError({
        status: 'missing',
        code: 'ROUTE_EVIDENCE_MISSING',
      });
    }
    return undefined;
  };

  const outcome = await runExperiment(inputFor(sample), world.adapters);
  const results = await readResults(outcome.runDir);

  for (const branch of BRANCHES) {
    const result = resultsFor(results, 'codex-native', branch)[0];
    assert.equal(result?.status, 'missing');
    assert.equal(result?.error?.code, 'ROUTE_EVIDENCE_MISSING');
  }
  assert.equal(
    world.log.some((entry) => entry.startsWith('open:codex-native:')),
    false,
  );
  assert.equal(outcome.manifest.groups['codex-native'].route, null);
  assert.match(outcome.summary, /ROUTE_EVIDENCE_MISSING/);
  assert.match(outcome.summary, /\| codex-native \| 未知/);
});

test('resumes by reusing each successful side of a pair', async (t) => {
  const sample = await createSample(t);
  const world = new ReplayWorld();
  world.probeHook = ({ group, branch, prompt, session }) => {
    if (
      (group === 'codex-native' && branch === 'before') ||
      (group === 'dsh-default' && branch === 'after')
    ) {
      throw new AdapterError({
        status: 'failed',
        code: 'FIRST_REQUEST_FAILED',
      });
    }
    return session.buildProbe(prompt);
  };

  const first = await runExperiment(inputFor(sample), world.adapters);
  world.resetLog();
  world.probeHook = null;

  const resumed = await runExperiment(
    inputFor(sample, { resume: first.runId }),
    world.adapters,
  );
  const results = await readResults(resumed.runDir);

  assert.deepEqual(
    resultsFor(results, 'codex-native', 'before').map((result) => [
      result.attempt,
      result.status,
    ]),
    [
      [1, 'failed'],
      [2, 'ok'],
    ],
  );
  assert.deepEqual(
    resultsFor(results, 'dsh-default', 'after').map((result) => [
      result.attempt,
      result.status,
    ]),
    [
      [1, 'failed'],
      [2, 'ok'],
    ],
  );
  assert.deepEqual(
    resultsFor(results, 'dsh-default', 'before').map((result) => result.attempt),
    [1],
  );
  assert.deepEqual(
    resultsFor(results, 'codex-native', 'after').map((result) => result.attempt),
    [1],
  );

  const opens = world.log.filter((entry) => entry.startsWith('open:'));
  assert.deepEqual(opens.sort(), [
    'open:codex-native:before',
    'open:dsh-default:after',
  ]);
  assert.match(resumed.summary, /ok 12/);
});

test('recovers a truncated tail and an orphan attempt before incrementing', async (t) => {
  const sample = await createSample(t);
  const world = new ReplayWorld();
  world.probeHook = ({ group, branch, prompt, session }) => {
    if (group === 'dsh-default' && branch === 'after') {
      throw new AdapterError({
        status: 'failed',
        code: 'FIRST_REQUEST_FAILED',
      });
    }
    return session.buildProbe(prompt);
  };

  const first = await runExperiment(inputFor(sample), world.adapters);
  const orphanPaths = attemptPaths(first.runDir, 'dsh-default', 'after', 2);
  await writeAttemptMarker(orphanPaths, {
    runId: first.runId,
    group: 'dsh-default',
    branch: 'after',
    attempt: 2,
    startedAt: new Date().toISOString(),
    stage: 'probe',
  });
  await appendFile(
    join(first.runDir, 'results.jsonl'),
    '{"schemaVersion":1,',
    'utf8',
  );

  world.resetLog();
  world.probeHook = null;
  const resumed = await runExperiment(
    inputFor(sample, { resume: first.runId }),
    world.adapters,
  );
  const results = await readResults(resumed.runDir);
  const after = resultsFor(results, 'dsh-default', 'after');

  assert.deepEqual(
    after.map((result) => [result.attempt, result.status]),
    [
      [1, 'failed'],
      [2, 'missing'],
      [3, 'ok'],
    ],
  );
  assert.equal(after[1]?.error?.code, 'INTERRUPTED_BEFORE_WRITE');
  assert.equal(after[1]?.stage, 'probe');
  assert.equal(
    world.log.some((entry) => entry === 'open:dsh-default:before'),
    false,
  );
  assert.ok(world.log.includes('open:dsh-default:after'));

  const finalText = await readFile(join(resumed.runDir, 'results.jsonl'), 'utf8');
  assert.ok(finalText.endsWith('\n'));
  for (const line of finalText.trimEnd().split('\n')) {
    assert.doesNotThrow(() => JSON.parse(line));
  }
});

test('reports an invalid middle result line instead of truncating it', async (t) => {
  const sample = await createSample(t);
  const world = new ReplayWorld();
  const first = await runExperiment(inputFor(sample), world.adapters);
  const resultsPath = join(first.runDir, 'results.jsonl');
  const lines = (await readFile(resultsPath, 'utf8')).trimEnd().split('\n');
  lines[1] = 'not json';
  await writeFile(resultsPath, lines.join('\n') + '\n', 'utf8');
  world.resetLog();

  await assert.rejects(
    runExperiment(inputFor(sample, { resume: first.runId }), world.adapters),
    /results\.jsonl line 2/,
  );
  assert.equal(world.log.length, 0);
});

test('marks a null final answer as missing but retains usage', async (t) => {
  const sample = await createSample(t);
  const world = new ReplayWorld();
  world.finalText = null;

  const outcome = await runExperiment(inputFor(sample), world.adapters);
  const results = await readResults(outcome.runDir);

  assert.equal(results.length, 12);
  for (const result of results) {
    assert.equal(result.status, 'missing');
    assert.equal(result.error?.code, 'ANSWER_MISSING');
    assert.equal(result.score, null);
    assert.ok(result.probe?.usage !== null);
  }
});

test('uses sample message numbers for selected history mismatches', async (t) => {
  const sample = await createSample(t);
  const world = new ReplayWorld();
  world.readHook = (info) => {
    if (info.group === 'dsh-default' && info.branch === 'before') {
      const messages = info.session.imported.map(({ role, text }) => ({
        role,
        text,
      }));
      if (messages[0] !== undefined) {
        messages[0] = { ...messages[0], text: 'wrong text' };
      }
      return {
        messages,
        evidence: world.evidence(info.session, 'read'),
      };
    }
    return undefined;
  };

  const outcome = await runExperiment(
    inputFor(sample, {
      smoke: {
        firstMessage: 2,
        lastMessage: 3,
        questionIds: ['Q02'],
      },
    }),
    world.adapters,
  );
  const before = resultsFor(
    await readResults(outcome.runDir),
    'dsh-default',
    'before',
  )[0];

  assert.equal(before?.history?.firstMismatch?.message, 2);
  assert.equal(before?.history?.firstMismatch?.field, 'text');
  const mapping = (await readFile(
    join(
      outcome.runDir,
      'evidence',
      'dsh-default',
      'before',
      '1',
      'import-map.jsonl',
    ),
    'utf8',
  ))
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(
    mapping.map((entry) => entry.sampleMessage),
    [2, 3],
  );
});

test('blocks every empty when a real-mode preflight group is not ready', async (t) => {
  const sample = await createSample(t);
  const world = new ReplayWorld();
  world.routeHook = (group) => {
    if (group === 'codex-native') {
      throw new AdapterError({
        status: 'failed',
        code: 'EFFORT_MISMATCH',
      });
    }
    return undefined;
  };

  const outcome = await runExperiment(
    inputFor(sample, {
      mode: 'full',
      model: { id: 'test-model', effort: 'high' },
    }),
    world.adapters,
  );
  const results = await readResults(outcome.runDir);

  for (const branch of BRANCHES) {
    const failed = resultsFor(results, 'codex-native', branch)[0];
    assert.equal(failed?.status, 'failed');
    assert.equal(failed?.error?.code, 'EFFORT_MISMATCH');
  }
  for (const group of GROUPS.filter((group) => group !== 'codex-native')) {
    for (const branch of BRANCHES) {
      const unused = resultsFor(results, group, branch)[0];
      assert.equal(unused?.status, 'missing');
      assert.equal(unused?.error?.code, 'NOT_RUN');
    }
  }
  assert.equal(
    world.log.filter((entry) => entry.startsWith('open:')).length,
    0,
  );
});

test('uses verified empty route readings before capacity checks', async (t) => {
  const sample = await createSample(t);
  const world = new ReplayWorld();
  world.routeHook = (group) => ({
    version: 'replay-1',
    route: {
      ...world.routeFor(group),
      contextWindow: null,
      maxInputTokens: null,
      outputReserve: null,
    },
  });

  const outcome = await runExperiment(
    inputFor(sample, {
      mode: 'full',
      model: { id: 'test-model', effort: 'high' },
    }),
    world.adapters,
  );
  const results = await readResults(outcome.runDir);

  assert.equal(results.length, 12);
  assert.ok(results.every((result) => result.status === 'ok'));
  assert.equal(
    outcome.manifest.groups['codex-native'].route?.contextWindow,
    200_000,
  );
});

test('treats a maxInputTokens shortfall as a capacity failure', async (t) => {
  const sample = await createSample(t);
  const world = new ReplayWorld();
  for (const group of GROUPS) {
    world.routeOverrides[group] = { maxInputTokens: 1 };
  }

  const outcome = await runExperiment(
    inputFor(sample, {
      mode: 'full',
      model: { id: 'test-model', effort: 'high' },
    }),
    world.adapters,
  );
  const results = await readResults(outcome.runDir);

  for (const group of GROUPS) {
    for (const branch of ['before', 'after'] as const) {
      const result = resultsFor(results, group, branch)[0];
      assert.equal(result?.status, 'failed');
      assert.equal(result?.error?.code, 'CAPACITY_EXCEEDED');
    }
  }
  assert.equal(
    world.log.some(
      (entry) => entry.endsWith(':before') || entry.endsWith(':after'),
    ),
    false,
  );
});

test('keeps a preflight maxInputTokens when empty omits it', async (t) => {
  const sample = await createSample(t);
  const world = new ReplayWorld();
  world.routeHook = (group) =>
    group === 'codex-native'
      ? {
          version: 'replay-1',
          route: {
            ...world.routeFor(group),
            contextWindow: 350_000,
            maxInputTokens: 1,
            outputReserve: 32_000,
          },
        }
      : undefined;

  const outcome = await runExperiment(
    inputFor(sample, {
      mode: 'full',
      model: { id: 'test-model', effort: 'high' },
    }),
    world.adapters,
  );
  const results = await readResults(outcome.runDir);

  assert.equal(
    outcome.manifest.groups['codex-native'].route?.maxInputTokens,
    1,
  );
  for (const branch of ['before', 'after'] as const) {
    const result = resultsFor(results, 'codex-native', branch)[0];
    assert.equal(result?.status, 'failed');
    assert.equal(result?.error?.code, 'CAPACITY_EXCEEDED');
    assert.equal(
      world.log.includes(`open:codex-native:${branch}`),
      false,
    );
  }
});

test('keeps probe evidence when close fails after success', async (t) => {
  const sample = await createSample(t);
  const world = new ReplayWorld();
  world.closeHook = (group, branch) => {
    if (group === 'codex-native' && branch === 'before') {
      throw new AdapterError({
        status: 'missing',
        code: 'CLOSE_FAILED',
      });
    }
  };

  const outcome = await runExperiment(inputFor(sample), world.adapters);
  const results = await readResults(outcome.runDir);
  const before = resultsFor(results, 'codex-native', 'before')[0];
  const after = resultsFor(results, 'codex-native', 'after')[0];

  assert.equal(before?.status, 'missing');
  assert.equal(before?.error?.code, 'CLOSE_FAILED');
  assert.ok(before?.probe?.usage !== null);
  assert.ok(before?.score !== null);
  assert.equal(after?.status, 'ok');
});

test('closes a session that resolves after an open timeout', async (t) => {
  const sample = await createSample(t);
  const world = new ReplayWorld();
  world.openHook = async (group, branch) => {
    if (group === 'codex-native' && branch === 'before') {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  await runExperiment(
    inputFor(sample, { timeoutMs: { prepare: 5 } }),
    world.adapters,
  );
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.ok(world.log.includes('close:codex-native:before'));
});

test('rejects resume when implementation, adapter config, or routes changed', async (t) => {
  const sample = await createSample(t);
  const world = new ReplayWorld();
  const first = await runExperiment(inputFor(sample), world.adapters);

  await assert.rejects(
    runExperiment(
      inputFor(sample, {
        resume: first.runId,
        implementationRef: 'other-implementation',
      }),
      world.adapters,
    ),
    (error: unknown) =>
      error instanceof RunError &&
      error.code === 'RESUME_IMPLEMENTATION_MISMATCH',
  );
  await assert.rejects(
    runExperiment(
      inputFor(sample, {
        resume: first.runId,
        adapterConfigSha256: sha256('other-adapter-config'),
      }),
      world.adapters,
    ),
    (error: unknown) =>
      error instanceof RunError &&
      error.code === 'RESUME_ADAPTER_CONFIG_MISMATCH',
  );

  world.routeOverrides['codex-native'] = { provider: 'other-provider' };
  await assert.rejects(
    runExperiment(inputFor(sample, { resume: first.runId }), world.adapters),
    (error: unknown) =>
      error instanceof RunError && error.code === 'RESUME_ROUTE_MISMATCH',
  );
  delete world.routeOverrides['codex-native'];

  world.routeHook = (group) =>
    group === 'codex-native'
      ? { version: 'replay-2', route: world.routeFor(group) }
      : undefined;
  await assert.rejects(
    runExperiment(inputFor(sample, { resume: first.runId }), world.adapters),
    (error: unknown) =>
      error instanceof RunError && error.code === 'RESUME_ROUTE_MISMATCH',
  );
});

test('retains a successful route when resume cannot preflight it again', async (t) => {
  const sample = await createSample(t);
  const world = new ReplayWorld();
  world.probeHook = ({ group, branch, prompt, session }) => {
    if (group === 'codex-native' && branch === 'after') {
      throw new AdapterError({
        status: 'failed',
        code: 'FIRST_REQUEST_FAILED',
      });
    }
    return session.buildProbe(prompt);
  };
  const first = await runExperiment(inputFor(sample), world.adapters);
  const previousRoute = first.manifest.groups['codex-native'].route;
  const previousVersion = first.manifest.groups['codex-native'].version;
  assert.ok(previousRoute !== null);

  world.resetLog();
  world.probeHook = null;
  world.routeHook = (group) => {
    if (group === 'codex-native') {
      throw new AdapterError({
        status: 'missing',
        code: 'ROUTE_EVIDENCE_MISSING',
      });
    }
    return undefined;
  };
  const resumed = await runExperiment(
    inputFor(sample, { resume: first.runId }),
    world.adapters,
  );

  assert.deepEqual(
    resumed.manifest.groups['codex-native'].route,
    previousRoute,
  );
  assert.equal(
    resumed.manifest.groups['codex-native'].version,
    previousVersion,
  );
  assert.equal(
    world.log.some((entry) => entry.startsWith('open:codex-native:')),
    false,
  );
  const after = resultsFor(
    await readResults(resumed.runDir),
    'codex-native',
    'after',
  );
  assert.equal(after.at(-1)?.status, 'missing');
  assert.equal(after.at(-1)?.error?.code, 'ROUTE_EVIDENCE_MISSING');
});

test('rejects a resume with a different config digest', async (t) => {
  const sample = await createSample(t);
  const world = new ReplayWorld();
  const first = await runExperiment(inputFor(sample), world.adapters);

  await assert.rejects(
    runExperiment(
      inputFor(sample, {
        resume: first.runId,
        model: { id: 'other-model', effort: 'high' },
      }),
      world.adapters,
    ),
    (error: unknown) =>
      error instanceof RunError && error.code === 'RESUME_CONFIG_MISMATCH',
  );
});
