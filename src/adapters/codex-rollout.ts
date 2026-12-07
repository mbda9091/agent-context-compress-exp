import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import { AdapterError } from '../protocol.ts';
import type {
  HistoryMessage,
  ImportedMessage,
  SampleMessage,
} from '../protocol.ts';

export const MAX_INJECT_ITEMS = 128;
export const MAX_INJECT_BYTES = 256 * 1024;

const HOST_CONTENT_ITEM_KINDS = new Set([
  'agents_md.instructions',
  'environments.environment_context',
]);

export type CodexHistoryItem = {
  type: 'message';
  id: string;
  role: 'user' | 'assistant';
  content: Array<{ type: 'input_text' | 'output_text'; text: string }>;
};

export type RolloutRead = {
  messages: HistoryMessage[];
  nativeIds: Array<string | null>;
  hostNativeIds: string[];
  nextOffset: number;
};

export function toResponsesItem(
  message: SampleMessage,
  id: string,
): CodexHistoryItem {
  return {
    type: 'message',
    id,
    role: message.role,
    content: [
      {
        type: message.role === 'user' ? 'input_text' : 'output_text',
        text: message.text,
      },
    ],
  };
}

/**
 * Split at the earlier of a 128-item or ~256 KiB boundary. An oversized single
 * item is allowed to occupy its own batch.
 */
export function batchHistoryItems(
  items: readonly CodexHistoryItem[],
  maxItems = MAX_INJECT_ITEMS,
  maxBytes = MAX_INJECT_BYTES,
): CodexHistoryItem[][] {
  const batches: CodexHistoryItem[][] = [];
  let batch: CodexHistoryItem[] = [];
  let bytes = 0;

  const flush = (): void => {
    if (batch.length > 0) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
  };

  for (const item of items) {
    const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8');
    const candidateBytes = bytes + (batch.length > 0 ? 1 : 0) + itemBytes;
    if (
      batch.length > 0 &&
      (batch.length >= maxItems || candidateBytes > maxBytes)
    ) {
      flush();
    }
    bytes += (batch.length > 0 ? 1 : 0) + itemBytes;
    batch.push(item);
    if (batch.length >= maxItems || bytes >= maxBytes) {
      flush();
    }
  }
  flush();
  return batches;
}

export function hashHistory(messages: readonly HistoryMessage[]): string {
  const hash = createHash('sha256');
  for (const message of messages) {
    hash.update(
      JSON.stringify({ role: message.role, text: message.text }) + '\n',
      'utf8',
    );
  }
  return hash.digest('hex');
}

export function selectImportedRead(
  read: RolloutRead,
  expected: readonly HistoryMessage[],
  nativeIds: readonly string[],
): RolloutRead {
  if (nativeIds.length === expected.length) {
    const positions = new Map<string, number>();
    for (let index = 0; index < read.nativeIds.length; index += 1) {
      const id = read.nativeIds[index];
      if (id !== null && id !== undefined && !positions.has(id)) {
        positions.set(id, index);
      }
    }
    const selected: RolloutRead = {
      messages: [],
      nativeIds: [],
      hostNativeIds: [...read.hostNativeIds],
      nextOffset: read.nextOffset,
    };
    let previous = -1;
    for (const id of nativeIds) {
      const position = positions.get(id);
      if (position === undefined || position <= previous) {
        selected.messages = [];
        selected.nativeIds = [];
        break;
      }
      const message = read.messages[position];
      const nativeId = read.nativeIds[position];
      if (message === undefined || nativeId === undefined) {
        selected.messages = [];
        selected.nativeIds = [];
        break;
      }
      selected.messages.push(message);
      selected.nativeIds.push(nativeId);
      previous = position;
    }
    if (selected.messages.length === expected.length) {
      return selected;
    }
  }

  const limit = read.messages.length - expected.length;
  for (let start = 0; start <= limit; start += 1) {
    let matches = true;
    for (let index = 0; index < expected.length; index += 1) {
      const actual = read.messages[start + index];
      const wanted = expected[index];
      if (
        actual === undefined ||
        wanted === undefined ||
        actual.role !== wanted.role ||
        actual.text !== wanted.text
      ) {
        matches = false;
        break;
      }
    }
    if (matches) {
      return {
        messages: read.messages.slice(start, start + expected.length),
        nativeIds: read.nativeIds.slice(start, start + expected.length),
        hostNativeIds: [...read.hostNativeIds],
        nextOffset: read.nextOffset,
      };
    }
  }
  return {
    messages: [],
    nativeIds: [],
    hostNativeIds: [...read.hostNativeIds],
    nextOffset: read.nextOffset,
  };
}

export function mapImportedMessages(
  expected: readonly SampleMessage[],
  read: RolloutRead,
  injectedIds: readonly string[],
): ImportedMessage[] {
  if (read.messages.length !== expected.length) {
    throw new AdapterError({
      status: 'missing',
      code: 'READBACK_MISSING',
    });
  }
  return expected.map((message, index) => {
    const actual = read.messages[index];
    if (actual === undefined) {
      throw new AdapterError({
        status: 'missing',
        code: 'READBACK_MISSING',
      });
    }
    const nativeId = read.nativeIds[index] ?? injectedIds[index];
    if (nativeId === undefined || nativeId.length === 0) {
      throw new AdapterError({
        status: 'missing',
        code: 'READBACK_MISSING',
      });
    }
    return {
      sampleMessage: message.sampleMessage,
      nativeId,
    };
  });
}

/**
 * Read only response_item message records after the supplied rollout byte
 * offset. Adjacent messages with the same role remain distinct records.
 */
export async function readRolloutMessages(
  path: string,
  startOffset: number,
): Promise<RolloutRead> {
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch {
    throw new AdapterError({
      status: 'missing',
      code: 'READBACK_MISSING',
    });
  }
  if (startOffset > bytes.length) {
    throw new AdapterError({
      status: 'missing',
      code: 'ROLLOUT_OFFSET_INVALID',
    });
  }
  if (startOffset === bytes.length) {
    return {
      messages: [],
      nativeIds: [],
      hostNativeIds: [],
      nextOffset: startOffset,
    };
  }

  const text = bytes.subarray(startOffset).toString('utf8');
  const rawLines = text.split('\n');
  if (rawLines.at(-1) === '') {
    rawLines.pop();
  } else {
    // A live writer may have flushed only part of the last line.
    rawLines.pop();
  }

  const messages: HistoryMessage[] = [];
  const nativeIds: Array<string | null> = [];
  const hostNativeIds: string[] = [];
  let consumed = startOffset;
  for (const rawLine of rawLines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    consumed += Buffer.byteLength(rawLine, 'utf8') + 1;
    if (line.length === 0) {
      continue;
    }
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new AdapterError({
        status: 'missing',
        code: 'ROLLOUT_READ_FAILED',
      });
    }
    const item = extractRolloutMessage(value);
    if (item !== null) {
      if (item.nativeId !== null && item.host) {
        hostNativeIds.push(item.nativeId);
      }
      if (item.role === 'user' || item.role === 'assistant') {
        messages.push({ role: item.role, text: item.text });
        nativeIds.push(item.nativeId);
      }
    }
  }
  return { messages, nativeIds, hostNativeIds, nextOffset: consumed };
}

function extractRolloutMessage(
  value: unknown,
): {
  role: string;
  text: string;
  nativeId: string | null;
  host: boolean;
} | null {
  if (!isRecord(value) || value.type !== 'response_item' || !isRecord(value.payload)) {
    return null;
  }
  const item = value.payload;
  if (item.type !== 'message' || typeof item.role !== 'string') {
    return null;
  }
  if (!Array.isArray(item.content)) {
    return null;
  }
  let text = '';
  for (const part of item.content) {
    if (!isRecord(part)) {
      continue;
    }
    if (
      (part.type === 'input_text' || part.type === 'output_text') &&
      typeof part.text === 'string'
    ) {
      text += part.text;
    }
  }
  const metadata = item.internal_chat_message_metadata_passthrough;
  const kinds =
    isRecord(metadata) && Array.isArray(metadata.content_item_kinds)
      ? metadata.content_item_kinds.filter(
          (kind): kind is string => typeof kind === 'string',
        )
      : [];
  return {
    role: item.role,
    text,
    nativeId: typeof item.id === 'string' ? item.id : null,
    host:
      kinds.length > 0 &&
      kinds.every((kind) => HOST_CONTENT_ITEM_KINDS.has(kind)),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
