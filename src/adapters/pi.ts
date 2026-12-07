import { createHash } from 'node:crypto';
import { access, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

import { Tiktoken } from 'js-tiktoken/lite';
import o200kBase from 'js-tiktoken/ranks/o200k_base';

import { AdapterError } from '../protocol.ts';
import type {
  Adapter,
  Branch,
  Compaction,
  EvidenceRef,
  HistoryMessage,
  ImportedMessage,
  Probe,
  RequestCheck,
  Route,
  SampleMessage,
  Session,
  Usage,
} from '../protocol.ts';

const PI_PACKAGE = '@earendil-works/pi-coding-agent';
const piSdk: any = await import(PI_PACKAGE);
const {
  DEFAULT_COMPACTION_SETTINGS,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  VERSION,
  buildSessionContext,
  convertToLlm,
  createAgentSession,
} = piSdk;

const tokenizer = new Tiktoken(o200kBase);
const PI_PROVIDER = 'openai-codex';

export type PiAdapterOptions = {
  agentDirTemplate: string;
  provider: string;
  model: { id: string; effort: string };
  /** Local test routing only; formal sessions use the template's provider route. */
  baseUrl?: string | null;
};

type Captured = {
  active: boolean;
  payloads: unknown[];
  streams: Array<{ provider: string; api: string; model: string; data: unknown }>;
};

type PiPrepared = {
  root: string;
  agentDir: string;
  runtime: any;
  model: any;
};

function hashHistory(messages: readonly { role: string; text: string }[]): string {
  const hash = createHash('sha256');
  for (const message of messages) {
    hash.update(JSON.stringify({ role: message.role, text: message.text }) + '\n');
  }
  return hash.digest('hex');
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function textOf(message: any): string {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content)) return '';
  return message.content
    .filter((block: any) =>
      (block?.type === 'text' || block?.type === 'input_text' || block?.type === 'output_text') &&
      typeof block.text === 'string')
    .map((block: any) => block.text)
    .join('');
}

function historyMessages(messages: readonly any[]): HistoryMessage[] {
  return messages
    .filter((message) => message?.role === 'user' || message?.role === 'assistant')
    .map((message) => ({ role: message.role, text: textOf(message) }));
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

function supportsEffort(model: any, effort: string): boolean {
  if (!['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) {
    return false;
  }
  if (effort === 'off') return true;
  if (model.reasoning !== true) return false;
  const mapped = model.thinkingLevelMap?.[effort];
  if (mapped === null) return false;
  if ((effort === 'xhigh' || effort === 'max') && mapped === undefined) return false;
  return true;
}

function usageFrom(value: any): Omit<Usage, 'evidence'> | null {
  if (value === null || typeof value !== 'object') return null;
  const input = Number(value.input ?? value.inputTokens ?? 0);
  const cacheRead = Number(value.cacheRead ?? value.cacheReadTokens ?? 0);
  const cacheWrite = Number(value.cacheWrite ?? value.cacheWriteTokens ?? 0);
  const output = Number(value.output ?? value.outputTokens ?? 0);
  if (!Number.isFinite(input) || !Number.isFinite(output)) return null;
  return {
    inputTotal: input + (Number.isFinite(cacheRead) ? cacheRead : 0) +
      (Number.isFinite(cacheWrite) ? cacheWrite : 0),
    cacheRead: Number.isFinite(cacheRead) ? cacheRead : null,
    cacheWrite: Number.isFinite(cacheWrite) ? cacheWrite : null,
    output: Number.isFinite(output) ? output : null,
  };
}

function usageFromProvider(value: any): Omit<Usage, 'evidence'> | null {
  if (value === null || typeof value !== 'object') return null;
  const inputTotal = Number(value.input_tokens);
  const output = Number(value.output_tokens);
  if (!Number.isFinite(inputTotal) || !Number.isFinite(output)) return null;
  const cached = Number(value.input_tokens_details?.cached_tokens ?? 0);
  return {
    inputTotal,
    cacheRead: Number.isFinite(cached) ? cached : null,
    cacheWrite: 0,
    output,
  };
}

function zeroUsage(): any {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function textBlocks(text: string): any[] {
  return [{ type: 'text', text }];
}

async function copyIfPresent(source: string, target: string): Promise<void> {
  try {
    await access(source);
  } catch {
    return;
  }
  await copyFile(source, target);
}

async function prepareAgentDir(template: string, target: string): Promise<void> {
  await mkdir(target, { recursive: true });
  try {
    await access(join(template, 'auth.json'));
  } catch {
    throw new AdapterError({ status: 'missing', code: 'AUTH_TEMPLATE_MISSING' });
  }
  await copyFile(join(template, 'auth.json'), join(target, 'auth.json'));
  await copyIfPresent(
    join(template, 'models-store.json'),
    join(target, 'models-store.json'),
  );
}

async function createRuntime(
  agentDir: string,
  provider: string,
  baseUrl: string | null,
): Promise<any> {
  const runtime = await ModelRuntime.create({
    authPath: join(agentDir, 'auth.json'),
    modelsStorePath: join(agentDir, 'models-store.json'),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  if (baseUrl !== null) runtime.registerProvider(provider, { baseUrl });
  return runtime;
}

async function prepareModel(
  options: PiAdapterOptions,
  root: string,
): Promise<PiPrepared> {
  const agentDir = join(root, 'agent');
  await prepareAgentDir(options.agentDirTemplate, agentDir);
  const runtime = await createRuntime(agentDir, options.provider, options.baseUrl ?? null);
  const model = runtime.getModel(options.provider, options.model.id);
  if (model === undefined) {
    throw new AdapterError({ status: 'missing', code: 'MODEL_MISSING' });
  }
  if (!supportsEffort(model, options.model.effort)) {
    throw new AdapterError({ status: 'failed', code: 'EFFORT_MISMATCH' });
  }
  const auth = await runtime.getAuth(model);
  if (auth === undefined) {
    throw new AdapterError({ status: 'missing', code: 'AUTH_MISSING' });
  }
  return { root, agentDir, runtime, model };
}

class PiSession implements Session {
  readonly id: string;
  private readonly options: PiAdapterOptions;
  private readonly cwd: string;
  private readonly evidenceDir: string;
  private readonly runDir: string;
  private readonly root: string;
  private readonly prepared: PiPrepared;
  private readonly manager: any;
  private readonly capture: Captured;
  private agentSession: any = null;
  private readonly entryToSample = new Map<string, number>();
  private readonly sampleToEntry = new Map<number, string>();
  private importedMessages: SampleMessage[] = [];
  private expectedContext: HistoryMessage[] = [];
  private checkpointId: string | null = null;
  private compacted = false;
  private closed = false;

  private constructor(
    options: PiAdapterOptions,
    cwd: string,
    evidenceDir: string,
    root: string,
    prepared: PiPrepared,
    manager: any,
    capture: Captured,
  ) {
    this.options = options;
    this.cwd = cwd;
    this.evidenceDir = evidenceDir;
    this.runDir = resolve(evidenceDir, '../../../..');
    this.root = root;
    this.prepared = prepared;
    this.manager = manager;
    this.capture = capture;
    this.id = manager.getSessionId();
  }

  static async create(
    options: PiAdapterOptions,
    cwd: string,
    evidenceDir: string,
  ): Promise<PiSession> {
    const root = await mkdtemp(join(tmpdir(), 'pi-session-'));
    try {
      const prepared = await prepareModel(options, root);
      const sessionDir = join(evidenceDir, 'sessions');
      await mkdir(sessionDir, { recursive: true });
      const manager = SessionManager.create(cwd, sessionDir);
      const capture: Captured = { active: false, payloads: [], streams: [] };
      return new PiSession(
        options,
        cwd,
        evidenceDir,
        root,
        prepared,
        manager,
        capture,
      );
    } catch (error) {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
      throw error;
    }
  }

  private async ensureSession(): Promise<any> {
    if (this.agentSession !== null) return this.agentSession;
    const settings = SettingsManager.create(this.cwd, this.prepared.agentDir);
    const loader = new DefaultResourceLoader({
      cwd: this.cwd,
      agentDir: this.prepared.agentDir,
      settingsManager: settings,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noContextFiles: true,
      extensionFactories: [
        (pi: any) => {
          pi.on('before_provider_request', (event: any) => {
            if (this.capture.active) this.capture.payloads.push(event.payload);
            return undefined;
          });
          pi.on('provider_stream_event', (event: any) => {
            if (this.capture.active) this.capture.streams.push(event);
          });
        },
      ],
    });
    await loader.reload();
    const { session } = await createAgentSession({
      cwd: this.cwd,
      agentDir: this.prepared.agentDir,
      model: this.prepared.model,
      thinkingLevel: this.options.model.effort as any,
      sessionManager: this.manager,
      settingsManager: settings,
      modelRuntime: this.prepared.runtime,
      resourceLoader: loader,
      noTools: 'all',
    });
    if (session.thinkingLevel !== this.options.model.effort) {
      session.dispose();
      throw new AdapterError({ status: 'failed', code: 'EFFORT_MISMATCH' });
    }
    session.setAutoCompactionEnabled(false);
    session.setCacheWarmingMode('off');
    if (session.getActiveToolNames().length > 0) {
      session.dispose();
      throw new AdapterError({ status: 'failed', code: 'UNEXPECTED_TOOLS' });
    }
    this.agentSession = session;
    return session;
  }

  async importHistory(
    messages: readonly SampleMessage[],
    signal: AbortSignal,
  ): Promise<ImportedMessage[]> {
    signal.throwIfAborted();
    if (this.importedMessages.length > 0 || this.agentSession !== null) {
      throw new AdapterError({ status: 'failed', code: 'IMPORT_ALREADY_DONE' });
    }
    let timestamp = 1;
    for (const message of messages) {
      signal.throwIfAborted();
      const entryId = message.role === 'user'
        ? this.manager.appendMessage({
            role: 'user',
            content: textBlocks(message.text),
            timestamp,
          } as any)
        : this.manager.appendMessage({
            role: 'assistant',
            content: textBlocks(message.text),
            api: this.prepared.model.api,
            provider: this.prepared.model.provider,
            model: this.prepared.model.id,
            usage: zeroUsage(),
            stopReason: 'stop',
            timestamp,
          } as any);
      this.entryToSample.set(entryId, message.sampleMessage);
      this.sampleToEntry.set(message.sampleMessage, entryId);
      timestamp += 1;
    }
    this.importedMessages = [...messages];
    this.expectedContext = messages.map((message) => ({
      role: message.role,
      text: message.text,
    }));
    return messages.map((message) => ({
      sampleMessage: message.sampleMessage,
      nativeId: this.sampleToEntry.get(message.sampleMessage)!,
    }));
  }

  async readHistory(
    signal: AbortSignal,
  ): Promise<{ messages: HistoryMessage[]; evidence: EvidenceRef }> {
    signal.throwIfAborted();
    const messages = historyMessages(
      convertToLlm(buildSessionContext(this.manager.getEntries()).messages),
    );
    const path = join(this.evidenceDir, 'history.jsonl');
    await writeFile(
      path,
      messages.map((message) => JSON.stringify(message) + '\n').join(''),
      'utf8',
    );
    return { messages, evidence: this.evidence('history.jsonl') };
  }

  async compact(signal: AbortSignal): Promise<Compaction> {
    signal.throwIfAborted();
    if (this.compacted) {
      throw new AdapterError({ status: 'failed', code: 'COMPACTION_ALREADY_DONE' });
    }
    const session = await this.ensureSession();
    const before = this.manager.getBranch();
    const beforeIds = new Set(before.map((entry: any) => entry.id));
    const onAbort = (): void => session.abortCompaction();
    signal.addEventListener('abort', onAbort, { once: true });
    let result: any;
    try {
      result = await session.compact();
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
    signal.throwIfAborted();
    const after = this.manager.getBranch();
    const newCompactions = after.filter(
      (entry: any) => !beforeIds.has(entry.id) && entry.type === 'compaction',
    ) as any[];
    if (newCompactions.length !== 1) {
      throw new AdapterError({
        status: 'failed',
        code: 'COMPACTION_EVIDENCE_MISSING',
      });
    }
    const checkpoint = newCompactions[0]!;
    if (result.firstKeptEntryId !== checkpoint.firstKeptEntryId) {
      throw new AdapterError({
        status: 'failed',
        code: 'COMPACTION_EVIDENCE_MISSING',
      });
    }
    const firstIndex = before.findIndex(
      (entry: any) => entry.id === checkpoint.firstKeptEntryId,
    );
    if (firstIndex < 0) {
      throw new AdapterError({
        status: 'failed',
        code: 'COMPACTION_EVIDENCE_MISSING',
      });
    }
    const retainedEntries = before
      .slice(firstIndex)
      .filter((entry: any) => entry.type === 'message');
    const retained: number[] = [];
    const retainedMessages: any[] = [];
    let retainedTokensEstimated = 0;
    for (const entry of retainedEntries) {
      const sample = this.entryToSample.get(entry.id);
      if (sample === undefined) {
        throw new AdapterError({
          status: 'failed',
          code: 'COMPACTION_EVIDENCE_MISSING',
        });
      }
      const original = this.importedMessages.find(
        (message) => message.sampleMessage === sample,
      );
      if (original === undefined ||
          textOf(entry.message) !== original.text ||
          entry.message.role !== original.role) {
        throw new AdapterError({
          status: 'failed',
          code: 'COMPACTION_EVIDENCE_MISSING',
        });
      }
      retained.push(sample);
      retainedMessages.push(entry.message);
      retainedTokensEstimated += tokenizer.encode(original.text).length;
    }
    if (retained.length === 0 || retained.length >= this.importedMessages.length) {
      throw new AdapterError({
        status: 'failed',
        code: 'COMPACTION_EVIDENCE_MISSING',
      });
    }
    const summaryInput = historyMessages(convertToLlm([{
      role: 'compactionSummary',
      summary: checkpoint.summary,
      tokensBefore: checkpoint.tokensBefore,
      timestamp: new Date(checkpoint.timestamp).getTime(),
    } as any]));
    if (summaryInput.length !== 1 || summaryInput[0]?.role !== 'user') {
      throw new AdapterError({
        status: 'failed',
        code: 'COMPACTION_EVIDENCE_MISSING',
      });
    }
    const retainedHistory = historyMessages(convertToLlm(retainedMessages));
    this.expectedContext = [...summaryInput, ...retainedHistory];
    this.checkpointId = checkpoint.id;
    this.compacted = true;
    const usage = usageFrom(checkpoint.usage ?? result.usage);
    await writeFile(
      join(this.evidenceDir, 'compaction.json'),
      JSON.stringify({
        checkpointId: checkpoint.id,
        firstKeptEntryId: checkpoint.firstKeptEntryId,
        summarySha256: sha256(checkpoint.summary),
        retainedMessageIds: retained,
        retainedTokensEstimated,
        retainTarget: DEFAULT_COMPACTION_SETTINGS.keepRecentTokens,
        newCompactions: newCompactions.length,
        usage,
      }, null, 2) + '\n',
      'utf8',
    );
    const evidence = this.evidence('compaction.json');
    return {
      kind: 'pi-builtin',
      checkpointId: checkpoint.id,
      effort: null,
      retainedMessageIds: retained,
      retainedTokensEstimated,
      retainTarget: DEFAULT_COMPACTION_SETTINGS.keepRecentTokens,
      usage: usage === null
        ? null
        : { scope: 'compaction', total: { ...usage, evidence } },
      evidence: [evidence],
    };
  }

  async probe(prompt: string, signal: AbortSignal): Promise<Probe> {
    signal.throwIfAborted();
    const session = await this.ensureSession();
    const before = this.manager.getBranch();
    const beforeIds = new Set(before.map((entry: any) => entry.id));
    this.capture.active = true;
    this.capture.payloads = [];
    this.capture.streams = [];
    const onAbort = (): void => {
      void session.abort();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      await session.prompt(prompt, { expandPromptTemplates: false });
    } finally {
      signal.removeEventListener('abort', onAbort);
      this.capture.active = false;
    }
    signal.throwIfAborted();
    const after = this.manager.getBranch();
    const newEntries = after.filter((entry: any) => !beforeIds.has(entry.id));
    if (newEntries.some((entry: any) => entry.type === 'compaction')) {
      throw new AdapterError({ status: 'failed', code: 'EXTRA_COMPACTION' });
    }
    const assistants = newEntries
      .filter((entry: any) => entry.type === 'message')
      .map((entry: any) => entry.message)
      .filter((message: any) => message?.role === 'assistant');
    const firstAssistant = assistants[0];
    const lastAssistant = assistants.at(-1);
    if (firstAssistant?.content?.some((block: any) =>
      block?.type === 'toolCall' || block?.type === 'tool_call')) {
      throw new AdapterError({ status: 'failed', code: 'UNEXPECTED_TOOL_CALL' });
    }
    const payload = this.capture.payloads.length === 1
      ? this.capture.payloads[0] as any
      : undefined;
    const firstResponseId = firstAssistant?.responseId;
    const completed = firstResponseId === undefined
      ? undefined
      : this.capture.streams.find(
          (event) => (event.data as any)?.type === 'response.completed' &&
            (event.data as any)?.response?.id === firstResponseId,
        );
    const usage = payload === undefined
      ? null
      : usageFromProvider((completed?.data as any)?.response?.usage);
    const actualMessages = Array.isArray(payload?.input)
      ? historyMessages(payload.input)
      : [];
    const expected = [...this.expectedContext, { role: 'user', text: prompt }];
    const requestMatches = actualMessages.length === expected.length &&
      expected.every((message, index) =>
        message.role === actualMessages[index]?.role &&
        message.text === actualMessages[index]?.text,
      );
    const promptMessage = actualMessages.at(-1);
    const promptSha256 = requestMatches && promptMessage?.role === 'user'
      ? sha256(promptMessage.text)
      : null;
    const history = requestMatches ? actualMessages.slice(0, -1) : actualMessages;
    const requestCheck: RequestCheck | null = requestMatches
      ? {
          promptSha256,
          historySha256: hashHistory(history),
          checkpointId: this.checkpointId,
          evidence: null,
        }
      : null;
    const finalText = lastAssistant === undefined ? null : textOf(lastAssistant);
    const model = this.prepared.model;
    const terminal = (completed?.data as any)?.response;
    const terminalModel = terminal?.model;
    const payloadModel = typeof payload?.model === 'string'
      ? payload.model
      : (typeof terminalModel === 'string' ? terminalModel : model.id);
    const actualModel = typeof terminalModel === 'string'
      ? terminalModel
      : payloadModel;
    const actualProvider = typeof terminal?.provider === 'string'
      ? terminal.provider
      : model.provider;
    const actualApi = typeof terminal?.api === 'string'
      ? terminal.api
      : model.api;
    const payloadEffort = typeof payload?.reasoning?.effort === 'string'
      ? payload.reasoning.effort
      : null;
    const actualRoute: Route = {
      provider: actualProvider,
      model: actualModel,
      api: actualApi,
      endpoint: endpointOf(model.baseUrl),
      effort: payloadEffort,
      contextWindow: model.contextWindow ?? null,
      maxInputTokens: null,
      outputReserve: typeof payload?.max_output_tokens === 'number'
        ? payload.max_output_tokens
        : (model.maxTokens ?? null),
    };
    const payloadEvidence = payload === undefined
      ? null
      : await this.writeEvidence('payload.json', payload);
    const evidencePath = join(this.evidenceDir, 'probe.json');
    await writeFile(
      evidencePath,
      JSON.stringify({
        payload,
        requestId: (completed?.data as any)?.response?.id ?? null,
        actualUsage: usage,
        usage: (completed?.data as any)?.response?.usage ?? null,
        expectedMessages: expected,
        actualMessages,
        requestMatches,
        checkpointId: this.checkpointId,
        streamEvents: this.capture.streams,
        activeTools: session.getActiveToolNames(),
      }, null, 2) + '\n',
      'utf8',
    );
    const probeEvidence = this.evidence('probe.json');
    if (requestCheck !== null) requestCheck.evidence = probeEvidence;
    const probe: Probe = {
      requestId: (completed?.data as any)?.response?.id ??
        `${this.id}:${before.length}`,
      responseId: lastAssistant?.responseId ?? null,
      actualRoute,
      finalText,
      usage: usage === null ? null : { ...usage, evidence: probeEvidence },
      evidence: payloadEvidence === null
        ? [probeEvidence]
        : [payloadEvidence, probeEvidence],
      requestCheck,
    };
    if (payload !== undefined && !requestMatches) {
      throw new AdapterError({
        status: 'failed',
        code: 'PAYLOAD_ATTRIBUTION_MISMATCH',
        probe,
      });
    }
    if (actualModel !== model.id ||
        payloadModel !== model.id ||
        actualProvider !== model.provider ||
        actualApi !== model.api ||
        (payloadEffort !== null && payloadEffort !== this.options.model.effort)) {
      throw new AdapterError({
        status: 'failed',
        code: 'ROUTE_CHANGED',
        probe,
      });
    }
    return probe;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const session = this.agentSession;
    if (session !== null) {
      try {
        if (session.isStreaming) await session.abort();
        if (session.isCompacting) session.abortCompaction();
      } catch {
        // Preserve evidence written before teardown.
      }
      session.dispose();
    }
    await rm(this.prepared.agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
    await rm(this.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
  }

  private evidence(name: string): EvidenceRef {
    return { path: relative(this.runDir, join(this.evidenceDir, name)), selector: null };
  }

  private async writeEvidence(name: string, value: unknown): Promise<EvidenceRef> {
    await writeFile(
      join(this.evidenceDir, name),
      JSON.stringify(value, null, 2) + '\n',
      'utf8',
    );
    return this.evidence(name);
  }
}

export function createPiAdapter(options: PiAdapterOptions): Adapter {
  if (options.provider !== PI_PROVIDER) {
    throw new AdapterError({ status: 'failed', code: 'UNSUPPORTED_PROVIDER' });
  }
  if (options.agentDirTemplate.length === 0 || options.model.id.length === 0 ||
      options.model.effort.length === 0) {
    throw new AdapterError({ status: 'failed', code: 'PI_ADAPTER_CONFIG_INVALID' });
  }
  return {
    async resolveRoute(signal: AbortSignal): Promise<{ version: string; route: Route }> {
      signal.throwIfAborted();
      const root = await mkdtemp(join(tmpdir(), 'pi-route-'));
      try {
        const prepared = await prepareModel(options, root);
        const model = prepared.model;
        return {
          version: VERSION,
          route: {
            provider: model.provider,
            model: model.id,
            api: model.api,
            endpoint: endpointOf(model.baseUrl),
            effort: options.model.effort,
            contextWindow: model.contextWindow ?? null,
            maxInputTokens: null,
            outputReserve: model.maxTokens ?? null,
          },
        };
      } finally {
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
      }
    },

    async openSession(
      input: { cwd: string; evidenceDir: string; branch: Branch },
      signal: AbortSignal,
    ): Promise<Session> {
      signal.throwIfAborted();
      return PiSession.create(options, input.cwd, input.evidenceDir);
    },
  };
}
