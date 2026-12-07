import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { randomBytes } from 'node:crypto';
import { zstdCompressSync } from 'node:zlib';

import {
  CodexTraceBundle,
  findTraceBundle,
  type TraceRawPayloadRef,
  type TraceState,
} from '../src/adapters/codex-trace.ts';
import { AdapterError } from '../src/protocol.ts';

function record(id: string, body: Buffer): Buffer {
  const idBytes = Buffer.from(id, 'utf8');
  const header = Buffer.alloc(10);
  header.writeUInt16LE(idBytes.length, 0);
  header.writeBigUInt64LE(BigInt(body.length), 2);
  return Buffer.concat([header, idBytes, body]);
}

async function writeShard(root: string, number: number, body: Buffer): Promise<void> {
  await mkdir(join(root, 'payloads'), { recursive: true });
  await writeFile(
    join(root, 'payloads', `${String(number).padStart(6, '0')}.zst`),
    zstdCompressSync(body),
  );
}

async function writeState(root: string, state: TraceState): Promise<void> {
  await writeFile(join(root, 'state.json'), JSON.stringify(state));
}

test('reads complete shard records and interleaved payload parts', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'codex-trace-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'payloads'), { recursive: true });
  await writeShard(root, 0, record('parent', Buffer.from(JSON.stringify(['A', 'C']))));
  await writeShard(root, 1, record('child', Buffer.from('B')));
  await writeShard(root, 2, record('json', Buffer.from('{"ok":true}')));

  const child: TraceRawPayloadRef = {
    raw_payload_id: 'child',
    shard: 1,
    capture: { status: 'complete' },
    parts: [],
  };
  const state: TraceState = {
    schema_version: 3,
    raw_payloads: {
      parent: {
        raw_payload_id: 'parent',
        shard: 0,
        capture: { status: 'complete' },
        parts: [child],
      },
      child,
      json: {
        raw_payload_id: 'json',
        shard: 2,
        capture: { status: 'complete' },
        parts: [],
      },
    },
  };
  await writeState(root, state);
  const bundle = new CodexTraceBundle(root);
  const loaded = await bundle.readState();
  assert.equal((await bundle.readPayload(loaded, 'parent')).toString(), 'ABC');
  assert.deepEqual(await bundle.readJsonPayload(loaded, 'json'), { ok: true });
});

test('rejects an incomplete shard record by its declared length', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'codex-trace-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'payloads'), { recursive: true });
  const body = randomBytes(200_000);
  const compressed = zstdCompressSync(record('large', body));
  await writeFile(
    join(root, 'payloads', '000000.zst'),
    compressed.subarray(0, Math.floor(compressed.length * 0.75)),
  );
  const state: TraceState = {
    schema_version: 3,
    raw_payloads: {
      large: {
        raw_payload_id: 'large',
        shard: 0,
        capture: { status: 'complete' },
        parts: [],
      },
    },
  };
  await writeState(root, state);
  const bundle = new CodexTraceBundle(root);
  const loaded = await bundle.readState();

  await assert.rejects(
    bundle.readPayload(loaded, 'large'),
    (error: unknown) =>
      error instanceof AdapterError &&
      error.status === 'missing' &&
      error.code === 'TRACE_PAYLOAD_MISSING',
  );
});

test('discovers a trace bundle by root thread id', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'codex-trace-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const bundle = join(root, 'trace-bundle');
  await mkdir(bundle, { recursive: true });
  await writeFile(
    join(bundle, 'manifest.json'),
    JSON.stringify({ schema_version: 3, root_thread_id: 'thread-1' }),
  );
  await writeFile(join(bundle, 'state.json'), '{"schema_version":3}');

  const found = await findTraceBundle(
    root,
    'thread-1',
    new AbortController().signal,
  );
  assert.equal(found, bundle);
});
