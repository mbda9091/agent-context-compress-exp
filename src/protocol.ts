import type { HistoryMessage, SampleMessage } from './sample.ts';

export type { HistoryMessage, SampleAnswer, SampleMessage } from './sample.ts';

export type GroupId =
  | 'codex-native'
  | 'dsh-default'
  | 'dsh-retain-20k'
  | 'pi-default';

export type Branch = 'empty' | 'before' | 'after';

export type QuestionSection = 'early' | 'middle' | 'late';

export type ImportedMessage = {
  sampleMessage: number;
  nativeId: string;
};

export type EvidenceRef = {
  path: string;
  selector: string | null;
};

export type Usage = {
  inputTotal: number;
  cacheRead: number | null;
  cacheWrite: number | null;
  output: number | null;
  evidence: EvidenceRef;
};

export type Route = {
  provider: string;
  model: string;
  api: string | null;
  endpoint: string | null;
  effort: string | null;
  contextWindow: number | null;
  maxInputTokens: number | null;
  outputReserve: number | null;
};

export type Compaction = {
  kind: 'codex-remote-v2' | 'dsh-basic' | 'pi-builtin';
  checkpointId: string;
  effort: string | null;
  retainedMessageIds: number[] | null;
  retainedTokensEstimated: number | null;
  retainTarget: number | null;
  usage:
    | { scope: 'request'; calls: Usage[] }
    | { scope: 'compaction'; total: Usage }
    | null;
  evidence: EvidenceRef[];
};

export type RequestCheck = {
  promptSha256: string | null;
  historySha256: string | null;
  checkpointId: string | null;
  evidence: EvidenceRef | null;
};

export type Probe = {
  requestId: string;
  responseId: string | null;
  actualRoute: Route;
  finalText: string | null;
  usage: Usage | null;
  evidence: EvidenceRef[];
  requestCheck?: RequestCheck | null;
};

export type AttemptStatus = 'ok' | 'failed' | 'missing';

export type AttemptStage =
  | 'prepare'
  | 'import'
  | 'compact'
  | 'probe'
  | 'score'
  | 'done';

export type AdapterErrorStatus = 'failed' | 'missing';

export type AdapterErrorOptions = {
  code: string;
  status?: AdapterErrorStatus;
  message?: string;
  probe?: Probe | null;
  compaction?: Compaction | null;
  evidence?: readonly EvidenceRef[];
};

export class AdapterError extends Error {
  status: AdapterErrorStatus;
  code: string;
  probe: Probe | null;
  compaction: Compaction | null;
  evidence: EvidenceRef[];

  constructor(options: AdapterErrorOptions) {
    super(options.message ?? options.code);
    this.name = 'AdapterError';
    this.status = options.status ?? 'failed';
    this.code = options.code;
    this.probe = options.probe ?? null;
    this.compaction = options.compaction ?? null;
    this.evidence = [...(options.evidence ?? [])];
  }
}

export type HistoryCheck = {
  expectedSha256: string;
  projectedSha256: string | null;
  requestHistorySha256: string | null;
  firstMismatch: {
    message: number;
    field: 'role' | 'text' | 'count';
  } | null;
  evidence: EvidenceRef[];
};

export type QuestionScore = {
  id: string;
  section: QuestionSection;
  actual: string | null;
  verdict: 'correct' | 'incorrect' | 'missing' | 'invalid';
};

export type AttemptResult = {
  schemaVersion: 1;
  runId: string;
  group: GroupId;
  branch: Branch;
  attempt: number;
  startedAt: string;
  endedAt: string;
  status: AttemptStatus;
  stage: AttemptStage;
  sessionId: string | null;
  promptSha256: string;
  history: HistoryCheck | null;
  compaction: Compaction | null;
  probe: Probe | null;
  score: QuestionScore[] | null;
  error: { code: string; message: string } | null;
  evidence: EvidenceRef[];
};

export type Session = {
  id: string;
  importHistory(
    messages: readonly SampleMessage[],
    signal: AbortSignal,
  ): Promise<ImportedMessage[]>;
  readHistory(
    signal: AbortSignal,
  ): Promise<{ messages: HistoryMessage[]; evidence: EvidenceRef }>;
  compact(signal: AbortSignal): Promise<Compaction>;
  probe(prompt: string, signal: AbortSignal): Promise<Probe>;
  close(): Promise<void>;
};

export type Adapter = {
  resolveRoute(
    signal: AbortSignal,
  ): Promise<{ version: string; route: Route }>;
  openSession(
    input: { cwd: string; evidenceDir: string; branch: Branch },
    signal: AbortSignal,
  ): Promise<Session>;
};
