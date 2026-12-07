import { spawn } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

import { AdapterError } from '../protocol.ts';

const TRACE_SCHEMA_VERSION = 3;
const SHARD_HEADER_BYTES = 10;
const TRACE_DISCOVERY_ATTEMPTS = 20;
const TRACE_DISCOVERY_DELAY_MS = 25;

export type TraceUsage = {
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_input_tokens?: number;
  output_tokens: number;
  reasoning_output_tokens?: number;
};

export type TraceRawPayloadRef = {
  raw_payload_id: string;
  kind?: string;
  shard?: number | null;
  capture?: {
    status?: 'complete' | 'truncated' | 'omitted';
    original_bytes?: number;
    retained_bytes?: number;
  };
  parts?: TraceRawPayloadRef[];
};

export type TraceExecution = {
  status?: string;
  started_seq?: number;
};

export type TraceConversationPart = {
  type?: string;
  text?: string;
  value?: string;
  label?: string;
};

export type TraceConversationItem = {
  item_id: string;
  responses_item_id?: string | null;
  thread_id: string;
  codex_turn_id?: string | null;
  role?: string;
  kind?: string;
  body?: { parts?: TraceConversationPart[] };
};

export type TraceInferenceCall = {
  inference_call_id: string;
  thread_id: string;
  codex_turn_id: string;
  execution?: TraceExecution;
  model?: string;
  provider_name?: string;
  response_id?: string | null;
  request_item_ids?: string[];
  response_item_ids?: string[];
  usage?: TraceUsage | null;
  raw_request_payload_id?: string;
  prepared_prompt_payload_id?: string;
  raw_response_payload_id?: string | null;
};

export type TraceCompaction = {
  compaction_id: string;
  thread_id: string;
  codex_turn_id: string;
  installed_at_unix_ms?: number;
  marker_item_id?: string;
  request_ids?: string[];
  input_item_ids?: string[];
  replacement_item_ids?: string[];
};

export type TraceCompactionRequest = {
  compaction_request_id: string;
  compaction_id: string;
  thread_id: string;
  codex_turn_id: string;
  execution?: TraceExecution;
  model?: string;
  provider_name?: string;
  raw_request_payload_id?: string;
  raw_response_payload_id?: string | null;
};

export type TraceState = {
  schema_version: number;
  root_thread_id?: string;
  raw_payloads?: Record<string, TraceRawPayloadRef>;
  inference_calls?: Record<string, TraceInferenceCall>;
  compaction_requests?: Record<string, TraceCompactionRequest>;
  compactions?: Record<string, TraceCompaction>;
  conversation_items?: Record<string, TraceConversationItem>;
  tool_calls?: Record<
    string,
    {
      thread_id?: string;
      started_by_codex_turn_id?: string | null;
    }
  >;
  codex_turns?: Record<string, unknown>;
  threads?: Record<string, unknown>;
};

export type TraceBundleManifest = {
  schema_version?: number;
  trace_id?: string;
  rollout_id?: string;
  root_thread_id?: string;
};

/**
 * Reader for reduced trace state and its zstd shard payload index. Raw bodies
 * stay inside this class and are only exposed to the adapter for validation.
 */
export class CodexTraceBundle {
  readonly path: string;
  private readonly shards = new Map<number, Buffer>();

  constructor(path: string) {
    this.path = path;
  }

  async readState(): Promise<TraceState> {
    const statePath = join(this.path, 'state.json');
    let text: string;
    try {
      text = await readFile(statePath, 'utf8');
    } catch {
      throw new AdapterError({
        status: 'missing',
        code: 'TRACE_STATE_MISSING',
      });
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      throw new AdapterError({
        status: 'missing',
        code: 'TRACE_STATE_INVALID',
      });
    }
    if (!isRecord(value) || value.schema_version !== TRACE_SCHEMA_VERSION) {
      throw new AdapterError({
        status: 'missing',
        code: 'TRACE_SCHEMA_UNSUPPORTED',
      });
    }
    return value as TraceState;
  }

  async readPayload(
    state: TraceState,
    refOrId: TraceRawPayloadRef | string,
  ): Promise<Buffer> {
    const ref =
      typeof refOrId === 'string'
        ? state.raw_payloads?.[refOrId]
        : refOrId;
    if (ref === undefined) {
      throw new AdapterError({
        status: 'missing',
        code: 'TRACE_PAYLOAD_MISSING',
      });
    }
    return this.readRef(ref);
  }

  async readJsonPayload(
    state: TraceState,
    refOrId: TraceRawPayloadRef | string,
  ): Promise<unknown> {
    const bytes = await this.readPayload(state, refOrId);
    try {
      return JSON.parse(bytes.toString('utf8'));
    } catch {
      throw new AdapterError({
        status: 'missing',
        code: 'TRACE_PAYLOAD_INVALID',
      });
    }
  }

  private async readRef(ref: TraceRawPayloadRef): Promise<Buffer> {
    const capture = ref.capture?.status ?? 'complete';
    if (capture !== 'complete') {
      throw new AdapterError({
        status: 'missing',
        code: capture === 'omitted' ? 'TRACE_PAYLOAD_OMITTED' : 'TRACE_PAYLOAD_TRUNCATED',
      });
    }
    const shard = ref.shard;
    if (typeof shard !== 'number' || !Number.isInteger(shard) || shard < 0) {
      throw new AdapterError({
        status: 'missing',
        code: 'TRACE_PAYLOAD_MISSING',
      });
    }
    const record = await this.readRecord(shard, ref.raw_payload_id);
    const parts = ref.parts ?? [];
    if (parts.length === 0) {
      return record;
    }
    let fragments: unknown;
    try {
      fragments = JSON.parse(record.toString('utf8'));
    } catch {
      throw new AdapterError({
        status: 'missing',
        code: 'TRACE_PAYLOAD_INVALID',
      });
    }
    if (
      !Array.isArray(fragments) ||
      fragments.length !== parts.length + 1 ||
      !fragments.every((fragment) => typeof fragment === 'string')
    ) {
      throw new AdapterError({
        status: 'missing',
        code: 'TRACE_PAYLOAD_INVALID',
      });
    }
    const textFragments = fragments as string[];
    const chunks: Buffer[] = [Buffer.from(textFragments[0] ?? '', 'utf8')];
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index];
      if (part === undefined) {
        throw new AdapterError({
          status: 'missing',
          code: 'TRACE_PAYLOAD_INVALID',
        });
      }
      chunks.push(await this.readRef(part));
      chunks.push(Buffer.from(textFragments[index + 1] ?? '', 'utf8'));
    }
    return Buffer.concat(chunks);
  }

  private async readRecord(shard: number, id: string): Promise<Buffer> {
    let bytes = this.shards.get(shard);
    if (bytes === undefined) {
      const path = join(this.path, 'payloads', `${String(shard).padStart(6, '0')}.zst`);
      let compressed: Buffer;
      try {
        compressed = await readFile(path);
      } catch {
        throw new AdapterError({
          status: 'missing',
          code: 'TRACE_SHARD_MISSING',
        });
      }
      try {
        // A live writer may have flushed complete records without a frame footer.
        // Node's zstd decoder returns the readable prefix in that case.
        bytes = zstdDecompressSync(compressed);
      } catch {
        throw new AdapterError({
          status: 'missing',
          code: 'TRACE_SHARD_INVALID',
        });
      }
      this.shards.set(shard, bytes);
    }

    let offset = 0;
    while (offset + SHARD_HEADER_BYTES <= bytes.length) {
      const idLength = bytes.readUInt16LE(offset);
      const bodyLength = Number(bytes.readBigUInt64LE(offset + 2));
      const idStart = offset + SHARD_HEADER_BYTES;
      const bodyStart = idStart + idLength;
      const end = bodyStart + bodyLength;
      if (!Number.isSafeInteger(bodyLength) || bodyLength < 0 || end > bytes.length) {
        break;
      }
      const recordId = bytes.subarray(idStart, bodyStart).toString('utf8');
      if (recordId === id) {
        return bytes.subarray(bodyStart, end);
      }
      offset = end;
    }
    throw new AdapterError({
      status: 'missing',
      code: 'TRACE_PAYLOAD_MISSING',
    });
  }
}

export async function findTraceBundle(
  root: string,
  threadId: string,
  signal: AbortSignal,
): Promise<string | null> {
  for (let attempt = 0; attempt < TRACE_DISCOVERY_ATTEMPTS; attempt += 1) {
    if (signal.aborted) {
      throw new AdapterError({ status: 'failed', code: 'ABORTED' });
    }
    const candidates = await traceCandidates(root);
    for (const candidate of candidates) {
      const manifest = await readManifest(candidate);
      if (manifest?.root_thread_id === threadId) {
        return candidate;
      }
    }
    if (attempt + 1 < TRACE_DISCOVERY_ATTEMPTS) {
      await delay(TRACE_DISCOVERY_DELAY_MS, signal);
    }
  }
  return null;
}

export async function reduceTraceBundle(
  executable: string,
  bundle: string,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<void> {
  if (signal.aborted) {
    throw new AdapterError({ status: 'failed', code: 'ABORTED' });
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn(executable, ['debug', 'trace-reduce', bundle], {
      cwd,
      env,
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      signal.removeEventListener('abort', onAbort);
      if (error === undefined) {
        resolve();
      } else {
        reject(error);
      }
    };
    const onAbort = (): void => {
      child.kill('SIGKILL');
      finish(new AdapterError({ status: 'failed', code: 'ABORTED' }));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    child.on('error', () => {
      finish(new AdapterError({
        status: 'missing',
        code: 'TRACE_REDUCE_FAILED',
      }));
    });
    child.on('exit', (code) => {
      if (code === 0) {
        finish();
      } else {
        finish(new AdapterError({
          status: 'missing',
          code: 'TRACE_REDUCE_FAILED',
        }));
      }
    });
  });
}

async function traceCandidates(root: string): Promise<string[]> {
  const result: string[] = [];
  if (await hasManifest(root)) {
    result.push(root);
  }
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return result;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      result.push(join(root, entry.name));
    }
  }
  return result;
}

async function hasManifest(path: string): Promise<boolean> {
  try {
    const bytes = await readFile(join(path, 'manifest.json'));
    return bytes.length > 0;
  } catch {
    return false;
  }
}

async function readManifest(path: string): Promise<TraceBundleManifest | null> {
  try {
    const text = await readFile(join(path, 'manifest.json'), 'utf8');
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? (value as TraceBundleManifest) : null;
  } catch {
    return null;
  }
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

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
