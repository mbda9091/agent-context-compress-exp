import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';

import {
  createCodexAdapter,
  type CodexAdapterOptions,
} from '../src/adapters/codex.ts';
import {
  batchHistoryItems,
  hashHistory,
  readRolloutMessages,
  toResponsesItem,
} from '../src/adapters/codex-rollout.ts';
import { AdapterError } from '../src/protocol.ts';
import type { SampleMessage, Session } from '../src/protocol.ts';

const FAKE_CODEX = fileURLToPath(new URL('./fixtures/fake-codex', import.meta.url));

type Fixture = {
  root: string;
  homeTemplate: string;
  logPath: string;
  options: CodexAdapterOptions;
};

async function makeFixture(t: TestContext): Promise<Fixture> {
  await chmod(FAKE_CODEX, 0o755);
  const root = await mkdtemp(join(tmpdir(), 'codex-adapter-'));
  t.after(async () => {
    delete process.env.FAKE_CODEX_LOG;
    delete process.env.FAKE_CODEX_MODEL;
    delete process.env.FAKE_CODEX_EFFORT;
    delete process.env.FAKE_CODEX_PROVIDER;
    delete process.env.FAKE_CODEX_TRACE_BROKEN;
    delete process.env.FAKE_CODEX_TURN_DELAY_MS;
    delete process.env.FAKE_CODEX_PREVIOUS;
    delete process.env.FAKE_CODEX_FIRST_FAIL;
    delete process.env.FAKE_CODEX_REROUTE;
    delete process.env.FAKE_CODEX_EXTRA_COMPACT;
    delete process.env.FAKE_CODEX_EXTRA_CONTEXT;
    delete process.env.FAKE_CODEX_PROVIDER_DISPLAY;
    delete process.env.FAKE_CODEX_TRACE_PROVIDER;
    delete process.env.FAKE_CODEX_STRING_IDS;
    delete process.env.FAKE_CODEX_SERVER_REQUEST;
    delete process.env.FAKE_CODEX_EXIT_AFTER_INIT;
    delete process.env.FAKE_CODEX_TOOL_CALL;
    delete process.env.FAKE_CODEX_RAW_NO_HISTORY;
    delete process.env.FAKE_CODEX_RAW_NO_EFFORT;
    await rm(root, { recursive: true, force: true });
  });
  const homeTemplate = join(root, 'home-template');
  await mkdir(homeTemplate, { recursive: true });
  await writeFile(join(homeTemplate, 'config.toml'), 'model_provider = "fake"\n');
  await writeFile(join(homeTemplate, 'auth.json'), '{"token":"secret"}\n');
  const logPath = join(root, 'fake.log');
  process.env.FAKE_CODEX_LOG = logPath;
  process.env.FAKE_CODEX_MODEL = 'model-x';
  process.env.FAKE_CODEX_EFFORT = 'high';
  process.env.FAKE_CODEX_PROVIDER = 'fake';
  return {
    root,
    homeTemplate,
    logPath,
    options: {
      executable: FAKE_CODEX,
      provider: 'fake',
      model: { id: 'model-x', effort: 'high' },
      homeTemplate,
    },
  };
}

async function openFixtureSession(
  fixture: Fixture,
  branch: 'empty' | 'before' | 'after',
): Promise<{ session: Session; signal: AbortSignal; evidenceDir: string }> {
  const cwd = join(fixture.root, 'work', branch, '1');
  const evidenceDir = join(fixture.root, 'evidence', 'codex-native', branch, '1');
  await mkdir(cwd, { recursive: true });
  await mkdir(evidenceDir, { recursive: true });
  const controller = new AbortController();
  const adapter = createCodexAdapter(fixture.options);
  const session = await adapter.openSession(
    { cwd, evidenceDir, branch },
    controller.signal,
  );
  return { session, signal: controller.signal, evidenceDir };
}

const MESSAGES: SampleMessage[] = [
  { sampleMessage: 1, role: 'user', text: 'alpha' },
  { sampleMessage: 2, role: 'assistant', text: 'beta' },
  { sampleMessage: 3, role: 'assistant', text: 'gamma' },
];

test('resolves Codex route from version and paginated model list', async (t) => {
  const fixture = await makeFixture(t);
  const adapter = createCodexAdapter(fixture.options);
  const resolved = await adapter.resolveRoute(new AbortController().signal);

  assert.equal(resolved.version, '0.174.0');
  assert.equal(resolved.route.provider, 'fake');
  assert.equal(resolved.route.model, 'model-x');
  assert.equal(resolved.route.effort, 'high');
  assert.equal(resolved.route.contextWindow, null);
  assert.equal(resolved.route.maxInputTokens, null);
  assert.equal(resolved.route.outputReserve, null);
});

test('imports adjacent same-role messages through ordered batches and maps IDs', async (t) => {
  const fixture = await makeFixture(t);
  const { session, signal } = await openFixtureSession(fixture, 'before');
  t.after(async () => session.close());

  const imported = await session.importHistory(MESSAGES, signal);
  assert.deepEqual(
    imported.map((entry) => entry.sampleMessage),
    [1, 2, 3],
  );
  assert.equal(new Set(imported.map((entry) => entry.nativeId)).size, 3);

  const read = await session.readHistory(signal);
  assert.deepEqual(
    read.messages.map((message) => [message.role, message.text]),
    [
      ['user', 'alpha'],
      ['assistant', 'beta'],
      ['assistant', 'gamma'],
    ],
  );
  assert.equal(isAbsolute(read.evidence.path), false);
  assert.match(read.evidence.path, /^evidence\/codex-native\/before\/1\//);

  const log = await readFile(fixture.logPath, 'utf8');
  const batches = log
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => entry.type === 'inject');
  assert.equal(batches.length, 1);
  assert.equal(batches[0]?.count, 3);
  await session.close();
  await session.close();
  await stat(join(fixture.root, read.evidence.path));
});

test('ignores developer and environment records written after import starts', async (t) => {
  const fixture = await makeFixture(t);
  process.env.FAKE_CODEX_EXTRA_CONTEXT = '1';
  const { session, signal } = await openFixtureSession(fixture, 'before');
  t.after(async () => {
    delete process.env.FAKE_CODEX_EXTRA_CONTEXT;
    await session.close();
  });

  const imported = await session.importHistory(MESSAGES, signal);
  assert.deepEqual(
    imported.map((entry) => entry.sampleMessage),
    [1, 2, 3],
  );
  const read = await session.readHistory(signal);
  assert.deepEqual(
    read.messages.map((message) => [message.role, message.text]),
    [
      ['user', 'alpha'],
      ['assistant', 'beta'],
      ['assistant', 'gamma'],
    ],
  );
});

test('maps provider display names and applies verified configured caps', async (t) => {
  const fixture = await makeFixture(t);
  process.env.FAKE_CODEX_PROVIDER_DISPLAY = 'Fake Responses';
  process.env.FAKE_CODEX_TRACE_PROVIDER = 'Fake Responses';
  const adapter = createCodexAdapter({
    ...fixture.options,
    maxInputTokens: 100_000,
    outputReserve: 32_000,
  });
  const cwd = join(fixture.root, 'work', 'before', '1');
  const evidenceDir = join(fixture.root, 'evidence', 'codex-native', 'before', '1');
  await mkdir(cwd, { recursive: true });
  await mkdir(evidenceDir, { recursive: true });
  const session = await adapter.openSession(
    { cwd, evidenceDir, branch: 'before' },
    new AbortController().signal,
  );
  t.after(async () => {
    delete process.env.FAKE_CODEX_PROVIDER_DISPLAY;
    delete process.env.FAKE_CODEX_TRACE_PROVIDER;
    await session.close();
  });

  const resolved = await adapter.resolveRoute(new AbortController().signal);
  assert.equal(resolved.route.maxInputTokens, 100_000);
  assert.equal(resolved.route.outputReserve, 32_000);
  await session.importHistory(MESSAGES, new AbortController().signal);
  const probe = await session.probe('Q01 question', new AbortController().signal);
  assert.equal(probe.actualRoute.provider, 'fake');
  assert.equal(probe.actualRoute.maxInputTokens, 100_000);
  assert.equal(probe.actualRoute.outputReserve, 32_000);
});

test('probes through an out-of-order turn notification and validates request evidence', async (t) => {
  const fixture = await makeFixture(t);
  const { session, signal } = await openFixtureSession(fixture, 'before');
  t.after(async () => session.close());

  await session.importHistory(MESSAGES, signal);
  const probe = await session.probe('Q01 question', signal);

  assert.equal(probe.finalText, '{"Q01":"A1","Q02":"A2"}');
  assert.equal(probe.usage?.inputTotal, 100);
  assert.equal(probe.usage?.cacheRead, 20);
  assert.equal(probe.usage?.output, 10);
  assert.equal(probe.actualRoute.provider, 'fake');
  assert.equal(probe.actualRoute.model, 'model-x');
  assert.equal(probe.actualRoute.effort, 'high');
  assert.equal(probe.actualRoute.contextWindow, 200_000);
  assert.equal(probe.requestCheck?.promptSha256, sha256('Q01 question'));
  assert.equal(probe.requestCheck?.historySha256, hashHistory(MESSAGES));
  assert.equal(probe.requestCheck?.checkpointId, null);
  assert.ok(probe.requestCheck?.evidence?.path.startsWith('evidence/'));
});

test('compacts through an opaque remote V2 checkpoint and probes it', async (t) => {
  const fixture = await makeFixture(t);
  const { session, signal } = await openFixtureSession(fixture, 'after');
  t.after(async () => session.close());

  await session.importHistory(MESSAGES, signal);
  const compaction = await session.compact(signal);
  assert.equal(compaction.kind, 'codex-remote-v2');
  assert.match(compaction.checkpointId, /^cp-/);
  assert.equal(compaction.retainedMessageIds, null);
  assert.equal(compaction.effort, null);
  assert.ok(compaction.evidence.length >= 2);

  const probe = await session.probe('Q01 question', signal);
  assert.equal(probe.requestCheck?.checkpointId, compaction.checkpointId);
  assert.equal(probe.finalText, '{"Q01":"A1","Q02":"A2"}');
  assert.equal(probe.usage?.inputTotal, 100);
});

test('returns missing request evidence when trace reduction is unavailable', async (t) => {
  const fixture = await makeFixture(t);
  const { session, signal } = await openFixtureSession(fixture, 'before');
  t.after(async () => {
    delete process.env.FAKE_CODEX_TRACE_BROKEN;
    await session.close();
  });

  await session.importHistory(MESSAGES, signal);
  process.env.FAKE_CODEX_TRACE_BROKEN = '1';
  const probe = await session.probe('Q01 question', signal);
  assert.equal(probe.requestCheck, null);
  assert.equal(probe.usage, null);
  assert.equal(probe.finalText, '{"Q01":"A1","Q02":"A2"}');
});

test('does not treat prepared input as a complete previous-response prefix', async (t) => {
  const fixture = await makeFixture(t);
  process.env.FAKE_CODEX_PREVIOUS = '1';
  const { session, signal } = await openFixtureSession(fixture, 'before');
  t.after(async () => {
    delete process.env.FAKE_CODEX_PREVIOUS;
    await session.close();
  });

  await session.importHistory(MESSAGES, signal);
  const probe = await session.probe('Q01 question', signal);
  assert.equal(probe.requestCheck?.historySha256, null);
  assert.equal(probe.requestCheck?.checkpointId, null);
  assert.equal(probe.requestCheck?.promptSha256, sha256('Q01 question'));
});

test('reports missing compaction evidence when trace reduction is unavailable', async (t) => {
  const fixture = await makeFixture(t);
  const { session, signal } = await openFixtureSession(fixture, 'after');
  t.after(async () => {
    delete process.env.FAKE_CODEX_TRACE_BROKEN;
    await session.close();
  });

  await session.importHistory(MESSAGES, signal);
  process.env.FAKE_CODEX_TRACE_BROKEN = '1';
  await assert.rejects(
    session.compact(signal),
    (error: unknown) =>
      error instanceof AdapterError &&
      error.status === 'missing' &&
      error.code === 'COMPACTION_EVIDENCE_MISSING',
  );
});

test('aborts an active turn and sends turn/interrupt', async (t) => {
  const fixture = await makeFixture(t);
  process.env.FAKE_CODEX_TURN_DELAY_MS = '200';
  const { session, signal } = await openFixtureSession(fixture, 'before');
  t.after(async () => {
    delete process.env.FAKE_CODEX_TURN_DELAY_MS;
    await session.close();
  });
  await session.importHistory(MESSAGES, signal);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 40);

  await assert.rejects(
    session.probe('Q01 question', controller.signal),
    (error: unknown) =>
      error instanceof AdapterError && error.code === 'ABORTED',
  );
  await new Promise((resolve) => setTimeout(resolve, 60));
  const log = await readFile(fixture.logPath, 'utf8');
  assert.match(log, /"type":"turn\/interrupt"/);
});

test('does not use prepared history when raw input omits it', async (t) => {
  const fixture = await makeFixture(t);
  process.env.FAKE_CODEX_RAW_NO_HISTORY = '1';
  const { session, signal } = await openFixtureSession(fixture, 'before');
  t.after(async () => {
    delete process.env.FAKE_CODEX_RAW_NO_HISTORY;
    await session.close();
  });

  await session.importHistory(MESSAGES, signal);
  const probe = await session.probe('Q01 question', signal);
  assert.equal(probe.requestCheck?.historySha256, hashHistory([]));
  assert.equal(probe.actualRoute.effort, 'high');
  assert.equal(probe.usage?.inputTotal, 100);
});

test('does not use prepared effort when raw request omits it', async (t) => {
  const fixture = await makeFixture(t);
  process.env.FAKE_CODEX_RAW_NO_EFFORT = '1';
  const { session, signal } = await openFixtureSession(fixture, 'before');
  t.after(async () => {
    delete process.env.FAKE_CODEX_RAW_NO_EFFORT;
    await session.close();
  });

  await session.importHistory(MESSAGES, signal);
  const probe = await session.probe('Q01 question', signal);
  assert.equal(probe.requestCheck, null);
  assert.equal(probe.actualRoute.effort, null);
  assert.equal(probe.usage?.inputTotal, 100);
});

test('reports failed first request, reroute, extra compaction, and tool calls', async (t) => {
  const fixture = await makeFixture(t);
  const cases = [
    { env: 'FAKE_CODEX_FIRST_FAIL', code: 'FIRST_REQUEST_FAILED' },
    { env: 'FAKE_CODEX_REROUTE', code: 'ROUTE_MISMATCH' },
    { env: 'FAKE_CODEX_EXTRA_COMPACT', code: 'EXTRA_COMPACTION' },
    { env: 'FAKE_CODEX_TOOL_CALL', code: 'UNEXPECTED_TOOL_CALL' },
  ] as const;

  for (const testCase of cases) {
    process.env[testCase.env] = '1';
    const { session, signal } = await openFixtureSession(fixture, 'before');
    try {
      await session.importHistory(MESSAGES, signal);
      await assert.rejects(
        session.probe('Q01 question', signal),
        (error: unknown) =>
          error instanceof AdapterError &&
          error.status === 'failed' &&
          error.code === testCase.code &&
          error.probe?.usage?.inputTotal === 100 &&
          error.probe.finalText === '{"Q01":"A1","Q02":"A2"}',
      );
    } finally {
      delete process.env[testCase.env];
      await session.close();
    }
  }
});

test('only verified host content kinds are excluded from history', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'codex-host-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const path = join(root, 'rollout.jsonl');
  const lines = [
    { id: 'host', role: 'user', kinds: ['agents_md.instructions', 'environments.environment_context'] },
    { id: 'user-text', role: 'user', kinds: ['user.text'] },
    { id: 'mixed', role: 'user', kinds: ['user.text', 'agents_md.instructions'] },
    { id: 'unknown', role: 'user', kinds: ['unknown'] },
  ].map((entry) =>
    JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        id: entry.id,
        role: entry.role,
        content: [{ type: 'input_text', text: entry.id }],
        internal_chat_message_metadata_passthrough: {
          content_item_kinds: entry.kinds,
        },
      },
    }),
  );
  await writeFile(path, lines.join('\n') + '\n');
  const read = await readRolloutMessages(path, 0);
  assert.deepEqual(read.hostNativeIds, ['host']);
  assert.equal(read.messages.length, 4);
});

test('pairs string response ids and answers string server requests', async (t) => {
  const fixture = await makeFixture(t);
  process.env.FAKE_CODEX_STRING_IDS = '1';
  process.env.FAKE_CODEX_SERVER_REQUEST = '1';
  const { session, signal } = await openFixtureSession(fixture, 'before');
  t.after(async () => {
    delete process.env.FAKE_CODEX_STRING_IDS;
    delete process.env.FAKE_CODEX_SERVER_REQUEST;
    await session.close();
  });

  await session.importHistory(MESSAGES, signal);
  const log = await readFile(fixture.logPath, 'utf8');
  assert.match(log, /"type":"server-error-response"/);
});

test('fails pending RPC work when app-server stdin closes', async (t) => {
  const fixture = await makeFixture(t);
  process.env.FAKE_CODEX_EXIT_AFTER_INIT = '1';
  t.after(async () => {
    delete process.env.FAKE_CODEX_EXIT_AFTER_INIT;
  });

  await assert.rejects(
    openFixtureSession(fixture, 'before'),
    (error: unknown) => error instanceof AdapterError,
  );
});

test('batches history at 128 items or 256 KiB and isolates oversized records', () => {
  const items = Array.from({ length: 130 }, (_, index) =>
    toResponsesItem(
      { sampleMessage: index + 1, role: 'user', text: `message-${index}` },
      `id-${index}`,
    ),
  );
  const batches = batchHistoryItems(items);
  assert.deepEqual(batches.map((batch) => batch.length), [128, 2]);

  const oversized = toResponsesItem(
    {
      sampleMessage: 1,
      role: 'assistant',
      text: 'x'.repeat(300 * 1024),
    },
    'oversized',
  );
  const small = toResponsesItem(
    { sampleMessage: 2, role: 'assistant', text: 'small' },
    'small',
  );
  const split = batchHistoryItems([oversized, small]);
  assert.deepEqual(split.map((batch) => batch.length), [1, 1]);
});

test('reads only rollout response_item messages after the import cursor', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'codex-rollout-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const path = join(root, 'rollout.jsonl');
  const prefix = JSON.stringify({ type: 'session_meta', payload: {} }) + '\n';
  const first = JSON.stringify({
    type: 'response_item',
    payload: {
      type: 'message',
      id: 'native-1',
      role: 'user',
      content: [{ type: 'input_text', text: 'one' }],
    },
  }) + '\n';
  const assistantOne = JSON.stringify({
    type: 'response_item',
    payload: {
      type: 'message',
      id: 'native-2',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'two' }],
    },
  }) + '\n';
  const assistantTwo = JSON.stringify({
    type: 'response_item',
    payload: {
      type: 'message',
      id: 'native-3',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'three' }],
    },
  }) + '\n';
  await writeFile(path, prefix + first + assistantOne + assistantTwo);

  const read = await readRolloutMessages(path, Buffer.byteLength(prefix));
  assert.deepEqual(read.messages, [
    { role: 'user', text: 'one' },
    { role: 'assistant', text: 'two' },
    { role: 'assistant', text: 'three' },
  ]);
  assert.deepEqual(read.nativeIds, ['native-1', 'native-2', 'native-3']);
});

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}
