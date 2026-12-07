import { Tiktoken } from 'js-tiktoken/lite';
import o200kBase from 'js-tiktoken/ranks/o200k_base';

import type {
  AttemptResult,
  Branch,
  Compaction,
  GroupId,
  QuestionScore,
  QuestionSection,
  Route,
  SampleAnswer,
  SampleMessage,
  Usage,
} from './protocol.ts';

const GROUPS: readonly GroupId[] = [
  'codex-native',
  'dsh-default',
  'dsh-retain-20k',
  'pi-default',
];
const BRANCHES: readonly Branch[] = ['empty', 'before', 'after'];
const SECTIONS: readonly QuestionSection[] = ['early', 'middle', 'late'];

export type SummaryRoute = Partial<Route>;

export type SummaryManifest = {
  runId: string;
  groups?: Partial<
    Record<
      GroupId,
      { route?: SummaryRoute | null; [key: string]: unknown } | null
    >
  >;
};

export type SelectedAttempt = {
  group: GroupId;
  branch: Branch;
  result: AttemptResult | null;
};

let tokenizer: Tiktoken | null = null;

function encodeOrdinary(text: string): number[] {
  tokenizer ??= new Tiktoken(o200kBase);
  // Empty allow/disallow lists encode special-token text as ordinary content.
  return tokenizer.encode(text, [], []);
}

/** Callers store score=null when no final answer arrived; empty or malformed text is a format error. */
export function scoreAnswer(
  finalText: string,
  answers: Readonly<Record<string, SampleAnswer>>,
  sections: Readonly<Record<string, QuestionSection>>,
): QuestionScore[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(finalText);
  } catch {
    parsed = undefined;
  }
  const root = isRecord(parsed) ? parsed : null;

  return Object.keys(answers)
    .sort()
    .map((id): QuestionScore => {
      const answer = answers[id];
      const section = sections[id];
      if (answer === undefined || section === undefined) {
        throw new Error(`scoreAnswer: missing answer or section for question ${id}`);
      }
      if (root === null) {
        return { id, section, actual: null, verdict: 'invalid' };
      }
      if (!Object.hasOwn(root, id) || root[id] === null) {
        return { id, section, actual: null, verdict: 'missing' };
      }
      const actual = root[id];
      if (typeof actual !== 'string') {
        return { id, section, actual: null, verdict: 'invalid' };
      }

      const normalized = normalizeAnswer(actual);
      const expected = [answer.answer, ...answer.accept].map(normalizeAnswer);
      return {
        id,
        section,
        actual,
        verdict: expected.includes(normalized) ? 'correct' : 'incorrect',
      };
    });
}

/** `fullHistory` is the complete original history, even when only a smoke selection is run. */
export function resolveQuestionSections(
  fullHistory: readonly SampleMessage[],
  answers: Readonly<Record<string, SampleAnswer>>,
): Record<string, QuestionSection> {
  const tokenCounts = fullHistory.map(({ text }) => encodeOrdinary(text).length);
  const messageStarts: number[] = [];
  let totalTokens = 0;
  for (const count of tokenCounts) {
    messageStarts.push(totalTokens);
    totalTokens += count;
  }

  const sections: Record<string, QuestionSection> = {};
  for (const id of Object.keys(answers).sort()) {
    const answer = answers[id];
    if (answer === undefined) {
      throw new Error(`resolveQuestionSections: missing answer for question ${id}`);
    }
    const { message, excerpt } = answer.evidence;
    const historyMessage = fullHistory[message - 1];
    if (historyMessage === undefined) {
      throw new Error(
        `resolveQuestionSections: question ${id} evidence message ${message} is outside full history`,
      );
    }
    const excerptStart = historyMessage.text.indexOf(excerpt);
    if (excerptStart < 0) {
      throw new Error(
        `resolveQuestionSections: question ${id} evidence excerpt is not in message ${message}`,
      );
    }
    const prefixTokens = encodeOrdinary(
      historyMessage.text.slice(0, excerptStart),
    ).length;
    const position = (messageStarts[message - 1] ?? 0) + prefixTokens;
    sections[id] = sectionAt(position, totalTokens);
  }
  return sections;
}

export function renderSummary(
  manifest: SummaryManifest,
  resultsJsonl: string,
): string {
  assertManifest(manifest);
  const results = parseResultsJsonl(resultsJsonl, manifest.runId);
  const selected = selectAttempts(results);
  const selectedByKey = new Map(
    selected.map((entry) => [`${entry.group}/${entry.branch}`, entry.result]),
  );
  const resultFor = (group: GroupId, branch: Branch): AttemptResult | null =>
    selectedByKey.get(`${group}/${branch}`) ?? null;

  const statusCounts = { ok: 0, failed: 0, missing: 0 };
  for (const entry of selected) {
    statusCounts[entry.result?.status ?? 'missing'] += 1;
  }

  const routes = new Map<GroupId, SummaryRoute | null>();
  for (const group of GROUPS) {
    routes.set(group, routeFor(manifest, group));
  }

  const windows = GROUPS.map((group) =>
    numberOrNull(routes.get(group)?.contextWindow),
  );
  const reserves = GROUPS.map((group) =>
    numberOrNull(routes.get(group)?.outputReserve),
  );
  const commonWindow = minKnown(windows);
  const referenceReserve = maxKnown(reserves);

  const routeLines = GROUPS.map((group) => {
    const route = routes.get(group) ?? null;
    return tableRow([
      group,
      textOrUnknown(route?.provider),
      textOrUnknown(route?.model),
      textOrUnknown(route?.effort),
      numberOrUnknown(route?.contextWindow),
      numberOrUnknown(route?.outputReserve),
    ]);
  });

  const branchLines = selected.map(({ group, branch, result }) => {
    const input = numberOrNull(result?.probe?.usage?.inputTotal);
    const compaction = result?.compaction ?? null;
    return tableRow([
      group,
      branch,
      attemptLabel(result),
      result?.status ?? 'missing',
      errorCode(result),
      numberOrUnknown(input),
      sectionSummary(result?.score),
      retainedCount(compaction),
      retainedTokens(compaction),
      compactionUsage(compaction),
      usageEvidence(result),
    ]);
  });

  const pairLines = GROUPS.map((group) => {
    const before = resultFor(group, 'before');
    const after = resultFor(group, 'after');
    const beforeInput = numberOrNull(before?.probe?.usage?.inputTotal);
    const afterInput = numberOrNull(after?.probe?.usage?.inputTotal);
    const pairValid =
      before?.status === 'ok' &&
      after?.status === 'ok' &&
      beforeInput !== null &&
      afterInput !== null;
    const savings =
      pairValid && beforeInput !== null && afterInput !== null
        ? beforeInput - afterInput
        : null;
    const headroom =
      afterInput !== null &&
      commonWindow !== null &&
      referenceReserve !== null
        ? commonWindow - referenceReserve - afterInput
        : null;
    const degraded = degradedQuestionIds(before, after, pairValid);
    return tableRow([
      group,
      `${attemptLabel(before)} / ${attemptLabel(after)}`,
      pairValid ? '有效' : '无效',
      numberOrUnknown(savings),
      numberOrUnknown(headroom),
      degraded === null
        ? '未知'
        : degraded.length === 0
          ? '无'
          : degraded.join(', '),
    ]);
  });

  return [
    `# 运行汇总：${manifest.runId}`,
    '',
    '- 选择规则：每个分组/分支优先取编号最高的 ok 尝试；没有 ok 时取编号最高的终态。',
    '- 状态计数按最终选择的 12 个分组/分支计算。',
    `- 分支状态：ok ${statusCounts.ok}，failed ${statusCounts.failed}，missing ${statusCounts.missing}。`,
    `- 全组有效窗口最小值（commonWindow）：${numberOrUnknown(commonWindow)}。`,
    `- 全组有效输出预留最大值（referenceOutputReserve）：${numberOrUnknown(referenceReserve)}。`,
    '- 指标：savedInput = before.inputTotal - after.inputTotal；headroom = commonWindow - referenceOutputReserve - after.inputTotal。',
    '- 配对节省与退化要求 before/after 均为 ok 且两边 inputTotal 已知（0 也有效）；headroom 只需 after 的 inputTotal、全局窗口和输出预留已知。',
    '- 数据来源：普通输入取 probe.usage.inputTotal，压缩用量取 compaction.usage，路由/窗口/输出预留取 manifest.json；数值 0 保留，null 显示为未知。',
    '',
    '## 分组路由',
    '',
    '| 分组 | provider | 模型 | 档位 | 上下文窗口 | 输出预留 |',
    '|---|---|---|---|---:|---:|',
    ...routeLines,
    '',
    '## 分支结果',
    '',
    '| 分组 | 分支 | attempt | 状态 | error.code | 输入（inputTotal） | 分段正确/题数（early/middle/late） | 压缩保留（条） | 压缩估算 tokens | 压缩用量（inputTotal，口径） | usage.evidence |',
    '|---|---|---|---|---|---:|---|---:|---:|---:|---|',
    ...branchLines,
    '',
    '## 配对指标',
    '',
    '| 分组 | before / after attempt | 配对 | 节省（savedInput） | 余量（headroom） | 退化题号 |',
    '|---|---|---|---:|---:|---|',
    ...pairLines,
    '',
  ].join('\n');
}

/** Scan results once and choose one attempt for every fixed group/branch. */
export function selectAttempts(
  results: readonly AttemptResult[],
): SelectedAttempt[] {
  const latest = new Map<string, AttemptResult>();
  const success = new Map<string, AttemptResult>();
  for (const result of results) {
    const key = `${result.group}/${result.branch}`;
    const latestForBranch = latest.get(key);
    if (latestForBranch === undefined || result.attempt > latestForBranch.attempt) {
      latest.set(key, result);
    }
    if (result.status === 'ok') {
      const successForBranch = success.get(key);
      if (successForBranch === undefined || result.attempt > successForBranch.attempt) {
        success.set(key, result);
      }
    }
  }

  return GROUPS.flatMap((group) =>
    BRANCHES.map((branch) => {
      const key = `${group}/${branch}`;
      return {
        group,
        branch,
        result: success.get(key) ?? latest.get(key) ?? null,
      };
    }),
  );
}

/** Parse and validate the protocol rows needed for selection and summary. */
export function parseResultsJsonl(
  resultsJsonl: string,
  runId: string,
): AttemptResult[] {
  if (resultsJsonl === '') {
    return [];
  }
  const lines = resultsJsonl.split('\n');
  if (lines[lines.length - 1] === '') {
    lines.pop();
  }

  const results: AttemptResult[] = [];
  const seen = new Set<string>();
  for (const [index, line] of lines.entries()) {
    const lineNumber = index + 1;
    if (line === '') {
      throw new Error(`results.jsonl line ${lineNumber}: expected a JSON object`);
    }
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new Error(`results.jsonl line ${lineNumber}: invalid JSON`);
    }
    if (!isRecord(value)) {
      throw new Error(`results.jsonl line ${lineNumber}: expected a JSON object`);
    }
    if (value.schemaVersion !== 1) {
      throw new Error(
        `results.jsonl line ${lineNumber}: unsupported schemaVersion`,
      );
    }
    if (value.runId !== runId) {
      throw new Error(
        `results.jsonl line ${lineNumber}: runId does not match manifest`,
      );
    }
    if (!isGroupId(value.group)) {
      throw new Error(`results.jsonl line ${lineNumber}: invalid group`);
    }
    if (!isBranch(value.branch)) {
      throw new Error(`results.jsonl line ${lineNumber}: invalid branch`);
    }
    if (!isPositiveInteger(value.attempt)) {
      throw new Error(
        `results.jsonl line ${lineNumber}: attempt must be a positive integer`,
      );
    }
    if (
      value.status !== 'ok' &&
      value.status !== 'failed' &&
      value.status !== 'missing'
    ) {
      throw new Error(`results.jsonl line ${lineNumber}: invalid status`);
    }
    const key = `${value.group}/${value.branch}/${value.attempt}`;
    if (seen.has(key)) {
      throw new Error(
        `results.jsonl line ${lineNumber}: duplicate attempt ${key}`,
      );
    }
    seen.add(key);
    results.push(value as unknown as AttemptResult);
  }
  return results;
}

function assertManifest(manifest: SummaryManifest): void {
  if (typeof manifest?.runId !== 'string' || manifest.runId.length === 0) {
    throw new Error('manifest.json: runId must be a non-empty string');
  }
}

function routeFor(
  manifest: SummaryManifest,
  group: GroupId,
): SummaryRoute | null {
  const route = manifest.groups?.[group]?.route;
  return isRecord(route) ? route : null;
}

function sectionSummary(score: readonly QuestionScore[] | null | undefined): string {
  if (!Array.isArray(score)) {
    return '未知';
  }
  return SECTIONS.map((section) => {
    const entries = score.filter((entry) => entry.section === section);
    const correct = entries.filter(
      (entry) => entry.verdict === 'correct',
    ).length;
    return `${section} ${correct}/${entries.length}`;
  }).join('；');
}

function degradedQuestionIds(
  before: AttemptResult | null,
  after: AttemptResult | null,
  pairValid: boolean,
): string[] | null {
  if (!pairValid) {
    return null;
  }
  if (!Array.isArray(before?.score) || !Array.isArray(after?.score)) {
    return null;
  }
  const afterVerdict = new Map(
    after.score.map((entry) => [entry.id, entry.verdict]),
  );
  return before.score
    .filter(
      (entry) =>
        entry.verdict === 'correct' &&
        afterVerdict.has(entry.id) &&
        afterVerdict.get(entry.id) !== 'correct',
    )
    .map((entry) => entry.id)
    .sort();
}

function retainedCount(compaction: Compaction | null): string {
  if (compaction === null) {
    return '-';
  }
  return Array.isArray(compaction.retainedMessageIds)
    ? String(compaction.retainedMessageIds.length)
    : '未知';
}

function retainedTokens(compaction: Compaction | null): string {
  if (compaction === null) {
    return '-';
  }
  return numberOrUnknown(compaction.retainedTokensEstimated);
}

function compactionUsage(compaction: Compaction | null): string {
  if (compaction === null) {
    return '-';
  }
  const usage = compaction.usage;
  if (usage === null) {
    return '未知';
  }
  if (usage.scope === 'request') {
    if (!Array.isArray(usage.calls) || usage.calls.length === 0) {
      return '未知';
    }
    let total = 0;
    for (const call of usage.calls) {
      const input = numberOrNull(call?.inputTotal);
      if (input === null) {
        return '未知';
      }
      total += input;
    }
    return `${total}（request）`;
  }
  if (usage.scope === 'compaction') {
    const total = numberOrNull(usage.total?.inputTotal);
    return total === null ? '未知' : `${total}（compaction）`;
  }
  return '未知';
}

function errorCode(result: AttemptResult | null): string {
  if (result === null) {
    return '-';
  }
  const code = result.error?.code;
  return typeof code === 'string' && code.length > 0 ? code : '-';
}

function usageEvidence(result: AttemptResult | null): string {
  if (result === null) {
    return '-';
  }
  const evidence = result.probe?.usage?.evidence;
  if (!evidence || typeof evidence.path !== 'string') {
    return '未知';
  }
  return typeof evidence.selector === 'string'
    ? `${evidence.path} (${evidence.selector})`
    : evidence.path;
}

function attemptLabel(result: AttemptResult | null): string {
  return result === null ? '-' : `#${result.attempt}`;
}

function tableRow(cells: readonly string[]): string {
  return `| ${cells.map(markdownCell).join(' | ')} |`;
}

function markdownCell(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('\\', '\\\\')
    .replaceAll('|', '\\|')
    .replace(/\r\n?|[\n\u2028\u2029]/g, '<br>');
}

function normalizeAnswer(value: string): string {
  return value.normalize('NFC').trim();
}

function sectionAt(position: number, total: number): QuestionSection {
  if (total <= 0) {
    return 'early';
  }
  if (position < total / 3) {
    return 'early';
  }
  if (position < (2 * total) / 3) {
    return 'middle';
  }
  return 'late';
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function numberOrUnknown(value: unknown): string {
  const number = numberOrNull(value);
  return number === null ? '未知' : String(number);
}

function textOrUnknown(value: unknown): string {
  return typeof value === 'string' && value.length > 0 ? value : '未知';
}

function minKnown(values: readonly (number | null)[]): number | null {
  let result: number | null = null;
  for (const value of values) {
    if (value === null) {
      return null;
    }
    result = result === null ? value : Math.min(result, value);
  }
  return result;
}

function maxKnown(values: readonly (number | null)[]): number | null {
  let result: number | null = null;
  for (const value of values) {
    if (value === null) {
      return null;
    }
    result = result === null ? value : Math.max(result, value);
  }
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isGroupId(value: unknown): value is GroupId {
  return typeof value === 'string' && (GROUPS as readonly string[]).includes(value);
}

function isBranch(value: unknown): value is Branch {
  return typeof value === 'string' && (BRANCHES as readonly string[]).includes(value);
}
