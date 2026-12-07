import assert from 'node:assert/strict';
import test from 'node:test';

import {
  parseResultsJsonl,
  renderSummary,
  resolveQuestionSections,
  scoreAnswer,
  selectAttempts,
  type SummaryManifest,
} from '../src/report.ts';
import type {
  AttemptResult,
  Branch,
  Compaction,
  EvidenceRef,
  GroupId,
  QuestionScore,
  QuestionSection,
  Route,
  SampleAnswer,
  SampleMessage,
  Usage,
} from '../src/protocol.ts';

const RUN_ID = 'run-test';
const ROUTE: Route = {
  provider: 'test-provider',
  model: 'test-model',
  api: null,
  endpoint: null,
  effort: 'high',
  contextWindow: 1000,
  maxInputTokens: null,
  outputReserve: 100,
};
const GROUPS: readonly GroupId[] = [
  'codex-native',
  'dsh-default',
  'dsh-retain-20k',
  'pi-default',
];

function summaryManifest(
  routes: Partial<Record<GroupId, Route>> = {},
): SummaryManifest {
  const groups = {} as Record<GroupId, { route: Route }>;
  for (const group of GROUPS) {
    groups[group] = { route: routes[group] ?? ROUTE };
  }
  return { runId: RUN_ID, groups };
}

function makeUsage(
  inputTotal: number,
  evidence: EvidenceRef = { path: 'usage.jsonl', selector: 'line 1' },
): Usage {
  return {
    inputTotal,
    cacheRead: null,
    cacheWrite: null,
    output: null,
    evidence,
  };
}

function makeAttempt(options: {
  group: GroupId;
  branch: Branch;
  attempt: number;
  status: AttemptResult['status'];
  runId?: string;
  inputTotal?: number;
  evidence?: EvidenceRef;
  score?: QuestionScore[] | null;
  compaction?: Compaction | null;
  error?: AttemptResult['error'];
}): AttemptResult {
  const inputTotal = options.inputTotal;
  const usage =
    inputTotal === undefined
      ? null
      : makeUsage(
          inputTotal,
          options.evidence ?? { path: 'usage.jsonl', selector: 'line 1' },
        );
  return {
    schemaVersion: 1,
    runId: options.runId ?? RUN_ID,
    group: options.group,
    branch: options.branch,
    attempt: options.attempt,
    startedAt: '2025-01-01T00:00:00Z',
    endedAt: '2025-01-01T00:00:01Z',
    status: options.status,
    stage: 'done',
    sessionId: null,
    promptSha256: 'prompt-sha',
    history: null,
    compaction: options.compaction ?? null,
    probe:
      usage === null
        ? null
        : {
            requestId: `request-${options.group}-${options.branch}-${options.attempt}`,
            responseId: null,
            actualRoute: ROUTE,
            finalText: null,
            usage,
            evidence: [],
          },
    score: options.score ?? null,
    error: options.error ?? null,
    evidence: [],
  };
}

function jsonl(attempts: readonly AttemptResult[]): string {
  return attempts.length === 0
    ? ''
    : attempts.map((attempt) => JSON.stringify(attempt)).join('\n') + '\n';
}

function questionScore(
  id: string,
  section: QuestionSection,
  verdict: QuestionScore['verdict'],
): QuestionScore {
  return { id, section, actual: 'SECRET ACTUAL', verdict };
}

test('scoreAnswer normalizes NFC and trims while keeping case and actual text', () => {
  const answers: Record<string, SampleAnswer> = {
    Q01: {
      answer: 'café',
      accept: [],
      evidence: { message: 1, excerpt: 'a' },
    },
    Q02: {
      answer: 'Answer',
      accept: [],
      evidence: { message: 1, excerpt: 'b' },
    },
    Q03: {
      answer: 'x',
      accept: ['ex'],
      evidence: { message: 1, excerpt: 'c' },
    },
    Q04: {
      answer: 'y',
      accept: [],
      evidence: { message: 1, excerpt: 'd' },
    },
    Q05: {
      answer: 'z',
      accept: [],
      evidence: { message: 1, excerpt: 'e' },
    },
    Q06: {
      answer: 'w',
      accept: [],
      evidence: { message: 1, excerpt: 'f' },
    },
  };
  const sections: Record<string, QuestionSection> = {
    Q01: 'early',
    Q02: 'middle',
    Q03: 'late',
    Q04: 'early',
    Q05: 'middle',
    Q06: 'late',
  };
  const finalText = JSON.stringify({
    Q05: 42,
    Q04: null,
    Q03: ' ex ',
    Q02: 'answer',
    Q01: '  cafe\u0301  ',
    EXTRA: 'ignored',
  });

  const scores = scoreAnswer(finalText, answers, sections);

  assert.deepEqual(
    scores.map(({ id, section, actual, verdict }) => [
      id,
      section,
      actual,
      verdict,
    ]),
    [
      ['Q01', 'early', '  cafe\u0301  ', 'correct'],
      ['Q02', 'middle', 'answer', 'incorrect'],
      ['Q03', 'late', ' ex ', 'correct'],
      ['Q04', 'early', null, 'missing'],
      ['Q05', 'middle', null, 'invalid'],
      ['Q06', 'late', null, 'missing'],
    ],
  );
});

test('scoreAnswer marks all questions invalid when the root is not an object', () => {
  const answers: Record<string, SampleAnswer> = {
    Q01: {
      answer: 'a',
      accept: [],
      evidence: { message: 1, excerpt: 'a' },
    },
  };
  const sections: Record<string, QuestionSection> = { Q01: 'early' };

  for (const text of ['', 'not json', '[]', 'null', '42', '"text"']) {
    const [score] = scoreAnswer(text, answers, sections);
    assert.deepEqual(score, {
      id: 'Q01',
      section: 'early',
      actual: null,
      verdict: 'invalid',
    });
  }

  assert.deepEqual(scoreAnswer('{}', answers, sections), [
    { id: 'Q01', section: 'early', actual: null, verdict: 'missing' },
  ]);
});

test('resolveQuestionSections maps prefix token positions to thirds', () => {
  const fullHistory: SampleMessage[] = [
    { sampleMessage: 1, role: 'user', text: 'alpha beta gamma' },
    { sampleMessage: 2, role: 'assistant', text: 'delta epsilon' },
    { sampleMessage: 3, role: 'user', text: 'zeta' },
  ];
  const answers: Record<string, SampleAnswer> = {
    Q01: {
      answer: 'alpha',
      accept: [],
      evidence: { message: 1, excerpt: 'alpha' },
    },
    Q02: {
      answer: 'gamma',
      accept: [],
      evidence: { message: 1, excerpt: 'gamma' },
    },
    Q03: {
      answer: 'zeta',
      accept: [],
      evidence: { message: 3, excerpt: 'zeta' },
    },
  };

  assert.deepEqual(resolveQuestionSections(fullHistory, answers), {
    Q01: 'early',
    Q02: 'middle',
    Q03: 'late',
  });
});

test('resolveQuestionSections treats special markers as ordinary text', () => {
  const fullHistory: SampleMessage[] = [
    { sampleMessage: 1, role: 'user', text: '<|endoftext|>' },
  ];
  const answers: Record<string, SampleAnswer> = {
    Q01: {
      answer: 'marker',
      accept: [],
      evidence: { message: 1, excerpt: '<|endoftext|>' },
    },
  };

  assert.deepEqual(resolveQuestionSections(fullHistory, answers), {
    Q01: 'early',
  });
});

test('renderSummary selects the highest ok attempt regardless of line order', () => {
  const failed = makeAttempt({
    group: 'codex-native',
    branch: 'empty',
    attempt: 3,
    status: 'failed',
    inputTotal: 900,
    evidence: { path: 'failed-usage.jsonl', selector: 'line 9' },
  });
  const ok1 = makeAttempt({
    group: 'codex-native',
    branch: 'empty',
    attempt: 1,
    status: 'ok',
    inputTotal: 0,
    evidence: { path: 'ok-1.jsonl', selector: 'line 1' },
  });
  const ok2 = makeAttempt({
    group: 'codex-native',
    branch: 'empty',
    attempt: 2,
    status: 'ok',
    inputTotal: 100,
    evidence: { path: 'ok-2.jsonl', selector: 'line 2' },
  });
  const zero = makeAttempt({
    group: 'codex-native',
    branch: 'before',
    attempt: 1,
    status: 'ok',
    inputTotal: 0,
    evidence: { path: 'zero.jsonl', selector: null },
  });

  const summary = renderSummary(
    summaryManifest(),
    jsonl([failed, ok2, ok1, zero]),
  );

  assert.match(summary, /分支状态：ok 2，failed 0，missing 10。/);
  assert.match(
    summary,
    /\| codex-native \| empty \| #2 \| ok \| - \| 100 \|/,
  );
  assert.match(summary, /ok-2\.jsonl \(line 2\)/);
  assert.match(
    summary,
    /\| codex-native \| before \| #1 \| ok \| - \| 0 \|/,
  );
  assert.doesNotMatch(summary, /#3/);
  assert.doesNotMatch(summary, /failed-usage\.jsonl/);
});

test('renderSummary uses the latest attempt when no ok attempt exists', () => {
  const older = makeAttempt({
    group: 'dsh-retain-20k',
    branch: 'after',
    attempt: 4,
    status: 'failed',
    inputTotal: 40,
  });
  const newest = makeAttempt({
    group: 'dsh-retain-20k',
    branch: 'after',
    attempt: 5,
    status: 'missing',
    inputTotal: 50,
  });

  const summary = renderSummary(
    summaryManifest(),
    jsonl([newest, older]),
  );

  assert.match(summary, /分支状态：ok 0，failed 0，missing 12。/);
  assert.match(
    summary,
    /\| dsh-retain-20k \| after \| #5 \| missing \| - \| 50 \|/,
  );
  assert.doesNotMatch(summary, /#4/);
});

test('renderSummary treats an empty results file as twelve missing branches', () => {
  const summary = renderSummary(summaryManifest(), '');
  assert.match(summary, /分支状态：ok 0，failed 0，missing 12。/);
});

test('renderSummary tolerates missing or null manifest routes', () => {
  const manifest: SummaryManifest = {
    runId: RUN_ID,
    groups: {
      'codex-native': { route: null },
      'dsh-default': null,
    },
  };

  const summary = renderSummary(manifest, '');

  assert.match(
    summary,
    /\| codex-native \| 未知 \| 未知 \| 未知 \| 未知 \| 未知 \|/,
  );
  assert.match(
    summary,
    /\| dsh-default \| 未知 \| 未知 \| 未知 \| 未知 \| 未知 \|/,
  );
  assert.match(
    summary,
    /\| dsh-retain-20k \| 未知 \| 未知 \| 未知 \| 未知 \| 未知 \|/,
  );
  assert.match(
    summary,
    /\| pi-default \| 未知 \| 未知 \| 未知 \| 未知 \| 未知 \|/,
  );
  assert.match(summary, /全组有效窗口最小值（commonWindow）：未知/);
  assert.match(summary, /全组有效输出预留最大值（referenceOutputReserve）：未知/);
  assert.match(renderSummary({ runId: RUN_ID }, ''), /\| pi-default \| 未知/);
  assert.throws(() => renderSummary({ runId: '' }, ''), /runId/);
});

test('renderSummary escapes dynamic markdown table cells', () => {
  const evidence = {
    path: 'runs/a|b.jsonl',
    selector: 'line|1\n<b>x</b>&y',
  };
  const attempt = makeAttempt({
    group: 'codex-native',
    branch: 'after',
    attempt: 1,
    status: 'ok',
    inputTotal: 1,
    evidence,
    score: [],
  });
  const summary = renderSummary(
    summaryManifest({
      'codex-native': {
        ...ROUTE,
        provider: 'p|q',
        model: 'm\n<b>',
        effort: 'e&f',
      },
    }),
    jsonl([attempt]),
  );

  assert.match(summary, /p\\\|q/);
  assert.match(summary, /m<br>&lt;b&gt;/);
  assert.match(summary, /e&amp;f/);
  assert.match(
    summary,
    /runs\/a\\\|b\.jsonl \(line\\\|1<br>&lt;b&gt;x&lt;\/b&gt;&amp;y\)/,
  );
  assert.doesNotMatch(summary, /<b>x<\/b>/);
});

test('pair validity requires both inputs while after headroom remains', () => {
  const before = makeAttempt({
    group: 'dsh-default',
    branch: 'before',
    attempt: 1,
    status: 'ok',
    score: [questionScore('Q01', 'early', 'correct')],
  });
  const after = makeAttempt({
    group: 'dsh-default',
    branch: 'after',
    attempt: 1,
    status: 'ok',
    inputTotal: 100,
    score: [questionScore('Q01', 'early', 'incorrect')],
  });

  const summary = renderSummary(
    summaryManifest(),
    jsonl([before, after]),
  );

  assert.match(
    summary,
    /\| dsh-default \| #1 \/ #1 \| 无效 \| 未知 \| 800 \| 未知 \|/,
  );
});

test('pair validity accepts zero inputs and zero savings', () => {
  const before = makeAttempt({
    group: 'codex-native',
    branch: 'before',
    attempt: 1,
    status: 'ok',
    inputTotal: 0,
    score: [questionScore('Q01', 'early', 'correct')],
  });
  const after = makeAttempt({
    group: 'codex-native',
    branch: 'after',
    attempt: 1,
    status: 'ok',
    inputTotal: 0,
    score: [questionScore('Q01', 'early', 'correct')],
  });

  const summary = renderSummary(
    summaryManifest(),
    jsonl([before, after]),
  );

  assert.match(
    summary,
    /\| codex-native \| #1 \/ #1 \| 有效 \| 0 \| 900 \| 无 \|/,
  );
});

test('degraded uses only after scores that exist', () => {
  const before = makeAttempt({
    group: 'pi-default',
    branch: 'before',
    attempt: 1,
    status: 'ok',
    inputTotal: 10,
    score: [
      questionScore('Q01', 'early', 'correct'),
      questionScore('Q02', 'middle', 'correct'),
      questionScore('Q03', 'late', 'correct'),
    ],
  });
  const after = makeAttempt({
    group: 'pi-default',
    branch: 'after',
    attempt: 1,
    status: 'ok',
    inputTotal: 5,
    score: [
      questionScore('Q01', 'early', 'incorrect'),
      questionScore('Q02', 'middle', 'missing'),
    ],
  });

  const summary = renderSummary(
    summaryManifest(),
    jsonl([before, after]),
  );

  assert.match(
    summary,
    /\| pi-default \| #1 \/ #1 \| 有效 \| 5 \| 895 \| Q01, Q02 \|/,
  );
  assert.doesNotMatch(summary, /Q03/);
});

test('compaction usage labels scope and empty request calls stay unknown', () => {
  const emptyRequest = makeAttempt({
    group: 'dsh-retain-20k',
    branch: 'after',
    attempt: 1,
    status: 'ok',
    inputTotal: 10,
    compaction: {
      kind: 'dsh-basic',
      checkpointId: 'checkpoint-empty',
      effort: null,
      retainedMessageIds: [],
      retainedTokensEstimated: 5,
      retainTarget: null,
      usage: { scope: 'request', calls: [] },
      evidence: [],
    },
  });
  const compactionTotal = makeAttempt({
    group: 'pi-default',
    branch: 'after',
    attempt: 1,
    status: 'ok',
    inputTotal: 20,
    compaction: {
      kind: 'pi-builtin',
      checkpointId: 'checkpoint-total',
      effort: null,
      retainedMessageIds: null,
      retainedTokensEstimated: null,
      retainTarget: null,
      usage: { scope: 'compaction', total: makeUsage(7) },
      evidence: [],
    },
  });

  const summary = renderSummary(
    summaryManifest(),
    jsonl([emptyRequest, compactionTotal]),
  );

  assert.match(
    summary,
    /dsh-retain-20k \| after .*\| 0 \| 5 \| 未知 \|/,
  );
  assert.match(summary, /7（compaction）/);
});

test('exports result parsing and one-pass attempt selection', () => {
  const parsed = parseResultsJsonl(
    jsonl([
      makeAttempt({
        group: 'codex-native',
        branch: 'empty',
        attempt: 2,
        status: 'failed',
        inputTotal: 20,
      }),
      makeAttempt({
        group: 'codex-native',
        branch: 'empty',
        attempt: 1,
        status: 'ok',
        inputTotal: 10,
      }),
      makeAttempt({
        group: 'codex-native',
        branch: 'empty',
        attempt: 3,
        status: 'ok',
        inputTotal: 30,
      }),
    ]),
    RUN_ID,
  );
  const selected = selectAttempts(parsed);

  assert.equal(parsed.length, 3);
  assert.equal(selected.length, 12);
  assert.equal(
    selected.find(
      (entry) =>
        entry.group === 'codex-native' && entry.branch === 'empty',
    )?.result?.attempt,
    3,
  );
});

test('renderSummary reports paired savings, headroom, sections, and degradation', () => {
  const before = makeAttempt({
    group: 'dsh-default',
    branch: 'before',
    attempt: 1,
    status: 'ok',
    inputTotal: 500,
    evidence: { path: 'before-usage.jsonl', selector: 'line 4' },
    score: [
      questionScore('Q01', 'early', 'correct'),
      questionScore('Q02', 'middle', 'incorrect'),
      questionScore('Q03', 'late', 'correct'),
    ],
  });
  const compaction: Compaction = {
    kind: 'dsh-basic',
    checkpointId: 'checkpoint-1',
    effort: null,
    retainedMessageIds: [1, 2, 3],
    retainedTokensEstimated: 0,
    retainTarget: 20000,
    usage: {
      scope: 'request',
      calls: [
        makeUsage(10, { path: 'compact-1.jsonl', selector: 'line 1' }),
        makeUsage(20, { path: 'compact-2.jsonl', selector: 'line 2' }),
      ],
    },
    evidence: [],
  };
  const after = makeAttempt({
    group: 'dsh-default',
    branch: 'after',
    attempt: 2,
    status: 'ok',
    inputTotal: 400,
    evidence: { path: 'after-usage.jsonl', selector: 'line 5' },
    score: [
      questionScore('Q01', 'early', 'incorrect'),
      questionScore('Q02', 'middle', 'incorrect'),
      questionScore('Q03', 'late', 'correct'),
    ],
    compaction,
  });

  const summary = renderSummary(
    summaryManifest(),
    jsonl([after, before]),
  );

  assert.match(summary, /分支状态：ok 2，failed 0，missing 10。/);
  assert.match(
    summary,
    /\| dsh-default \| before \| #1 \| ok \| - \| 500 \| early 1\/1；middle 0\/1；late 1\/1/,
  );
  assert.match(
    summary,
    /\| dsh-default \| after \| #2 \| ok \| - \| 400 \| early 0\/1；middle 0\/1；late 1\/1/,
  );
  assert.match(summary, /\| 3 \| 0 \| 30（request） \|/);
  assert.match(
    summary,
    /\| dsh-default \| #1 \/ #2 \| 有效 \| 100 \| 500 \| Q01 \|/,
  );
  assert.match(summary, /after-usage\.jsonl \(line 5\)/);
  assert.doesNotMatch(summary, /SECRET ACTUAL/);
});

test('renderSummary preserves negative savings and reports unknown headroom', () => {
  const before = makeAttempt({
    group: 'codex-native',
    branch: 'before',
    attempt: 1,
    status: 'ok',
    inputTotal: 100,
    score: [questionScore('Q01', 'early', 'correct')],
  });
  const after = makeAttempt({
    group: 'codex-native',
    branch: 'after',
    attempt: 1,
    status: 'ok',
    inputTotal: 300,
    score: [questionScore('Q01', 'early', 'correct')],
  });

  const summary = renderSummary(
    summaryManifest({ 'pi-default': { ...ROUTE, contextWindow: null } }),
    jsonl([before, after]),
  );

  assert.match(
    summary,
    /\| codex-native \| #1 \/ #1 \| 有效 \| -200 \| 未知 \| 无 \|/,
  );
  assert.match(summary, /全组有效窗口最小值（commonWindow）：未知/);
});

test('renderSummary displays failed/missing scores and usage without a pair', () => {
  const before = makeAttempt({
    group: 'pi-default',
    branch: 'before',
    attempt: 1,
    status: 'failed',
    inputTotal: 10,
    score: [questionScore('Q01', 'early', 'correct')],
    error: { code: 'TIMEOUT', message: 'SECRET ERROR MESSAGE' },
  });
  const after = makeAttempt({
    group: 'pi-default',
    branch: 'after',
    attempt: 1,
    status: 'missing',
    inputTotal: 20,
    score: [questionScore('Q01', 'early', 'incorrect')],
  });

  const summary = renderSummary(
    summaryManifest(),
    jsonl([before, after]),
  );

  assert.match(summary, /分支状态：ok 0，failed 1，missing 11。/);
  assert.match(
    summary,
    /\| pi-default \| before \| #1 \| failed \| TIMEOUT \| 10 \| early 1\/1/,
  );
  assert.match(
    summary,
    /\| pi-default \| after \| #1 \| missing \| - \| 20 \| early 0\/1/,
  );
  assert.match(
    summary,
    /\| pi-default \| #1 \/ #1 \| 无效 \| 未知 \| 880 \| 未知 \|/,
  );
  assert.doesNotMatch(summary, /SECRET ERROR MESSAGE/);
});

test('renderSummary rejects bad result streams with line numbers', () => {
  const valid = makeAttempt({
    group: 'codex-native',
    branch: 'empty',
    attempt: 1,
    status: 'ok',
    inputTotal: 1,
  });
  const cases: Array<{ name: string; text: string; pattern: RegExp }> = [
    {
      name: 'invalid JSON',
      text: '{"SECRET":',
      pattern: /results\.jsonl line 1: invalid JSON/,
    },
    {
      name: 'non-object root',
      text: '[]\n',
      pattern: /results\.jsonl line 1: expected a JSON object/,
    },
    {
      name: 'wrong schema',
      text: jsonl([{ ...valid, schemaVersion: 2 } as unknown as AttemptResult]),
      pattern: /results\.jsonl line 1: unsupported schemaVersion/,
    },
    {
      name: 'other run',
      text: jsonl([{ ...valid, runId: 'other-run' }]),
      pattern: /results\.jsonl line 1: runId does not match manifest/,
    },
    {
      name: 'invalid group',
      text: jsonl([{ ...valid, group: 'bad-group' } as unknown as AttemptResult]),
      pattern: /results\.jsonl line 1: invalid group/,
    },
    {
      name: 'invalid branch',
      text: jsonl([{ ...valid, branch: 'bad-branch' } as unknown as AttemptResult]),
      pattern: /results\.jsonl line 1: invalid branch/,
    },
    {
      name: 'duplicate attempt',
      text: jsonl([valid, valid]),
      pattern: /results\.jsonl line 2: duplicate attempt/,
    },
  ];

  for (const { name, text, pattern } of cases) {
    assert.throws(
      () => renderSummary(summaryManifest(), text),
      pattern,
      name,
    );
  }

  assert.throws(
    () => renderSummary(summaryManifest(), '{"SECRET":'),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /line 1/);
      assert.doesNotMatch(error.message, /SECRET/);
      return true;
    },
  );
});
