import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

import { createLaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment';
import { runProfile } from '@deepseek-ai/dsh/profile-boot';
import {
  ReasoningEffortId,
  createAssistantMessage,
  createUserMessage,
} from '@deepseek-ai/dsh-llm';
import { setPiAiPayloadObserver } from '@deepseek-ai/dsh-llm-pi-ai';
import { Tiktoken } from 'js-tiktoken/lite';
import o200kBase from 'js-tiktoken/ranks/o200k_base';
import { Session, SessionId, type SessionEvent } from '@deepseek-ai/dsh-session';
import { AdapterError } from '../protocol.ts';
import { attributeActualPayload, payloadMessages, textOf, type CapturedPayload } from './dsh-attribution.ts';
import type {
  Branch,
  Compaction,
  EvidenceRef,
  HistoryMessage,
  ImportedMessage,
  Probe,
  RequestCheck,
  Route,
  SampleMessage,
  Usage,
} from '../protocol.ts';

const execFileAsync = promisify(execFile);
const tokenizer = new Tiktoken(o200kBase);

type WorkerInit = {
  mode: 'resolve' | 'session';
  executable: string;
  homeTemplate: string;
  profile: string;
  provider: string;
  model: string;
  effort: string;
  retainTokens: number | null;
  sessionId?: string;
  cwd?: string;
  evidenceDir?: string;
  runDir?: string;
};

type OpMessage = {
  id: number;
  op: string;
  params?: Record<string, unknown>;
};

type Active = {
  id: number;
  controller: AbortController;
};

let ctx: Awaited<ReturnType<typeof runProfile>>['ctx'] | null = null;
let shutdown: Awaited<ReturnType<typeof runProfile>>['shutdown'] | null = null;
let init: WorkerInit | null = null;
let home = '';
let agentHandle: { agent: unknown; dispose(): Promise<void> } | null = null;
let agent: any = null;
let importedIds = new Map<string, number>();
let importedMessages: SampleMessage[] = [];
let runDir = '';
let evidenceDir = '';
let checkpointId: string | null = null;
let maxTokens: number | null = null;
let routeContextWindow: number | null = null;
let resolvedProvider = '';
let resolvedModel = '';
let resolvedEffort: string | null = null;
let capturedPayloads: CapturedPayload[] = [];
let retainedExpectedHistory: Array<{ role: string; text: string }> = [];
let captureActive = false;
let active: Active | null = null;
const operations = new Map<number, AbortController>();
let capturedFrames: any[] = [];
let currentAttemptId: string | null = null;
let lastSeedStats: Record<string, number> | null = null;

function send(value: unknown): void {
  process.send?.(value);
}

function ok(id: number, result: unknown): void {
  send({ id, result });
}

function fail(id: number, error: unknown): void {
  if (error instanceof AdapterError) {
    send({
      id,
      error: {
        code: error.code,
        status: error.status,
        message: error.message,
        probe: error.probe,
        compaction: error.compaction,
        evidence: error.evidence,
      },
    });
    return;
  }
  send({
    id,
    error: {
      code: 'DSH_OPERATION_FAILED',
      status: 'failed',
      message: 'DSH operation failed',
    },
  });
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function hashHistory(messages: readonly { role: string; text: string }[]): string {
  const hash = createHash('sha256');
  for (const message of messages) {
    hash.update(JSON.stringify({ role: message.role, text: message.text }) + '\n', 'utf8');
  }
  return hash.digest('hex');
}

function eventMessage(event: any): any | null {
  if (event === undefined || event === null) return null;
  if (event.type === 'user/message') return event.data;
  if (event.type === 'assistant/message' || event.type === 'system/message') {
    return event.data.message;
  }
  return null;
}

function payloadTextHash(messages: readonly { role: string; text: string }[]): string {
  const hash = createHash('sha256');
  for (const message of messages) {
    hash.update(JSON.stringify(message) + '\n', 'utf8');
  }
  return hash.digest('hex');
}

function endpointOf(baseUrl: unknown): string | null {
  if (typeof baseUrl !== 'string' || baseUrl.length === 0) return null;
  try {
    const url = new URL(baseUrl);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return null;
  }
}

function evidencePath(path: string): EvidenceRef {
  return { path: relative(runDir, path), selector: null };
}

async function writeEvidence(name: string, value: unknown): Promise<EvidenceRef> {
  const path = join(evidenceDir, name);
  await writeFile(path, JSON.stringify(value, null, 2) + '\n', 'utf8');
  return evidencePath(path);
}

function profileSource(): string {
  if (init === null) throw new Error('worker not initialized');
  return join(init.homeTemplate, 'profiles', init.profile);
}

async function prepareHome(): Promise<void> {
  if (init === null) throw new Error('worker not initialized');
  await mkdir(join(home, 'profiles'), { recursive: true });
  const source = profileSource();
  await cp(source, join(home, 'profiles', init.profile), { recursive: true });
  const overlay = join(home, 'experiment-overlay.yml');
  const lines = [
    '- id: compaction-basic',
    '  config:',
    '    auto: false',
    ...(init.retainTokens === null
      ? []
      : [`    retainTokens: ${init.retainTokens}`]),
    '- id: session-title-llm',
    '  disabled: true',
    '',
  ];
  await writeFile(overlay, lines.join('\n'));
  init = { ...init, patchFiles: [overlay] } as WorkerInit;
}

function resolveEffort(info: any, requested: string): string | null {
  if (info.reasoning === undefined) return null;
  const supported = info.reasoning.efforts as Array<{ id: string }>;
  const match = supported.find((effort) => String(effort.id) === requested);
  if (match === undefined) {
    throw new AdapterError({ status: 'failed', code: 'EFFORT_MISMATCH' });
  }
  return String(match.id);
}

function routedProvider(): string {
  return resolvedProvider.length > 0
    ? resolvedProvider
    : (init?.provider ?? '');
}

function routedModel(): string {
  return resolvedModel.length > 0 ? resolvedModel : (init?.model ?? '');
}

function routedEffort(): string {
  return resolvedEffort ?? init?.effort ?? '';
}

async function boot(): Promise<void> {
  if (init === null) throw new Error('worker not initialized');
  process.env.DSH_HOME = home;
  const result = await runProfile({
    environment: createLaunchEnvironmentSnapshot([
      { source: 'process', values: process.env as Record<string, string> },
    ]),
    profile: init.profile,
    patchFiles: [join(home, 'experiment-overlay.yml')],
    args: [],
  });
  ctx = result.ctx;
  shutdown = result.shutdown;
  const info = await ctx.llm.resolveModelInfo(init.provider, init.model);
  resolvedProvider = info.provider;
  resolvedModel = info.id;
  resolvedEffort = resolveEffort(info, init.effort);
  routeContextWindow = info.context?.contextWindow ?? null;
  maxTokens = info.defaultMaxTokens ?? null;
  setPiAiPayloadObserver((entry: unknown) => {
    if (captureActive) {
      capturedPayloads.push({
        ...(entry as Omit<CapturedPayload, 'attemptId'>),
        attemptId: currentAttemptId,
      });
    }
  });
  (ctx as any).on('agent/assistant-stream', (payload: any) => {
    if (captureActive && payload?.agent === agent) {
      const frame = payload.frame;
      if (frame?.type === 'start') currentAttemptId = frame.attemptId;
      capturedFrames.push(frame);
    }
  });
}

function buildSeed(messages: readonly SampleMessage[]): {
  events: SessionEvent[];
  ids: Map<string, number>;
  stats: Record<string, number>;
} {
  if (init === null) throw new Error('worker not initialized');
  const session = Session.create(SessionId(`seed-${randomUUID()}`));
  const ids = new Map<string, number>();
  const stats: Record<string, number> = {
    messages: messages.length,
    turns: 0,
    steps: 0,
    requests: 0,
    users: 0,
    assistants: 0,
  };
  let turn = 0;
  let step = 0;
  let open = false;
  let headerWritten = false;
  let previousRole: 'user' | 'assistant' | null = null;
  const closeTurn = (): void => {
    if (!open) return;
    session.append('turn/end', { turn, reason: { kind: 'completed' } });
    open = false;
  };

  for (const message of messages) {
    if (message.role === 'user') {
      if (previousRole === 'assistant') closeTurn();
      if (!open) {
        turn += 1;
        step = 0;
        headerWritten = false;
        open = true;
        session.append('turn/start', { turn });
      }
      const user = createUserMessage({
        content: [{ type: 'text', text: message.text }],
        source: { kind: 'user' },
      });
      session.append('user/message', user, { surfaceOp: 'append' });
      ids.set(user.id, message.sampleMessage);
      stats.users = (stats.users ?? 0) + 1;
      previousRole = 'user';
      continue;
    }

    if (!open) {
      turn += 1;
      step = 0;
      headerWritten = false;
      open = true;
      session.append('turn/start', { turn });
    }
    step += 1;
    stats.steps = (stats.steps ?? 0) + 1;
    session.append('step/start', { turn, step });
    if (!headerWritten) {
      session.append('request/header', {
        header: {
          config: {
            provider: routedProvider(),
            model: routedModel(),
            ...(maxTokens === null ? {} : { maxTokens }),
            reasoningEffort: ReasoningEffortId(routedEffort()),
          },
        },
        reason: 'initial',
      });
      headerWritten = true;
      stats.requests = (stats.requests ?? 0) + 1;
    }
    const assistant = createAssistantMessage({
      content: [{ type: 'text', text: message.text }],
      source: { provider: routedProvider(), model: routedModel() },
    });
    session.append('assistant/message', {
      turn,
      step,
      stream: [],
      message: assistant,
    }, { surfaceOp: 'append' });
    ids.set(assistant.id, message.sampleMessage);
    stats.assistants = (stats.assistants ?? 0) + 1;
    previousRole = 'assistant';
    session.append('step/end', { turn, step });
  }
  closeTurn();
  stats.turns = turn;
  return { events: [...session.snapshotEvents()], ids, stats };
}

async function ensureAgent(messages?: readonly SampleMessage[]): Promise<void> {
  if (agent !== null || ctx === null || init === null) return;
  const seed = messages === undefined ? null : buildSeed(messages);
  if (init.sessionId === undefined || init.sessionId.length === 0) {
    throw new AdapterError({ status: 'failed', code: 'SESSION_ID_MISSING' });
  }
  const sessionId = SessionId(init.sessionId);
  const handle = await (ctx as any).agents.create({
    sessionId,
    ...(seed === null ? {} : { seed: seed.events }),
    meta: { cwd: init.cwd },
    agentOptions: {
      provider: routedProvider(),
      model: routedModel(),
      ...(maxTokens === null ? {} : { maxTokens }),
      reasoningEffort: ReasoningEffortId(routedEffort()),
    },
  });
  agentHandle = handle as any;
  agent = handle.agent;
  if (seed !== null) {
    importedIds = seed.ids;
    importedMessages = [...messages!];
    lastSeedStats = seed.stats;
  }
}

async function createAgentWithHistory(
  messages: readonly SampleMessage[],
): Promise<ImportedMessage[]> {
  await ensureAgent(messages);
  if (lastSeedStats !== null) {
    await writeEvidence('seed.json', lastSeedStats);
  }
  return messages.map((message) => {
    let nativeId: string | null = null;
    for (const [id, sample] of importedIds) {
      if (sample === message.sampleMessage) nativeId = id;
    }
    if (nativeId === null) {
      throw new AdapterError({ status: 'missing', code: 'READBACK_MISSING' });
    }
    return { sampleMessage: message.sampleMessage, nativeId };
  });
}

function sessionMessages(): HistoryMessage[] {
  if (agent === null) return [];
  const messages: HistoryMessage[] = [];
  for (const message of agent.session.deriveMessages() as any[]) {
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    if (!importedIds.has(message.id)) continue;
    messages.push({ role: message.role, text: textOf(message) });
  }
  return messages;
}

async function readHistory(): Promise<{
  messages: HistoryMessage[];
  evidence: EvidenceRef;
}> {
  const messages = sessionMessages();
  const path = join(evidenceDir, 'history.jsonl');
  await writeFile(
    path,
    messages.map((message) =>
      JSON.stringify({ role: message.role, text: message.text }) + '\n',
    ).join(''),
    'utf8',
  );
  return { messages, evidence: evidencePath(path) };
}

async function compact(signal: AbortSignal): Promise<Compaction> {
  if (agent === null || ctx === null || init === null) {
    throw new AdapterError({ status: 'missing', code: 'AGENT_NOT_READY' });
  }
  const compaction = (ctx as any).compaction;
  const startSeq = agent.session.seq;
  compaction.lastRetainTarget = null;
  let result: any;
  try {
    result = await compaction.compactNow(agent, signal);
  } catch (error) {
    if (typeof compaction.lastRetainTarget !== 'number' ||
        !Number.isInteger(compaction.lastRetainTarget) ||
        compaction.lastRetainTarget <= 0) {
      throw new AdapterError({
        status: 'missing',
        code: 'COMPACTION_EVIDENCE_MISSING',
      });
    }
    throw error;
  }
  if (result === null || typeof compaction.lastRetainTarget !== 'number' ||
      !Number.isInteger(compaction.lastRetainTarget) ||
      compaction.lastRetainTarget <= 0) {
    throw new AdapterError({
      status: 'missing',
      code: 'COMPACTION_EVIDENCE_MISSING',
    });
  }
  const retainTarget: number = compaction.lastRetainTarget;
  if (init.retainTokens !== null && retainTarget !== init.retainTokens) {
    throw new AdapterError({
      status: 'missing',
      code: 'COMPACTION_EVIDENCE_MISSING',
    });
  }
  await ctx.sessions.flush(agent.session);
  const events = agent.session.snapshotEvents(startSeq) as any[];
  const start = events.find(
    (event) => event.type === 'compaction/start' &&
      event.data.compactionId === result.compactionId,
  );
  const summary = events.find(
    (event) => event.type === 'compaction/summary' &&
      event.data.compactionId === result.compactionId,
  );
  const end = events.find(
    (event) => event.type === 'compaction/end' &&
      event.data.compactionId === result.compactionId,
  );
  if (start === undefined || summary === undefined || end === undefined) {
    throw new AdapterError({
      status: 'missing',
      code: 'COMPACTION_EVIDENCE_MISSING',
    });
  }

  const fullEvents = agent.session.snapshotEvents() as any[];
  const bySeq = new Map<number, any>();
  for (const event of fullEvents) bySeq.set(event.seq as number, event);
  const summarizedSources: Array<{
    sampleMessage: number;
    nativeId: string;
    role: string;
    text: string;
  }> = [];
  for (const seq of result.shadowedSeqs as number[]) {
    const message = eventMessage(bySeq.get(seq));
    if (message === null) continue;
    const sample = importedIds.get(message.id);
    if (sample === undefined) continue;
    const original = importedMessages.find((entry) => entry.sampleMessage === sample);
    if (original === undefined || original.role !== message.role ||
        original.text !== textOf(message)) {
      throw new AdapterError({
        status: 'missing',
        code: 'COMPACTION_EVIDENCE_MISSING',
      });
    }
    summarizedSources.push({
      sampleMessage: sample,
      nativeId: message.id,
      role: original.role,
      text: original.text,
    });
  }
  if (summarizedSources.length === 0) {
    throw new AdapterError({
      status: 'missing',
      code: 'COMPACTION_EVIDENCE_MISSING',
    });
  }

  const retained: number[] = [];
  const retainedSources: Array<{
    sampleMessage: number;
    nativeId: string;
    role: string;
    text: string;
  }> = [];
  for (const message of agent.session.deriveMessages() as any[]) {
    const sample = importedIds.get(message.id);
    if (sample === undefined) continue;
    const original = importedMessages.find((entry) => entry.sampleMessage === sample);
    if (original === undefined || original.role !== message.role ||
        original.text !== textOf(message)) {
      throw new AdapterError({
        status: 'missing',
        code: 'COMPACTION_EVIDENCE_MISSING',
      });
    }
    retained.push(sample);
    retainedSources.push({
      sampleMessage: sample,
      nativeId: message.id,
      role: original.role,
      text: original.text,
    });
  }
  if (retainedSources.length === 0) {
    throw new AdapterError({
      status: 'missing',
      code: 'COMPACTION_EVIDENCE_MISSING',
    });
  }

  const summaryText = textOf({ content: summary.data.summary });
  if (summaryText.length === 0) {
    throw new AdapterError({
      status: 'missing',
      code: 'COMPACTION_EVIDENCE_MISSING',
    });
  }
  retainedExpectedHistory = retainedSources.map((source) => ({
    role: source.role,
    text: source.text,
  }));
  const retainedTokensEstimated = retainedSources.reduce(
    (total, source) => total + tokenizer.encode(source.text).length,
    0,
  );
  const usage = usageFrom(summary.data.usage);
  const evidence = await writeEvidence('compaction.json', {
    compactionId: result.compactionId,
    retainTarget,
    summarizedSources,
    retainedSources,
    retainedTokensEstimated,
    summaryTextSha256: sha256(summaryText),
    usage,
  });
  checkpointId = result.compactionId;
  return {
    kind: 'dsh-basic',
    checkpointId: result.compactionId,
    effort: null,
    retainedMessageIds: retained,
    retainedTokensEstimated,
    retainTarget,
    usage: usage === null
      ? null
      : { scope: 'compaction', total: { ...usage, evidence } },
    evidence: [evidence],
  };
}

function usageFrom(value: any): Omit<Usage, 'evidence'> | null {
  if (value === null || typeof value !== 'object') return null;
  const input = Number(value.inputTokens);
  if (!Number.isFinite(input)) return null;
  const cacheRead = Number(value.cacheReadTokens ?? 0);
  const cacheWrite = Number(value.cacheWriteTokens ?? 0);
  return {
    inputTotal: input + (Number.isFinite(cacheRead) ? cacheRead : 0) +
      (Number.isFinite(cacheWrite) ? cacheWrite : 0),
    cacheRead: Number.isFinite(cacheRead) ? cacheRead : null,
    cacheWrite: Number.isFinite(cacheWrite) ? cacheWrite : null,
    output: Number.isFinite(Number(value.outputTokens))
      ? Number(value.outputTokens)
      : null,
  };
}

async function probe(prompt: string, signal: AbortSignal): Promise<Probe> {
  await ensureAgent();
  if (agent === null || ctx === null) {
    throw new AdapterError({ status: 'failed', code: 'AGENT_CREATE_FAILED' });
  }
  const startSeq = agent.session.seq;
  capturedPayloads = [];
  capturedFrames = [];
  currentAttemptId = null;
  captureActive = true;
  const followup = createUserMessage({
    content: [{ type: 'text', text: prompt }],
    source: { kind: 'user' },
  });
  const followupId = followup.id;
  const onAbort = (): void => {
    try {
      (agent as any).cancel({ kind: 'user' }, { keepInbox: false });
    } catch {
      // The agent may have reached idle between abort and cancellation.
    }
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    agent.followup(followup);
    await agent.whenIdle();
  } finally {
    signal.removeEventListener('abort', onAbort);
    captureActive = false;
  }
  signal.throwIfAborted();
  const events = agent.session.snapshotEvents(startSeq) as any[];
  const assistantEvents = events.filter((event) => event.type === 'assistant/message');
  const lastAssistant = assistantEvents.at(-1);
  const finalText = lastAssistant === undefined ? null : textOf(lastAssistant.data.message);

  const firstStart = capturedFrames.find((frame) => frame?.type === 'start');
  const attemptId = firstStart?.attemptId ?? null;
  const firstEnd = attemptId === null
    ? undefined
    : capturedFrames.find(
        (frame) => frame?.type === 'end' && frame?.attemptId === attemptId,
      );
  const firstAttemptFailed = firstEnd?.outcome?.kind === 'committed' &&
    firstEnd.outcome.eventType === 'assistant/attempt';
  const attemptIncomplete = firstEnd === undefined ||
    firstEnd.outcome?.kind === 'abandoned';
  const outcomeSeq = firstEnd?.outcome?.kind === 'committed'
    ? firstEnd.outcome.seq
    : null;
  const outcomeEventType = firstEnd?.outcome?.kind === 'committed'
    ? firstEnd.outcome.eventType
    : null;
  let firstFailure: { code: string; message: string } | null = null;
  if (firstAttemptFailed) {
    const failedEvent = events.find((event) => event.seq === outcomeSeq);
    for (const record of failedEvent?.data?.stream ?? []) {
      const reason = record?.chunk?.finish?.reason;
      if (reason?.kind === 'error' && reason?.failure !== undefined) {
        firstFailure = {
          code: String(reason.failure.code ?? 'LLM_ERROR'),
          message: String(reason.failure.message ?? ''),
        };
        break;
      }
    }
  }
  let usageRaw: any;
  if (firstEnd?.outcome?.kind === 'committed' &&
      firstEnd.outcome.eventType === 'assistant/message') {
    const settled = events.find((event) => event.seq === firstEnd.outcome.seq);
    usageRaw = settled?.data?.usage;
  }
  const usage = usageFrom(usageRaw);

  const payloadEntry = attemptId === null
    ? undefined
    : capturedPayloads.find(
        (entry) => entry.attemptId === attemptId && entry.purpose === undefined,
      );
  const expectedHistory = checkpointId === null
    ? importedMessages
    : retainedExpectedHistory;
  const attribution = payloadEntry === undefined
    ? { ok: false, reason: 'no payload for first attempt', history: [], prompt: null, checkpoint: null }
    : attributeActualPayload(payloadEntry, {
        followupId,
        checkpointId,
        expectedHistory,
      });
  const actualMessages = payloadEntry === undefined ? [] : payloadMessages(payloadEntry);
  const promptSha256 = attribution.ok && attribution.prompt !== null
    ? sha256(attribution.prompt.text)
    : null;
  const historySha256 = attribution.ok ? hashHistory(attribution.history) : null;
  const checkpoint = attribution.checkpoint;
  const payloadTextSha256 = payloadEntry === undefined
    ? null
    : payloadTextHash(actualMessages);
  const payloadModel = payloadEntry?.payload?.model ?? payloadEntry?.model ?? null;
  const payloadEffort = payloadEntry?.payload?.reasoning?.effort ?? null;
  const payloadMaxOutput = payloadEntry?.payload?.max_output_tokens ?? null;
  const requestProvider = payloadEntry?.provider ?? null;
  const requestApi = payloadEntry?.api ?? null;
  const requestEndpoint = endpointOf(payloadEntry?.baseUrl);
  const payloadEvidence = payloadEntry === undefined
    ? null
    : await writeEvidence('payload.json', payloadEntry.payload);
  const evidence = await writeEvidence('probe.json', {
    provider: requestProvider,
    model: typeof payloadModel === 'string' ? payloadModel : null,
    effort: typeof payloadEffort === 'string' ? payloadEffort : null,
    api: requestApi,
    endpoint: requestEndpoint,
    maxOutputTokens: typeof payloadMaxOutput === 'number' ? payloadMaxOutput : null,
    payloadInputCount: actualMessages.length,
    payloadTextSha256,
    promptSha256,
    historySha256,
    checkpoint,
    attributionOk: attribution.ok,
    attributionReason: attribution.reason,
    followupId,
    attemptId,
    outcomeSeq,
    outcomeEventType,
    firstFailure,
    usage,
    finalText: finalText === null ? null : sha256(finalText),
  });
  const requestCheck: RequestCheck | null =
    payloadEntry === undefined || !attribution.ok || promptSha256 === null
      ? null
      : {
          promptSha256,
          historySha256,
          checkpointId: checkpoint,
          evidence,
        };
  const actualRoute: Route = {
    provider: requestProvider ?? '',
    model: typeof payloadModel === 'string' ? payloadModel : '',
    api: requestApi,
    endpoint: requestEndpoint,
    effort: typeof payloadEffort === 'string' ? payloadEffort : null,
    contextWindow: routeContextWindow,
    maxInputTokens: null,
    outputReserve: typeof payloadMaxOutput === 'number' ? payloadMaxOutput : null,
  };
  const probe: Probe = {
    requestId: `${agent.session.id}:${startSeq}`,
    responseId: lastAssistant?.data?.message?.id ?? null,
    actualRoute,
    finalText,
    usage: usage === null ? null : { ...usage, evidence },
    evidence: payloadEvidence === null ? [evidence] : [payloadEvidence, evidence],
    requestCheck,
  };
  if (firstAttemptFailed) {
    throw new AdapterError({
      status: 'failed',
      code: 'FIRST_REQUEST_FAILED',
      probe,
    });
  }
  if (attemptIncomplete) {
    throw new AdapterError({
      status: 'failed',
      code: 'FIRST_ATTEMPT_INCOMPLETE',
      probe,
    });
  }
  if (payloadEntry !== undefined && !attribution.ok) {
    throw new AdapterError({
      status: 'failed',
      code: 'PAYLOAD_ATTRIBUTION_MISMATCH',
      probe,
    });
  }
  const hasToolCall = assistantEvents.some((event) =>
    Array.isArray(event.data.message?.content) &&
    event.data.message.content.some((block: any) => block?.type === 'tool-call'),
  );
  if (hasToolCall || events.some((event) =>
    event.type === 'tool/result' || event.type === 'tool/call')) {
    throw new AdapterError({
      status: 'failed',
      code: 'UNEXPECTED_TOOL_CALL',
      probe,
    });
  }
  if (events.some((event) => event.type === 'compaction/start')) {
    throw new AdapterError({
      status: 'failed',
      code: 'EXTRA_COMPACTION',
      probe,
    });
  }
  if (payloadEntry !== undefined && (
    requestProvider !== routedProvider() ||
    payloadModel !== routedModel() ||
    (resolvedEffort !== null &&
      typeof payloadEffort === 'string' && payloadEffort !== resolvedEffort)
  )) {
    throw new AdapterError({
      status: 'failed',
      code: 'ROUTE_CHANGED',
      probe,
    });
  }
  return probe;
}

async function resolveRoute(): Promise<{ version: string; route: Route }> {
  if (ctx === null || init === null) {
    throw new AdapterError({ status: 'failed', code: 'DSH_BOOT_FAILED' });
  }
  const version = await readVersion(init.executable);
  const info = await ctx.llm.resolveModelInfo(init.provider, init.model);
  const effort = resolveEffort(info, init.effort);
  return {
    version,
    route: {
      provider: info.provider,
      model: info.id,
      api: null,
      endpoint: null,
      effort,
      contextWindow: info.context?.contextWindow ?? null,
      maxInputTokens: null,
      outputReserve: info.defaultMaxTokens ?? null,
    },
  };
}

async function readVersion(executable: string): Promise<string> {
  const result = await execFileAsync(executable, ['--version'], {
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
  });
  const match = result.stdout.match(/(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/);
  return match?.[1] ?? result.stdout.trim();
}

async function cleanup(): Promise<void> {
  for (const controller of operations.values()) controller.abort();
  operations.clear();
  try {
    if (agent !== null && ctx !== null) await ctx.sessions.flush(agent.session);
  } catch {
    // Best effort; evidence already written remains valid.
  }
  try {
    await (agentHandle as any)?.dispose();
  } catch {
    // Best effort; shutdown follows.
  }
  try {
    await shutdown?.shutdown(0);
  } catch {
    // Best effort.
  }
  if (home !== '') {
    await rm(home, { recursive: true, force: true }).catch(() => {});
  }
}

async function handle(message: OpMessage, controller: AbortController): Promise<void> {
  if (message.op === 'resolveRoute') {
    try {
      ok(message.id, await resolveRoute());
      await cleanup();
      process.exit(0);
    } catch (error) {
      fail(message.id, error);
      await cleanup();
      process.exit(1);
    }
    return;
  }
  if (message.op === 'close') {
    await cleanup();
    ok(message.id, {});
    process.exit(0);
    return;
  }
  if (message.op === 'importHistory') {
    const messages = message.params?.messages as SampleMessage[];
    ok(message.id, await createAgentWithHistory(messages));
    return;
  }
  if (message.op === 'readHistory') {
    ok(message.id, await readHistory());
    return;
  }
  if (message.op === 'compact') {
    ok(message.id, await compact(controller.signal));
    return;
  }
  if (message.op === 'probe') {
    ok(message.id, await probe(
      String(message.params?.prompt ?? ''),
      controller.signal,
    ));
    return;
  }
  throw new AdapterError({ status: 'failed', code: 'UNKNOWN_OPERATION' });
}

process.on('message', (message: OpMessage | { op: 'cancel'; targetId: number }) => {
  if (message.op === 'cancel') {
    operations.get((message as { targetId: number }).targetId)?.abort();
    return;
  }
  if (!('id' in message)) return;
  const controller = new AbortController();
  active = { id: message.id, controller };
  operations.set(message.id, controller);
  void handle(message, controller)
    .catch((error) => fail(message.id, error))
    .finally(() => {
      operations.delete(message.id);
      if (active?.id === message.id) active = null;
    });
});

await (async () => {
  const config = await new Promise<WorkerInit>((resolveInit) => {
    const onInit = (message: any): void => {
      if (message?.op === 'init') {
        process.off('message', onInit);
        resolveInit(message.params as WorkerInit);
      }
    };
    process.on('message', onInit);
  });
  init = config;
  if (config.mode === 'resolve') {
    home = await mkdtemp(join(tmpdir(), 'dsh-resolve-'));
  } else {
    if (config.cwd === undefined || config.evidenceDir === undefined || config.runDir === undefined) {
      throw new Error('session worker requires cwd/evidenceDir/runDir');
    }
    home = join(config.cwd, '.dsh-home');
    runDir = config.runDir;
    evidenceDir = config.evidenceDir;
    await mkdir(evidenceDir, { recursive: true });
  }
  await prepareHome();
  await boot();
  send({ event: 'ready' });
})().catch((error) => {
  send({ event: 'fatal', code: error instanceof AdapterError ? error.code : 'DSH_BOOT_FAILED' });
  process.exit(1);
});
