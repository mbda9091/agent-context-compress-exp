import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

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
import {
  CodexRpc,
  type CodexEvent,
  type RpcRecord,
} from './codex-rpc.ts';
import {
  batchHistoryItems,
  hashHistory,
  mapImportedMessages,
  readRolloutMessages,
  selectImportedRead,
  toResponsesItem,
  type RolloutRead,
} from './codex-rollout.ts';
import {
  CodexTraceBundle,
  findTraceBundle,
  isRecord,
  reduceTraceBundle,
  type TraceConversationItem,
  type TraceInferenceCall,
  type TraceState,
} from './codex-trace.ts';

const execFileAsync = promisify(execFile);
const CLIENT_INFO = {
  name: 'context-compaction',
  title: null,
  version: '0.1.0',
} as const;
const CODEX_HOME_FILES = ['config.toml', 'auth.json'] as const;
const READBACK_RETRIES = 25;
const READBACK_DELAY_MS = 20;
const TOOL_ITEM_TYPES = new Set([
  'commandExecution',
  'fileChange',
  'mcpToolCall',
  'dynamicToolCall',
  'collabAgentToolCall',
  'webSearch',
  'imageGeneration',
  'imageView',
  'functionCall',
  'customToolCall',
  'localShellCall',
  'toolSearchCall',
]);

export type CodexAdapterOptions = {
  executable: string;
  provider: string;
  model: { id: string; effort: string };
  homeTemplate: string;
  maxInputTokens?: number | null;
  outputReserve?: number | null;
};

type ThreadStartResult = {
  thread: { id: string; path: string | null };
  model: string;
  modelProvider: string;
  reasoningEffort: string | null;
};

type LoadedTrace = {
  state: TraceState;
  statePath: string;
};

type EventEvidence = {
  turnId: string;
  finalText: string | null;
  rawResponses: RpcRecord[];
  tokenUsage: RpcRecord | null;
  contextWindow: number | null;
  rerouted: boolean;
  extraCompaction: boolean;
  requestError: boolean;
  toolCall: boolean;
};

type PreparedProbe = {
  probe: Probe;
  firstCallFailed: boolean;
  extraCompaction: boolean;
  unexpectedToolCall: boolean;
};

/**
 * Codex CLI 0.174.0 App Server adapter. Every open session gets its own
 * CODEX_HOME (config/auth copied from the authorized template), working
 * directory, and rollout trace root.
 */
export function createCodexAdapter(options: CodexAdapterOptions): Adapter {
  if (
    options.executable.length === 0 ||
    options.provider.length === 0 ||
    options.model.id.length === 0 ||
    options.model.effort.length === 0 ||
    options.homeTemplate.length === 0 ||
    (options.maxInputTokens !== undefined &&
      options.maxInputTokens !== null &&
      !Number.isFinite(options.maxInputTokens)) ||
    (options.outputReserve !== undefined &&
      options.outputReserve !== null &&
      !Number.isFinite(options.outputReserve))
  ) {
    throw new AdapterError({
      status: 'failed',
      code: 'CODEX_ADAPTER_CONFIG_INVALID',
    });
  }

  return {
    async resolveRoute(signal: AbortSignal): Promise<{ version: string; route: Route }> {
      const version = await readCodexVersion(options.executable, signal);
      const tempRoot = await mkdtemp(join(tmpdir(), 'context-compaction-codex-'));
      const home = join(tempRoot, 'home');
      const traceRoot = join(tempRoot, 'traces');
      let rpc: CodexRpc | null = null;
      try {
        await createCodexHome(home, options.homeTemplate);
        await mkdir(traceRoot, { recursive: true });
        rpc = CodexRpc.start(
          options.executable,
          ['app-server', '--listen', 'stdio://'],
          {
            cwd: tempRoot,
            env: {
              ...process.env,
              CODEX_HOME: home,
              CODEX_ROLLOUT_TRACE_ROOT: traceRoot,
            },
          },
        );
        await initialize(rpc, signal);
        const model = await findModel(rpc, options.provider, options.model.id, signal);
        if (model === null) {
          throw new AdapterError({
            status: 'failed',
            code: 'MODEL_NOT_FOUND',
          });
        }
        const efforts = Array.isArray(model.supportedReasoningEfforts)
          ? model.supportedReasoningEfforts
          : [];
        const supported = efforts.some(
          (entry) =>
            entry === options.model.effort ||
            (isRecord(entry) &&
              entry.reasoningEffort === options.model.effort),
        );
        if (!supported) {
          throw new AdapterError({
            status: 'failed',
            code: 'EFFORT_MISMATCH',
          });
        }
        return {
          version,
          route: {
            provider: options.provider,
            model: options.model.id,
            api: null,
            endpoint: null,
            effort: options.model.effort,
            contextWindow: null,
            maxInputTokens: options.maxInputTokens ?? null,
            outputReserve: options.outputReserve ?? null,
          },
        };
      } finally {
        try {
          await rpc?.close();
        } finally {
          await rm(tempRoot, { recursive: true, force: true });
        }
      }
    },

    async openSession(
      input: { cwd: string; evidenceDir: string; branch: Branch },
      signal: AbortSignal,
    ): Promise<Session> {
      await mkdir(input.cwd, { recursive: true });
      await mkdir(input.evidenceDir, { recursive: true });
      const home = join(input.cwd, '.codex-home');
      let rpc: CodexRpc | null = null;
      try {
        await createCodexHome(home, options.homeTemplate);
        rpc = CodexRpc.start(
          options.executable,
          ['app-server', '--listen', 'stdio://'],
          {
            cwd: input.cwd,
            env: {
              ...process.env,
              CODEX_HOME: home,
              CODEX_ROLLOUT_TRACE_ROOT: input.evidenceDir,
            },
          },
        );
        await initialize(rpc, signal);
        const providerDisplayName = await readProviderDisplayName(
          rpc,
          options.provider,
          signal,
        );
        const started = await startThread(
          rpc,
          input.cwd,
          options.provider,
          options.model.id,
          options.model.effort,
          signal,
        );
        return new CodexSession({
          rpc,
          home,
          evidenceDir: input.evidenceDir,
          cwd: input.cwd,
          executable: options.executable,
          provider: started.modelProvider,
          providerDisplayName,
          model: options.model.id,
          effort: options.model.effort,
          maxInputTokens: options.maxInputTokens ?? null,
          outputReserve: options.outputReserve ?? null,
          thread: started,
          branch: input.branch,
        });
      } catch (error) {
        try {
          await rpc?.close();
        } finally {
          await rm(home, { recursive: true, force: true });
        }
        throw error;
      }
    },
  };
}

class CodexSession implements Session {
  readonly id: string;
  private readonly rpc: CodexRpc;
  private readonly home: string;
  private readonly evidenceDir: string;
  private readonly runDir: string;
  private readonly cwd: string;
  private readonly executable: string;
  private readonly provider: string;
  private readonly providerDisplayName: string | null;
  private readonly model: string;
  private readonly effort: string;
  private readonly maxInputTokens: number | null;
  private readonly outputReserve: number | null;
  private readonly branch: Branch;
  private threadPath: string | null;
  private readonly traceRoot: string;
  private baselineOffset: number | null = null;
  private importedMessages: readonly SampleMessage[] = [];
  private injectedIds: readonly string[] = [];
  private nativeIds: readonly string[] = [];
  private hostNativeIds: readonly string[] = [];
  private itemToSample = new Map<string, number>();
  private checkpointId: string | null = null;
  private checkpointReplacementIds: readonly string[] = [];
  private checkpointOpaqueHashes = new Set<string>();
  private lastTrace: LoadedTrace | null = null;
  private readbackEvidence: EvidenceRef | null = null;
  private closePromise: Promise<void> | null = null;

  constructor(input: {
    rpc: CodexRpc;
    home: string;
    evidenceDir: string;
    cwd: string;
    executable: string;
    provider: string;
    providerDisplayName: string | null;
    model: string;
    effort: string;
    maxInputTokens: number | null;
    outputReserve: number | null;
    thread: ThreadStartResult;
    branch: Branch;
  }) {
    this.rpc = input.rpc;
    this.home = input.home;
    this.evidenceDir = input.evidenceDir;
    this.runDir = resolve(input.evidenceDir, '../../../..');
    this.cwd = input.cwd;
    this.executable = input.executable;
    this.provider = input.provider;
    this.providerDisplayName = input.providerDisplayName;
    this.model = input.model;
    this.effort = input.effort;
    this.maxInputTokens = input.maxInputTokens;
    this.outputReserve = input.outputReserve;
    this.branch = input.branch;
    this.id = input.thread.thread.id;
    this.threadPath = input.thread.thread.path;
    this.traceRoot = input.evidenceDir;
  }

  async importHistory(
    messages: readonly SampleMessage[],
    signal: AbortSignal,
  ): Promise<ImportedMessage[]> {
    const path = await this.requireThreadPath(signal);
    const baseline = await fileSize(path);
    const items = messages.map((message) =>
      toResponsesItem(message, randomUUID()),
    );
    const batches = batchHistoryItems(items);
    for (const batch of batches) {
      await this.rpc.request(
        'thread/inject_items',
        { threadId: this.id, items: batch },
        signal,
      );
    }

    const rawRead = await this.readWithRetry(path, baseline, messages.length, signal);
    const read = selectImportedRead(
      rawRead,
      messages,
      items.map((item) => item.id),
    );
    await this.snapshotRollout(path, baseline);
    if (read.messages.length !== messages.length) {
      if (read.messages.length === 0) {
        throw new AdapterError({
          status: 'missing',
          code: 'READBACK_MISSING',
          evidence:
            this.readbackEvidence === null ? [] : [this.readbackEvidence],
        });
      }
      throw new AdapterError({
        status: 'failed',
        code: 'HISTORY_MISMATCH',
        evidence:
          this.readbackEvidence === null ? [] : [this.readbackEvidence],
      });
    }
    const imported = mapImportedMessages(
      messages,
      read,
      items.map((item) => item.id),
    );
    for (let index = 0; index < messages.length; index += 1) {
      const expected = messages[index];
      const actual = read.messages[index];
      if (
        expected === undefined ||
        actual === undefined ||
        expected.role !== actual.role ||
        expected.text !== actual.text
      ) {
        throw new AdapterError({
          status: 'failed',
          code: 'HISTORY_MISMATCH',
          evidence:
            this.readbackEvidence === null ? [] : [this.readbackEvidence],
        });
      }
    }
    this.baselineOffset = baseline;
    this.importedMessages = [...messages];
    this.injectedIds = items.map((item) => item.id);
    this.nativeIds = imported.map((entry) => entry.nativeId);
    this.hostNativeIds = rawRead.hostNativeIds;
    this.itemToSample = new Map();
    for (let index = 0; index < imported.length; index += 1) {
      const entry = imported[index];
      const message = messages[index];
      if (entry !== undefined && message !== undefined) {
        this.itemToSample.set(entry.nativeId, message.sampleMessage);
      }
      const injected = this.injectedIds[index];
      if (injected !== undefined && message !== undefined) {
        this.itemToSample.set(injected, message.sampleMessage);
      }
    }
    return imported;
  }

  async readHistory(
    signal: AbortSignal,
  ): Promise<{ messages: HistoryMessage[]; evidence: EvidenceRef }> {
    const path = await this.requireThreadPath(signal);
    const baseline = this.baselineOffset;
    if (baseline === null) {
      throw new AdapterError({
        status: 'missing',
        code: 'READBACK_MISSING',
      });
    }
    const all = await readRolloutMessages(path, baseline);
    this.hostNativeIds = all.hostNativeIds;
    const read = selectImportedRead(
      all,
      this.importedMessages,
      this.nativeIds.length > 0 ? this.nativeIds : this.injectedIds,
    );
    const evidence =
      this.readbackEvidence ?? (await this.snapshotRollout(path, baseline));
    return { messages: read.messages, evidence };
  }

  async compact(signal: AbortSignal): Promise<Compaction> {
    const cursor = this.rpc.cursor();
    let turnId: string | null = null;
    let completed = false;
    try {
      await this.rpc.request(
        'thread/compact/start',
        { threadId: this.id },
        signal,
      );
      const started = await this.rpc.waitFor(
        (event) =>
          event.method === 'turn/started' &&
          event.params.threadId === this.id,
        cursor,
        signal,
      );
      turnId = turnIdOf(started);
      if (turnId === null) {
        throw new AdapterError({
          status: 'missing',
          code: 'COMPACTION_EVIDENCE_MISSING',
        });
      }
      const completedEvent = await this.rpc.waitFor(
        (event) =>
          event.method === 'turn/completed' &&
          event.params.threadId === this.id &&
          turnIdOf(event) === turnId,
        cursor,
        signal,
      );
      completed = true;
      if (turnStatus(completedEvent) !== 'completed') {
        throw new AdapterError({
          status: 'failed',
          code: 'COMPACTION_FAILED',
        });
      }
      const compactionItems = this.rpc.eventsSince(cursor).filter(
        (event) =>
          event.method === 'item/completed' &&
          event.params.threadId === this.id &&
          event.params.turnId === turnId &&
          isRecord(event.params.item) &&
          event.params.item.type === 'contextCompaction',
      );
      if (compactionItems.length === 0) {
        throw new AdapterError({
          status: 'missing',
          code: 'COMPACTION_EVIDENCE_MISSING',
        });
      }
      if (compactionItems.length > 1) {
        throw new AdapterError({
          status: 'failed',
          code: 'EXTRA_COMPACTION',
        });
      }

      const trace = await this.loadTrace(signal).catch((error: unknown) => {
        if (isAborted(error)) {
          throw error;
        }
        return null;
      });
      if (trace === null) {
        throw new AdapterError({
          status: 'missing',
          code: 'COMPACTION_EVIDENCE_MISSING',
        });
      }
      const compaction = await this.validateCompaction(trace, turnId);
      this.checkpointId = compaction.checkpointId;
      this.checkpointReplacementIds = compaction.replacementItemIds;
      this.checkpointOpaqueHashes = new Set(compaction.opaqueHashes);
      return compaction.compaction;
    } catch (error) {
      if (!completed && turnId !== null) {
        await this.interrupt(turnId);
      }
      throw error;
    }
  }

  async probe(prompt: string, signal: AbortSignal): Promise<Probe> {
    const cursor = this.rpc.cursor();
    let turnId: string | null = null;
    let completed = false;
    try {
      const started = await this.rpc.request(
        'turn/start',
        {
          threadId: this.id,
          effort: this.effort,
          input: [{ type: 'text', text: prompt, text_elements: [] }],
        },
        signal,
      );
      turnId = turnIdOfResponse(started);
      if (turnId === null) {
        const startedEvent = await this.rpc.waitFor(
          (event) =>
            event.method === 'turn/started' &&
            event.params.threadId === this.id,
          cursor,
          signal,
        );
        turnId = turnIdOf(startedEvent);
      }
      if (turnId === null) {
        throw new AdapterError({
          status: 'failed',
          code: 'TURN_FAILED',
        });
      }
      const completedEvent = await this.rpc.waitFor(
        (event) =>
          event.method === 'turn/completed' &&
          event.params.threadId === this.id &&
          turnIdOf(event) === turnId,
        cursor,
        signal,
      );
      completed = true;

      const events = this.rpc.eventsSince(cursor);
      const evidence = this.eventEvidence(events, turnId, completedEvent);
      const trace = await this.loadTrace(signal).catch((error: unknown) => {
        if (isAborted(error)) {
          throw error;
        }
        return null;
      });
      const probeRollout = await this.snapshotProbeRollout(signal).catch(
        () => null,
      );
      const prepared = await this.preparedProbe(prompt, turnId, evidence, trace);
      if (probeRollout !== null) {
        prepared.probe.evidence.push(probeRollout);
      }

      if (evidence.rerouted) {
        throw new AdapterError({
          status: 'failed',
          code: 'ROUTE_MISMATCH',
          probe: prepared.probe,
        });
      }
      if (evidence.extraCompaction || prepared.extraCompaction) {
        throw new AdapterError({
          status: 'failed',
          code: 'EXTRA_COMPACTION',
          probe: prepared.probe,
        });
      }
      if (prepared.unexpectedToolCall) {
        throw new AdapterError({
          status: 'failed',
          code: 'UNEXPECTED_TOOL_CALL',
          probe: prepared.probe,
        });
      }
      if (prepared.firstCallFailed) {
        throw new AdapterError({
          status: 'failed',
          code: 'FIRST_REQUEST_FAILED',
          probe: prepared.probe,
        });
      }
      if (turnStatus(completedEvent) !== 'completed') {
        throw new AdapterError({
          status: 'failed',
          code: 'TURN_FAILED',
          probe: prepared.probe,
        });
      }
      return prepared.probe;
    } catch (error) {
      if (!completed && turnId !== null) {
        await this.interrupt(turnId);
      }
      throw error;
    }
  }

  async close(): Promise<void> {
    if (this.closePromise !== null) {
      return this.closePromise;
    }
    this.closePromise = (async () => {
      try {
        await this.rpc.close();
      } finally {
        try {
          if (this.lastTrace !== null) {
            await reduceTraceBundle(
              this.executable,
              resolve(this.lastTrace.statePath, '..'),
              AbortSignal.timeout(500),
              {
                ...process.env,
                CODEX_HOME: this.home,
                CODEX_ROLLOUT_TRACE_ROOT: this.traceRoot,
              },
              this.cwd,
            ).catch(() => {});
          }
          if (this.threadPath !== null) {
            await this.snapshotRollout(this.threadPath, 0);
          }
        } catch {
          // The last successful readback snapshot remains available.
        } finally {
          await rm(this.home, { recursive: true, force: true });
        }
      }
    })();
    return this.closePromise;
  }

  private async requireThreadPath(signal: AbortSignal): Promise<string> {
    if (this.threadPath !== null) {
      return this.threadPath;
    }
    const result = await this.rpc.request(
      'thread/read',
      { threadId: this.id, includeTurns: false },
      signal,
    );
    const thread = isRecord(result) && isRecord(result.thread) ? result.thread : null;
    if (thread !== null && typeof thread.path === 'string') {
      this.threadPath = thread.path;
      return thread.path;
    }
    throw new AdapterError({
      status: 'missing',
      code: 'THREAD_PATH_MISSING',
    });
  }

  private async readWithRetry(
    path: string,
    baseline: number,
    expected: number,
    signal: AbortSignal,
  ): Promise<RolloutRead> {
    let read: RolloutRead = {
      messages: [],
      nativeIds: [],
      hostNativeIds: [],
      nextOffset: baseline,
    };
    for (let attempt = 0; attempt < READBACK_RETRIES; attempt += 1) {
      read = await readRolloutMessages(path, baseline);
      if (read.messages.length >= expected) {
        return read;
      }
      if (attempt + 1 < READBACK_RETRIES) {
        await delay(READBACK_DELAY_MS, signal);
      }
    }
    return read;
  }

  private async snapshotProbeRollout(
    signal: AbortSignal,
  ): Promise<EvidenceRef> {
    const path = await this.requireThreadPath(signal);
    const snapshotPath = join(this.evidenceDir, 'probe-rollout.jsonl');
    const bytes = await readFile(path);
    await writeFile(snapshotPath, bytes);
    return {
      path: relative(this.runDir, snapshotPath),
      selector: null,
    };
  }

  private async snapshotRollout(
    path: string,
    baseline: number,
  ): Promise<EvidenceRef> {
    const snapshotPath = join(this.evidenceDir, 'rollout.jsonl');
    const bytes = await readFile(path);
    await writeFile(snapshotPath, bytes.subarray(baseline));
    const evidence: EvidenceRef = {
      path: relative(this.runDir, snapshotPath),
      selector: null,
    };
    this.readbackEvidence = evidence;
    return evidence;
  }

  private async loadTrace(signal: AbortSignal): Promise<LoadedTrace | null> {
    const bundle = await findTraceBundle(this.traceRoot, this.id, signal);
    if (bundle === null) {
      return null;
    }
    await reduceTraceBundle(
      this.executable,
      bundle,
      signal,
      {
        ...process.env,
        CODEX_HOME: this.home,
        CODEX_ROLLOUT_TRACE_ROOT: this.traceRoot,
      },
      this.cwd,
    );
    const reader = new CodexTraceBundle(bundle);
    const state = await reader.readState();
    this.lastTrace = {
      state,
      statePath: join(bundle, 'state.json'),
    };
    return this.lastTrace;
  }

  private mapTraceProvider(name: string): string | null {
    if (name === this.provider) {
      return this.provider;
    }
    if (this.providerDisplayName !== null && name === this.providerDisplayName) {
      return this.provider;
    }
    if (this.provider === 'openai' && (name === 'OpenAI' || name === 'ChatGPT')) {
      return this.provider;
    }
    return null;
  }

  private async validateCompaction(
    trace: LoadedTrace,
    turnId: string,
  ): Promise<{
    compaction: Compaction;
    checkpointId: string;
    replacementItemIds: string[];
    opaqueHashes: string[];
  }> {
    const compactions = Object.entries(trace.state.compactions ?? {}).filter(
      ([, value]) =>
        value.thread_id === this.id && value.codex_turn_id === turnId,
    );
    if (compactions.length === 0) {
      throw new AdapterError({
        status: 'missing',
        code: 'COMPACTION_EVIDENCE_MISSING',
      });
    }
    if (compactions.length > 1) {
      throw new AdapterError({
        status: 'failed',
        code: 'EXTRA_COMPACTION',
      });
    }
    const [checkpointId, compaction] = compactions[0] ?? [];
    if (checkpointId === undefined || compaction === undefined) {
      throw new AdapterError({
        status: 'missing',
        code: 'COMPACTION_EVIDENCE_MISSING',
      });
    }
    const markerItem =
      compaction.marker_item_id === undefined
        ? null
        : trace.state.conversation_items?.[compaction.marker_item_id];
    if (
      !Number.isFinite(compaction.installed_at_unix_ms) ||
      compaction.marker_item_id === undefined ||
      markerItem === null ||
      markerItem === undefined ||
      markerItem.thread_id !== this.id
    ) {
      throw new AdapterError({
        status: 'missing',
        code: 'COMPACTION_INSTALL_FAILED',
      });
    }

    const requestIds = compaction.request_ids ?? [];
    if (requestIds.length === 0) {
      throw new AdapterError({
        status: 'missing',
        code: 'COMPACTION_EVIDENCE_MISSING',
      });
    }
    let sawRequest = false;
    let sawTrigger = false;
    let sawOpaque = false;
    let sawResponse = false;
    let effort: string | null = null;
    const responseOpaqueHashes = new Set<string>();
    for (const requestId of requestIds) {
      const request = trace.state.compaction_requests?.[requestId];
      if (
        request === undefined ||
        request.thread_id !== this.id ||
        request.compaction_id !== checkpointId ||
        request.codex_turn_id !== turnId
      ) {
        continue;
      }
      const requestJson = await this.traceJson(
        trace,
        request.raw_request_payload_id,
      ).catch(() => null);
      const responseJson = await this.traceJson(
        trace,
        request.raw_response_payload_id,
      ).catch(() => null);
      if (requestJson !== null) {
        sawRequest = true;
        if (isRecord(requestJson)) {
          effort ??= extractEffort(requestJson);
        }
        if (hasCompactionTrigger(requestJson)) {
          sawTrigger = true;
        }
      }
      if (responseJson !== null) {
        sawResponse = true;
        const opaqueItems = collectOpaqueCompactionItems(responseJson);
        if (opaqueItems.length > 0) {
          sawOpaque = true;
          for (const item of opaqueItems) {
            responseOpaqueHashes.add(sha256Hex(item.value));
          }
        }
      }
    }
    if (!sawRequest) {
      throw new AdapterError({
        status: 'missing',
        code: 'COMPACTION_EVIDENCE_MISSING',
      });
    }
    if (!sawTrigger) {
      throw new AdapterError({
        status: 'failed',
        code: 'COMPACTION_PATH_MISMATCH',
      });
    }
    if (!sawResponse) {
      throw new AdapterError({
        status: 'missing',
        code: 'COMPACTION_EVIDENCE_MISSING',
      });
    }
    if (!sawOpaque) {
      throw new AdapterError({
        status: 'failed',
        code: 'COMPACTION_PATH_MISMATCH',
      });
    }

    const replacementIds = compaction.replacement_item_ids ?? [];
    const replacementOpaque: Array<{ id: string; hash: string }> = [];
    for (const itemId of replacementIds) {
      const item = trace.state.conversation_items?.[itemId];
      if (item?.thread_id !== this.id) {
        continue;
      }
      for (const part of item.body?.parts ?? []) {
        if (
          part.type === 'encoded' &&
          part.label === 'encrypted_content' &&
          typeof part.value === 'string' &&
          part.value.length > 0
        ) {
          replacementOpaque.push({
            id: itemId,
            hash: sha256Hex(part.value),
          });
        }
      }
    }
    if (
      replacementOpaque.length === 0 ||
      !replacementOpaque.some((item) => responseOpaqueHashes.has(item.hash))
    ) {
      throw new AdapterError({
        status: 'missing',
        code: 'COMPACTION_EVIDENCE_MISSING',
      });
    }

    const retained: number[] = [];
    let fullyMapped = true;
    for (const itemId of replacementIds) {
      const item = trace.state.conversation_items?.[itemId];
      const responseId = item?.responses_item_id;
      const sampleMessage =
        item?.thread_id === this.id && typeof responseId === 'string'
          ? this.itemToSample.get(responseId)
          : undefined;
      if (sampleMessage === undefined) {
        fullyMapped = false;
        break;
      }
      retained.push(sampleMessage);
    }

    const evidence = [
      this.traceEvidence(trace, `compactions/${checkpointId}`),
      ...requestIds.map((requestId) =>
        this.traceEvidence(trace, `compaction_requests/${requestId}`),
      ),
    ];
    return {
      checkpointId,
      replacementItemIds: replacementOpaque.map((item) => item.id),
      opaqueHashes: replacementOpaque.map((item) => item.hash),
      compaction: {
        kind: 'codex-remote-v2',
        checkpointId,
        effort,
        retainedMessageIds: fullyMapped ? retained : null,
        retainedTokensEstimated: null,
        retainTarget: null,
        usage: null,
        evidence,
      },
    };
  }

  private async preparedProbe(
    prompt: string,
    turnId: string,
    evidence: EventEvidence,
    trace: LoadedTrace | null,
  ): Promise<PreparedProbe> {
    const expectedRoute: Route = {
      provider: this.provider,
      model: this.model,
      api: null,
      endpoint: null,
      effort: null,
      contextWindow: evidence.contextWindow,
      maxInputTokens: this.maxInputTokens,
      outputReserve: this.outputReserve,
    };
    const calls = trace === null
      ? []
      : Object.values(trace.state.inference_calls ?? {})
          .filter(
            (call) =>
              call.thread_id === this.id && call.codex_turn_id === turnId,
          )
          .sort(
            (left, right) =>
              (left.execution?.started_seq ?? 0) -
              (right.execution?.started_seq ?? 0),
          );
    const call = calls[0] ?? null;
    const parsed = trace === null || call === null
      ? null
      : await this.parseInference(trace, call, prompt);
    const traceProvider = call?.provider_name?.trim() ?? '';
    const mappedProvider =
      traceProvider.length === 0
        ? null
        : this.mapTraceProvider(traceProvider);
    const providerKnown = traceProvider.length > 0;
    const actualRoute: Route =
      call === null || !providerKnown
        ? { ...expectedRoute, effort: null }
        : {
            ...expectedRoute,
            provider: mappedProvider ?? traceProvider,
            model:
              parsed?.model ??
              call.model ??
              '',
            effort: parsed?.effort ?? null,
            maxInputTokens: parsed?.maxInputTokens ?? this.maxInputTokens,
            outputReserve: parsed?.outputReserve ?? this.outputReserve,
          };
    const traceUsage = call === null ? null : usageFromTraceCall(call);
    const rawUsage =
      call?.response_id === null || call?.response_id === undefined
        ? null
        : rawUsageForResponse(evidence.rawResponses, call.response_id);
    const fallbackUsage = calls.length === 1
      ? usageFromTokenUsage(evidence.tokenUsage)
      : null;
    const usage =
      call === null || !providerKnown
        ? null
        : (traceUsage ?? rawUsage ?? fallbackUsage);
    const usageEvidence = trace === null
      ? (this.readbackEvidence ?? this.rolloutEvidence(this.threadPath ?? this.cwd))
      : this.traceEvidence(
          trace,
          call === null
            ? `codex_turns/${turnId}`
            : `inference_calls/${call.inference_call_id}`,
        );
    const probeUsage = usage === null
      ? null
      : { ...usage, evidence: usageEvidence };
    const requestCheck = parsed?.requestCheck ?? null;
    const probe: Probe = {
      requestId: call?.inference_call_id ?? turnId,
      responseId: call?.response_id ?? null,
      actualRoute,
      finalText: evidence.finalText,
      usage: probeUsage,
      evidence: [
        ...(trace === null || call === null
          ? []
          : [this.traceEvidence(trace, `inference_calls/${call.inference_call_id}`)]),
        ...(requestCheck?.evidence === null || requestCheck?.evidence === undefined
          ? []
          : [requestCheck.evidence]),
        ...(probeUsage === null ? [] : [probeUsage.evidence]),
      ],
      requestCheck,
    };
    const extraCompaction =
      trace !== null &&
      Object.values(trace.state.compactions ?? {}).some(
        (compaction) =>
          compaction.thread_id === this.id &&
          compaction.codex_turn_id === turnId,
      );
    const traceToolCall =
      trace !== null &&
      Object.values(trace.state.tool_calls ?? {}).some(
        (toolCall) =>
          toolCall.thread_id === this.id &&
          toolCall.started_by_codex_turn_id === turnId,
      );
    return {
      probe,
      firstCallFailed:
        call?.execution?.status === 'failed' || evidence.requestError,
      extraCompaction,
      unexpectedToolCall: evidence.toolCall || traceToolCall,
    };
  }

  private async parseInference(
    trace: LoadedTrace,
    call: TraceInferenceCall,
    prompt: string,
  ): Promise<{
    model: string | null;
    effort: string | null;
    requestCheck: RequestCheck | null;
    maxInputTokens: number | null;
    outputReserve: number | null;
  }> {
    const rawRequest = await this.traceJson(
      trace,
      call.raw_request_payload_id,
    ).catch(() => null);
    const requestRecord = isRecord(rawRequest) ? rawRequest : null;
    if (requestRecord === null) {
      return {
        model: stringOrNull(call.model),
        effort: null,
        requestCheck: null,
        maxInputTokens: null,
        outputReserve: null,
      };
    }

    const model =
      stringOrNull(requestRecord.model) ??
      stringOrNull(call.model);
    const effort = extractEffort(requestRecord);
    const promptText = extractPrompt(requestRecord);
    const input = requestRecord.input;
    if (
      model === null ||
      effort === null ||
      promptText === null ||
      !Array.isArray(input)
    ) {
      return {
        model,
        effort,
        requestCheck: null,
        maxInputTokens: finiteNumber(requestRecord.max_input_tokens),
        outputReserve: finiteNumber(requestRecord.max_output_tokens),
      };
    }

    const hostIds = new Set(this.hostNativeIds);
    const rawMessages = messageItemsFromUnknownWithIds(input).filter(
      (message) =>
        message.nativeId === null || !hostIds.has(message.nativeId),
    );
    const rawPromptIndex = findLastIndex(
      rawMessages,
      (message) => message.text === promptText,
    );
    const rawHistory =
      rawPromptIndex >= 0
        ? [
            ...rawMessages.slice(0, rawPromptIndex),
            ...rawMessages.slice(rawPromptIndex + 1),
          ]
        : [];

    const requestIds = call.request_item_ids ?? [];
    const resolvedRequestItems = requestIds.map(
      (itemId) => trace.state.conversation_items?.[itemId],
    );
    const allRequestItemsResolved =
      requestIds.length > 0 &&
      resolvedRequestItems.every(
        (item): item is TraceConversationItem =>
          item !== undefined && item.thread_id === this.id,
      );
    const requestItemHistory = allRequestItemsResolved
      ? messagesFromConversationItems(
          resolvedRequestItems.filter(
            (item): item is TraceConversationItem =>
              item.responses_item_id === null ||
              item.responses_item_id === undefined ||
              !hostIds.has(item.responses_item_id),
          ),
        )
      : [];
    const itemPromptIndex = findLastIndex(
      requestItemHistory,
      (message) => message.text === promptText,
    );
    const visibleRequestItemHistory =
      itemPromptIndex >= 0
        ? [
            ...requestItemHistory.slice(0, itemPromptIndex),
            ...requestItemHistory.slice(itemPromptIndex + 1),
          ]
        : [];
    const expectedHistoryLength = this.importedMessages.length;
    const previousResponseId = stringOrNull(requestRecord.previous_response_id);

    let history: HistoryMessage[] | null;
    if (previousResponseId === null) {
      history = rawPromptIndex >= 0 ? rawHistory : null;
    } else {
      history =
        allRequestItemsResolved &&
        visibleRequestItemHistory.length >= expectedHistoryLength
          ? visibleRequestItemHistory
          : null;
    }
    const historySha256 =
      history === null ? null : hashHistory(history);

    let checkpointId: string | null = null;
    if (this.branch === 'after' && this.checkpointId !== null) {
      let bound = false;
      let unexpected: string | null = null;
      for (const item of collectOpaqueCompactionItems(input)) {
        if (this.checkpointOpaqueHashes.has(sha256Hex(item.value))) {
          bound = true;
        } else if (unexpected === null) {
          unexpected = item.id ?? `sha256:${sha256Hex(item.value)}`;
        }
      }
      if (previousResponseId !== null && allRequestItemsResolved) {
        for (const item of resolvedRequestItems) {
          for (const part of item.body?.parts ?? []) {
            if (
              part.type === 'encoded' &&
              part.label === 'encrypted_content' &&
              typeof part.value === 'string'
            ) {
              if (this.checkpointOpaqueHashes.has(sha256Hex(part.value))) {
                bound = true;
              } else if (unexpected === null) {
                unexpected = item.item_id;
              }
            }
          }
        }
      }
      checkpointId =
        unexpected !== null
          ? `unexpected:${unexpected}`
          : bound
            ? this.checkpointId
            : null;
    }

    const requestCheck: RequestCheck = {
      promptSha256: sha256Hex(promptText),
      historySha256:
        this.branch === 'before' ? historySha256 : null,
      checkpointId:
        this.branch === 'after' ? checkpointId : null,
      evidence: this.traceEvidence(
        trace,
        `inference_calls/${call.inference_call_id}`,
      ),
    };
    return {
      model,
      effort,
      requestCheck,
      maxInputTokens: finiteNumber(requestRecord.max_input_tokens),
      outputReserve: finiteNumber(requestRecord.max_output_tokens),
    };
  }

  private eventEvidence(
    events: readonly CodexEvent[],
    turnId: string,
    completedEvent: CodexEvent,
  ): EventEvidence {
    const rawResponses = events
      .filter(
        (event) =>
          event.method === 'rawResponse/completed' &&
          event.params.threadId === this.id &&
          event.params.turnId === turnId,
      )
      .map((event) => event.params);
    const tokenUsageEvents = events.filter(
      (event) =>
        event.method === 'thread/tokenUsage/updated' &&
        event.params.threadId === this.id &&
        event.params.turnId === turnId,
    );
    const tokenUsage = tokenUsageEvents.at(-1)?.params.tokenUsage;
    const usageRecord = isRecord(tokenUsage) ? tokenUsage : null;
    const last = usageRecord !== null && isRecord(usageRecord.last)
      ? usageRecord.last
      : null;
    const contextWindow =
      usageRecord !== null && typeof usageRecord.modelContextWindow === 'number'
        ? usageRecord.modelContextWindow
        : null;
    const messages = events
      .filter(
        (event) =>
          event.method === 'item/completed' &&
          event.params.threadId === this.id &&
          event.params.turnId === turnId &&
          isRecord(event.params.item) &&
          event.params.item.type === 'agentMessage' &&
          typeof event.params.item.text === 'string',
      )
      .map((event) =>
        isRecord(event.params.item) ? event.params.item.text : null,
      )
      .filter((text): text is string => typeof text === 'string');
    const extraCompaction = events.some(
      (event) =>
        event.params.threadId === this.id &&
        event.params.turnId === turnId &&
        ((event.method === 'item/completed' &&
          isRecord(event.params.item) &&
          event.params.item.type === 'contextCompaction') ||
          event.method === 'thread/compacted'),
    );
    const finalFromTurn = turnAgentMessages(completedEvent).at(-1) ?? null;
    return {
      turnId,
      finalText: messages.at(-1) ?? finalFromTurn,
      rawResponses,
      tokenUsage: last,
      contextWindow,
      rerouted: events.some(
        (event) =>
          event.method === 'model/rerouted' &&
          event.params.threadId === this.id &&
          event.params.turnId === turnId,
      ),
      extraCompaction,
      requestError: events.some(
        (event) =>
          event.method === 'error' &&
          event.params.threadId === this.id &&
          event.params.turnId === turnId &&
          event.params.willRetry === false,
      ),
      toolCall: events.some(
        (event) =>
          event.method === 'item/completed' &&
          event.params.threadId === this.id &&
          event.params.turnId === turnId &&
          isRecord(event.params.item) &&
          typeof event.params.item.type === 'string' &&
          TOOL_ITEM_TYPES.has(event.params.item.type),
      ),
    };
  }

  private async traceJson(
    trace: LoadedTrace,
    refOrId: string | null | undefined,
  ): Promise<unknown> {
    if (refOrId === null || refOrId === undefined) {
      return null;
    }
    const reader = new CodexTraceBundle(resolve(trace.statePath, '..'));
    return reader.readJsonPayload(trace.state, refOrId);
  }

  private traceEvidence(trace: LoadedTrace, selector: string): EvidenceRef {
    return {
      path: relative(this.runDir, trace.statePath),
      selector,
    };
  }

  private rolloutEvidence(path: string): EvidenceRef {
    return {
      path: relative(this.runDir, path),
      selector: null,
    };
  }

  private async interrupt(turnId: string): Promise<void> {
    try {
      await this.rpc.request(
        'turn/interrupt',
        { threadId: this.id, turnId },
        new AbortController().signal,
      );
    } catch {
      // The runner will close the process and preserve the partial result.
    }
  }
}

async function readCodexVersion(
  executable: string,
  signal: AbortSignal,
): Promise<string> {
  let stdout: string;
  try {
    const result = await execFileAsync(executable, ['--version'], {
      encoding: 'utf8',
      signal,
      maxBuffer: 1024 * 1024,
    });
    stdout = result.stdout;
  } catch {
    if (signal.aborted) {
      throw new AdapterError({ status: 'failed', code: 'ABORTED' });
    }
    throw new AdapterError({
      status: 'failed',
      code: 'VERSION_UNAVAILABLE',
    });
  }
  const match = stdout.match(/(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/);
  if (match === null || match[1] === undefined) {
    throw new AdapterError({
      status: 'missing',
      code: 'VERSION_UNAVAILABLE',
    });
  }
  return match[1];
}

async function initialize(rpc: CodexRpc, signal: AbortSignal): Promise<void> {
  await rpc.request(
    'initialize',
    {
      clientInfo: CLIENT_INFO,
      capabilities: {
        experimentalApi: true,
        requestAttestation: false,
      },
    },
    signal,
  );
  rpc.notify('initialized');
}

async function readProviderDisplayName(
  rpc: CodexRpc,
  provider: string,
  signal: AbortSignal,
): Promise<string | null> {
  try {
    const result = await rpc.request(
      'config/read',
      { includeLayers: false },
      signal,
    );
    if (!isRecord(result) || !isRecord(result.config)) {
      return null;
    }
    const providers = result.config.model_providers;
    if (!isRecord(providers)) {
      return null;
    }
    const entry = providers[provider];
    if (!isRecord(entry) || typeof entry.name !== 'string') {
      return null;
    }
    return entry.name.length > 0 ? entry.name : null;
  } catch (error) {
    if (signal.aborted) {
      throw error;
    }
    return null;
  }
}

async function findModel(
  rpc: CodexRpc,
  provider: string,
  modelId: string,
  signal: AbortSignal,
): Promise<RpcRecord | null> {
  let cursor: string | null = null;
  const seen = new Set<string>();
  for (;;) {
    const result = await rpc.request(
      'model/list',
      {
        modelProvider: provider,
        cursor,
        includeHidden: true,
      },
      signal,
    );
    if (!isRecord(result) || !Array.isArray(result.data)) {
      throw new AdapterError({
        status: 'failed',
        code: 'MODEL_LIST_FAILED',
      });
    }
    for (const entry of result.data) {
      if (
        isRecord(entry) &&
        (entry.id === modelId || entry.model === modelId)
      ) {
        return entry;
      }
    }
    const next = typeof result.nextCursor === 'string' ? result.nextCursor : null;
    if (next === null || seen.has(next)) {
      return null;
    }
    seen.add(next);
    cursor = next;
  }
}

async function startThread(
  rpc: CodexRpc,
  cwd: string,
  provider: string,
  model: string,
  effort: string,
  signal: AbortSignal,
): Promise<ThreadStartResult> {
  const result = await rpc.request(
    'thread/start',
    {
      model,
      modelProvider: provider,
      cwd,
      approvalPolicy: 'never',
      sandbox: 'read-only',
      ephemeral: false,
      allowProviderModelFallback: false,
      config: { model_reasoning_effort: effort },
    },
    signal,
  );
  if (!isRecord(result) || !isRecord(result.thread)) {
    throw new AdapterError({
      status: 'failed',
      code: 'THREAD_START_FAILED',
    });
  }
  if (result.model !== model || result.modelProvider !== provider) {
    throw new AdapterError({
      status: 'failed',
      code: 'ROUTE_MISMATCH',
    });
  }
  if (result.reasoningEffort !== effort) {
    throw new AdapterError({
      status: 'failed',
      code: 'EFFORT_MISMATCH',
    });
  }
  let thread = result.thread;
  if (typeof thread.id !== 'string') {
    throw new AdapterError({
      status: 'failed',
      code: 'THREAD_START_FAILED',
    });
  }
  let path = typeof thread.path === 'string' ? thread.path : null;
  if (path === null) {
    const read = await rpc.request(
      'thread/read',
      { threadId: thread.id, includeTurns: false },
      signal,
    );
    if (isRecord(read) && isRecord(read.thread)) {
      thread = read.thread;
      path = typeof thread.path === 'string' ? thread.path : null;
    }
  }
  const threadId = thread.id;
  if (typeof threadId !== 'string') {
    throw new AdapterError({
      status: 'failed',
      code: 'THREAD_START_FAILED',
    });
  }
  return {
    thread: { id: threadId, path },
    model: result.model,
    modelProvider: result.modelProvider,
    reasoningEffort:
      typeof result.reasoningEffort === 'string' ? result.reasoningEffort : null,
  };
}

async function createCodexHome(home: string, template: string): Promise<void> {
  await mkdir(home, { recursive: true });
  for (const name of CODEX_HOME_FILES) {
    try {
      await copyFile(join(template, name), join(home, name));
      if (name === 'auth.json') {
        await chmod(join(home, name), 0o600);
      }
    } catch (error) {
      if (!isNotFound(error)) {
        throw new AdapterError({
          status: 'failed',
          code: 'CODEX_HOME_FAILED',
        });
      }
    }
  }
}

async function fileSize(path: string): Promise<number> {
  try {
    const info = await stat(path);
    return info.size;
  } catch (error) {
    if (isNotFound(error)) {
      return 0;
    }
    throw error;
  }
}

function turnIdOf(event: CodexEvent): string | null {
  if (isRecord(event.params.turn) && typeof event.params.turn.id === 'string') {
    return event.params.turn.id;
  }
  return typeof event.params.turnId === 'string' ? event.params.turnId : null;
}

function turnIdOfResponse(value: unknown): string | null {
  return isRecord(value) &&
    isRecord(value.turn) &&
    typeof value.turn.id === 'string'
    ? value.turn.id
    : null;
}

function turnAgentMessages(event: CodexEvent): string[] {
  if (!isRecord(event.params.turn) || !Array.isArray(event.params.turn.items)) {
    return [];
  }
  return event.params.turn.items
    .filter(
      (item): item is RpcRecord =>
        isRecord(item) &&
        item.type === 'agentMessage' &&
        typeof item.text === 'string',
    )
    .map((item) => item.text as string);
}

function turnStatus(event: CodexEvent): string | null {
  return isRecord(event.params.turn) &&
    typeof event.params.turn.status === 'string'
    ? event.params.turn.status
    : null;
}

function rawUsageForResponse(
  events: readonly RpcRecord[],
  responseId: string,
): Omit<Usage, 'evidence'> | null {
  for (const event of events) {
    if (event.responseId !== responseId) {
      continue;
    }
    const usage = event.usage;
    if (!isRecord(usage)) {
      continue;
    }
    const inputTotal = finiteNumber(usage.inputTokens);
    if (inputTotal === null) {
      continue;
    }
    return {
      inputTotal,
      cacheRead: finiteNumber(usage.cachedInputTokens),
      cacheWrite: finiteNumber(usage.cacheWriteInputTokens),
      output: finiteNumber(usage.outputTokens),
    };
  }
  return null;
}

function usageFromTokenUsage(
  tokenUsage: RpcRecord | null,
): Omit<Usage, 'evidence'> | null {
  if (tokenUsage === null) {
    return null;
  }
  const inputTotal = finiteNumber(tokenUsage.inputTokens);
  if (inputTotal === null) {
    return null;
  }
  return {
    inputTotal,
    cacheRead: finiteNumber(tokenUsage.cachedInputTokens),
    cacheWrite: finiteNumber(tokenUsage.cacheWriteInputTokens),
    output: finiteNumber(tokenUsage.outputTokens),
  };
}

function usageFromTraceCall(
  call: TraceInferenceCall,
): Omit<Usage, 'evidence'> | null {
  const usage = call.usage;
  if (usage === undefined || usage === null) {
    return null;
  }
  return {
    inputTotal: usage.input_tokens,
    cacheRead: finiteNumber(usage.cached_input_tokens),
    cacheWrite: finiteNumber(usage.cache_write_input_tokens),
    output: finiteNumber(usage.output_tokens),
  };
}

function messagesFromConversationItems(
  items: readonly TraceConversationItem[],
): HistoryMessage[] {
  const messages: HistoryMessage[] = [];
  for (const item of items) {
    if (item.role !== 'user' && item.role !== 'assistant') {
      continue;
    }
    if (item.kind !== undefined && item.kind !== 'message') {
      continue;
    }
    const parts = item.body?.parts;
    if (!Array.isArray(parts)) {
      continue;
    }
    let text = '';
    for (const part of parts) {
      if (
        (part.type === 'text' || part.type === 'summary') &&
        typeof part.text === 'string'
      ) {
        text += part.text;
      }
    }
    messages.push({ role: item.role, text });
  }
  return messages;
}

type HistoryMessageWithId = HistoryMessage & { nativeId: string | null };

function messageItemsFromUnknown(value: unknown): HistoryMessage[] {
  return messageItemsFromUnknownWithIds(value).map(({ role, text }) => ({
    role,
    text,
  }));
}

function messageItemsFromUnknownWithIds(
  value: unknown,
): HistoryMessageWithId[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const messages: HistoryMessageWithId[] = [];
  for (const item of value) {
    if (!isRecord(item)) {
      continue;
    }
    const role = item.role;
    if (role !== 'user' && role !== 'assistant') {
      continue;
    }
    const content = item.content;
    let text = '';
    if (typeof content === 'string') {
      text = content;
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (
          isRecord(part) &&
          (part.type === 'input_text' ||
            part.type === 'output_text' ||
            part.type === 'text') &&
          typeof part.text === 'string'
        ) {
          text += part.text;
        }
      }
    } else {
      continue;
    }
    messages.push({
      role,
      text,
      nativeId: typeof item.id === 'string' ? item.id : null,
    });
  }
  return messages;
}

function extractPrompt(value: RpcRecord | null): string | null {
  if (value === null) {
    return null;
  }
  const messages = messageItemsFromUnknown(value.input ?? value.messages);
  if (messages.length > 0) {
    const last = messages.at(-1);
    if (last?.role === 'user') {
      return last.text;
    }
  }
  const input = Array.isArray(value.input) ? value.input : [];
  for (let index = input.length - 1; index >= 0; index -= 1) {
    const item = input[index];
    if (
      isRecord(item) &&
      item.type === 'text' &&
      typeof item.text === 'string'
    ) {
      return item.text;
    }
  }
  return null;
}

function extractEffort(value: RpcRecord | null): string | null {
  if (value === null) {
    return null;
  }
  if (isRecord(value.reasoning)) {
    const effort = value.reasoning.effort;
    if (typeof effort === 'string') {
      return effort;
    }
  }
  if (typeof value.reasoning_effort === 'string') {
    return value.reasoning_effort;
  }
  const input = Array.isArray(value.input) ? value.input : [];
  for (const item of input) {
    if (
      isRecord(item) &&
      item.type === 'configuration_update' &&
      isRecord(item.reasoning) &&
      typeof item.reasoning.effort === 'string'
    ) {
      return item.reasoning.effort;
    }
  }
  return null;
}

function hasCompactionTrigger(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(hasCompactionTrigger);
  }
  if (!isRecord(value)) {
    return false;
  }
  if (value.type === 'compaction_trigger') {
    return true;
  }
  return Object.values(value).some(hasCompactionTrigger);
}

function collectOpaqueCompactionItems(
  value: unknown,
): Array<{ id: string | null; value: string }> {
  const items: Array<{ id: string | null; value: string }> = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    if (!isRecord(node)) return;
    if (
      node.type === 'compaction' &&
      typeof node.encrypted_content === 'string' &&
      node.encrypted_content.length > 0
    ) {
      items.push({
        id: typeof node.id === 'string' ? node.id : null,
        value: node.encrypted_content,
      });
    }
    for (const child of Object.values(node)) visit(child);
  };
  visit(value);
  return items;
}

function findLastIndex<T>(
  values: readonly T[],
  predicate: (value: T) => boolean,
): number {
  for (let index = values.length - 1; index >= 0; index -= 1) {
    const value = values[index];
    if (value !== undefined && predicate(value)) {
      return index;
    }
  }
  return -1;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new AdapterError({ status: 'failed', code: 'ABORTED' }));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function isAborted(error: unknown): boolean {
  return (
    error instanceof AdapterError &&
    (error.code === 'ABORTED' || error.code === 'TIMEOUT')
  );
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}
