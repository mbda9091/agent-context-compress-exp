import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { createDshAdapter, type DshAdapterOptions } from '../src/adapters/dsh.ts';
import { AdapterError } from '../src/protocol.ts';
import type { SampleMessage } from '../src/protocol.ts';

type ReplayServer = {
  url: string;
  close(): Promise<void>;
  calls: number;
  bodies: string[];
};

async function replayServer(delayMs = 0): Promise<ReplayServer> {
  let calls = 0;
  const bodies: string[] = [];
  const server: Server = createServer(async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(404);
      res.end('{}');
      return;
    }
    calls += 1;
    let body = '';
    req.setEncoding('utf8');
    for await (const chunk of req) body += chunk;
    bodies.push(body);
    const payload = JSON.parse(body) as { model?: string };
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    const id = `resp_${calls}`;
    const item = {
      id: `item_${calls}`,
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: '{}', annotations: [] }],
    };
    const started = {
      id,
      object: 'response',
      created_at: 1,
      model: payload.model,
      status: 'in_progress',
      output: [],
    };
    const complete = {
      ...started,
      status: 'completed',
      output: [item],
      usage: {
        input_tokens: 50,
        input_tokens_details: { cached_tokens: 5 },
        output_tokens: 2,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 52,
      },
    };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (type: string, value: unknown): void => {
      res.write(`data: ${JSON.stringify({ type, ...(value as object) })}\n\n`);
    };
    send('response.created', { response: started });
    send('response.output_item.added', { output_index: 0, item });
    send('response.output_item.done', { output_index: 0, item });
    send('response.completed', { response: complete });
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');
  return {
    url: `http://127.0.0.1:${address.port}/v1`,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
    get calls() {
      return calls;
    },
    bodies,
  };
}

async function profileTemplate(
  root: string,
  baseUrl: string,
): Promise<string> {
  const template = join(root, 'template');
  const profile = join(template, 'profiles', 'exp');
  await mkdir(profile, { recursive: true });
  await writeFile(
    join(profile, 'package.json'),
    JSON.stringify({
      name: 'dsh-profile-exp',
      private: true,
      dependencies: {},
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    }),
  );
  await writeFile(join(profile, 'cordis.yml'), '[]\n');
  await writeFile(
    join(profile, 'cordis.patch.yml'),
    [
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      loopback:',
      '        api: openai-responses',
      '        apiKeyEnv: LOOPBACK_API_KEY',
      `        baseURL: ${baseUrl}`,
      '        models:',
      '          - id: gpt-test',
      '            contextWindow: 200000',
      '            maxTokens: 32000',
      '            reasoningEfforts:',
      '              high: high',
    ].join('\n') + '\n',
  );
  return template;
}

function optionsFor(
  template: string,
  retainTokens: number | null = null,
): DshAdapterOptions {
  return {
    executable: process.env.DSH_EXECUTABLE ?? 'dsh',
    homeTemplate: template,
    profile: 'exp',
    provider: 'loopback',
    model: { id: 'gpt-test', effort: 'high' },
    retainTokens,
  };
}

const MESSAGES: SampleMessage[] = [
  { sampleMessage: 1, role: 'user', text: 'old user' },
  { sampleMessage: 2, role: 'assistant', text: 'old assistant' },
  { sampleMessage: 3, role: 'user', text: 'second question' },
];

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

function bodyPayloadMessages(body: string): Array<{ role: string; text: string }> {
  const payload = JSON.parse(body) as { input?: any[] };
  const messages: Array<{ role: string; text: string }> = [];
  for (const item of payload.input ?? []) {
    if (item?.role !== 'user' && item?.role !== 'assistant') continue;
    const content = item.content;
    let text = '';
    if (typeof content === 'string') {
      text = content;
    } else if (Array.isArray(content)) {
      text = content
        .filter((block: any) =>
          block?.type === 'input_text' || block?.type === 'output_text' || block?.type === 'text',
        )
        .map((block: any) => typeof block.text === 'string' ? block.text : '')
        .join('');
    }
    messages.push({ role: item.role, text });
  }
  return messages;
}

function payloadTextHash(messages: readonly { role: string; text: string }[]): string {
  const hash = createHash('sha256');
  for (const message of messages) {
    hash.update(JSON.stringify(message) + '\n', 'utf8');
  }
  return hash.digest('hex');
}

async function fixture(t: TestContext): Promise<{
  root: string;
  template: string;
  server: ReplayServer;
}> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-adapter-'));
  const server = await replayServer();
  const template = await profileTemplate(root, server.url);
  process.env.LOOPBACK_API_KEY = 'test';
  process.env.DSH_HOME = '';
  t.after(async () => {
    delete process.env.LOOPBACK_API_KEY;
    delete process.env.DSH_HOME;
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, template, server };
}

async function openSession(
  adapter: ReturnType<typeof createDshAdapter>,
  root: string,
  branch: 'empty' | 'before' | 'after',
): Promise<{
  session: Awaited<ReturnType<ReturnType<typeof createDshAdapter>['openSession']>>;
  signal: AbortSignal;
  evidenceDir: string;
}> {
  const cwd = join(root, 'work', branch, '1');
  const evidenceDir = join(root, 'evidence', 'dsh-default', branch, '1');
  await mkdir(cwd, { recursive: true });
  await mkdir(evidenceDir, { recursive: true });
  const signal = AbortSignal.timeout(20_000);
  return {
    session: await adapter.openSession({ cwd, evidenceDir, branch }, signal),
    signal,
    evidenceDir,
  };
}

test('DSH route, import, readback, and probe use real packages', async (t) => {
  const { root, template, server } = await fixture(t);
  const adapter = createDshAdapter(optionsFor(template));
  const route = await adapter.resolveRoute(AbortSignal.timeout(20_000));
  assert.equal(route.version, '0.2.2-rc.5');
  assert.equal(route.route.provider, 'loopback');
  assert.equal(route.route.model, 'gpt-test');
  assert.equal(route.route.effort, 'high');
  assert.equal(route.route.contextWindow, 200_000);
  assert.equal(route.route.outputReserve, 32_000);

  const unsupported = createDshAdapter({
    ...optionsFor(template),
    model: { id: 'gpt-test', effort: 'low' },
  });
  await assert.rejects(
    unsupported.resolveRoute(AbortSignal.timeout(20_000)),
    (error: unknown) =>
      error instanceof AdapterError && error.code === 'EFFORT_MISMATCH',
  );

  const { session, signal, evidenceDir } = await openSession(adapter, root, 'before');
  t.after(async () => session.close());
  const imported = await session.importHistory(MESSAGES, signal);
  assert.deepEqual(imported.map((entry) => entry.sampleMessage), [1, 2, 3]);
  assert.equal(new Set(imported.map((entry) => entry.nativeId)).size, 3);

  const history = await session.readHistory(signal);
  assert.deepEqual(history.messages, MESSAGES.map(({ role, text }) => ({ role, text })));
  assert.match(history.evidence.path, /^evidence\/dsh-default\/before\/1\//);
  await readFile(join(root, history.evidence.path));

  const probe = await session.probe('fixed question', signal);
  assert.equal(probe.finalText, '{}');
  assert.equal(probe.actualRoute.provider, 'loopback');
  assert.equal(probe.actualRoute.model, 'gpt-test');
  assert.equal(probe.actualRoute.effort, 'high');
  assert.equal(probe.actualRoute.api, 'openai-responses');
  assert.equal(probe.actualRoute.endpoint, server.url);
  assert.equal(probe.actualRoute.contextWindow, 200_000);
  assert.equal(probe.usage?.inputTotal, 50);
  assert.equal(probe.usage?.cacheRead, 5);
  assert.equal(probe.usage?.output, 2);
  assert.equal(probe.requestCheck?.promptSha256, sha256('fixed question'));
  assert.equal(probe.requestCheck?.historySha256, hashHistory(MESSAGES));
  assert.equal(probe.requestCheck?.checkpointId, null);
  assert.ok(probe.requestCheck?.evidence !== null);
  assert.ok(probe.requestId.startsWith(`${session.id}:`));

  const seed = JSON.parse(await readFile(join(evidenceDir, 'seed.json'), 'utf8')) as Record<string, number>;
  assert.deepEqual(seed, {
    messages: 3,
    turns: 2,
    steps: 1,
    requests: 1,
    users: 2,
    assistants: 1,
  });

  const probeEvidenceRaw = await readFile(join(evidenceDir, 'probe.json'), 'utf8');
  const probeEvidence = JSON.parse(probeEvidenceRaw) as Record<string, any>;
  const payloadEvidence = JSON.parse(
    await readFile(join(evidenceDir, 'payload.json'), 'utf8'),
  ) as Record<string, any>;
  const body = server.bodies.find((value) => value.includes('fixed question'));
  assert.ok(body !== undefined);
  const wire = JSON.parse(body) as { model?: string; reasoning?: { effort?: string }; max_output_tokens?: number };
  assert.equal(probeEvidence.model, wire.model);
  assert.equal(probeEvidence.effort, wire.reasoning?.effort ?? null);
  assert.equal(probeEvidence.api, 'openai-responses');
  assert.equal(probeEvidence.endpoint, server.url);
  assert.equal(probeEvidence.maxOutputTokens, wire.max_output_tokens ?? null);
  assert.equal(probeEvidence.payloadTextSha256, payloadTextHash(bodyPayloadMessages(body)));
  assert.deepEqual(payloadEvidence, JSON.parse(body));
  assert.doesNotMatch(JSON.stringify(payloadEvidence), /authorization|api[_-]?key|bearer/i);
  assert.equal(payloadTextHash(bodyPayloadMessages(body)), payloadTextHash(
    (payloadEvidence.input ?? []).flatMap((item: any) => {
      if (item?.role !== 'user' && item?.role !== 'assistant') return [];
      const content = item.content;
      const text = typeof content === 'string'
        ? content
        : (content ?? [])
          .filter((block: any) => block?.type === 'input_text' ||
            block?.type === 'output_text' || block?.type === 'text')
          .map((block: any) => block.text ?? '')
          .join('');
      return [{ role: item.role, text }];
    }),
  ));
  assert.equal(probeEvidence.outcomeEventType, 'assistant/message');
  assert.equal(typeof probeEvidence.attemptId, 'string');
  assert.ok(Number.isInteger(probeEvidence.outcomeSeq));
  assert.equal(probeEvidence.firstFailure, null);
  assert.doesNotMatch(probeEvidenceRaw, /authorization|api[_-]?key|bearer/i);

  await session.close();
});

test('DSH retain settings change the real compaction cutpoint', async (t) => {
  const { root, template } = await fixture(t);
  const longMessages: SampleMessage[] = Array.from({ length: 30 }, (_, index) => ({
    sampleMessage: index + 1,
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `history-${index} ` + 'hello world '.repeat(800),
  }));
  const results: Array<{
    target: number | null;
    retained: number[] | null;
    checkpointId: string;
    summarized: number;
    retainedVerified: number;
  }> = [];

  for (const retain of [null, 20_000] as const) {
    const adapter = createDshAdapter(optionsFor(template, retain));
    const { session, signal, evidenceDir } = await openSession(
      adapter,
      join(root, retain === null ? 'default' : 'retain-20k'),
      'after',
    );
    try {
      await session.importHistory(longMessages, signal);
      const compaction = await session.compact(AbortSignal.timeout(30_000));
      assert.equal(compaction.kind, 'dsh-basic');
      assert.equal(compaction.effort, null);
      assert.ok(compaction.evidence.length > 0);
      assert.ok(compaction.retainedMessageIds !== null);
      const probe = await session.probe('fixed question', signal);
      assert.equal(probe.requestCheck?.checkpointId, compaction.checkpointId);
      const evidence = JSON.parse(
        await readFile(join(evidenceDir, 'compaction.json'), 'utf8'),
      ) as {
        retainTarget: number;
        summarizedSources: Array<{ sampleMessage: number; role: string; text: string }>;
        retainedSources: Array<{ sampleMessage: number; role: string; text: string }>;
        retainedTokensEstimated: number;
      };
      assert.equal(evidence.retainTarget, compaction.retainTarget);
      assert.ok(evidence.summarizedSources.length > 0);
      assert.ok(evidence.retainedSources.length > 0);
      assert.ok(evidence.retainedTokensEstimated > 0);
      assert.equal(evidence.retainedTokensEstimated, compaction.retainedTokensEstimated);
      for (const source of [...evidence.summarizedSources, ...evidence.retainedSources]) {
        const original = longMessages.find((entry) => entry.sampleMessage === source.sampleMessage);
        assert.ok(original !== undefined);
        assert.equal(source.role, original.role);
        assert.equal(source.text, original.text);
      }
      results.push({
        target: compaction.retainTarget,
        retained: compaction.retainedMessageIds,
        checkpointId: compaction.checkpointId,
        summarized: evidence.summarizedSources.length,
        retainedVerified: evidence.retainedSources.length,
      });
    } finally {
      await session.close();
    }
  }

  assert.equal(results[0]?.target, 26_880);
  assert.equal(results[1]?.target, 20_000);
  assert.ok((results[0]?.summarized ?? 0) > 0);
  assert.ok((results[1]?.summarized ?? 0) > 0);
  assert.equal(results[1]?.retainedVerified, results[1]?.retained?.length);
  assert.ok((results[0]?.retained?.length ?? 0) > (results[1]?.retained?.length ?? 0));
  assert.notDeepEqual(results[0]?.retained, results[1]?.retained);
});

test('DSH seed keeps adjacent user messages and assistant steps', async (t) => {
  const { root, template } = await fixture(t);
  const adapter = createDshAdapter(optionsFor(template));
  const messages: SampleMessage[] = [
    { sampleMessage: 1, role: 'user', text: 'u1' },
    { sampleMessage: 2, role: 'user', text: 'u2' },
    { sampleMessage: 3, role: 'assistant', text: 'a1' },
    { sampleMessage: 4, role: 'assistant', text: 'a2' },
    { sampleMessage: 5, role: 'user', text: 'u3' },
    { sampleMessage: 6, role: 'assistant', text: 'a3' },
  ];
  const { session, signal, evidenceDir } = await openSession(
    adapter,
    join(root, 'adjacent'),
    'before',
  );
  try {
    await session.importHistory(messages, signal);
    const history = await session.readHistory(signal);
    assert.deepEqual(history.messages, messages.map(({ role, text }) => ({ role, text })));
    const seed = JSON.parse(await readFile(join(evidenceDir, 'seed.json'), 'utf8')) as Record<string, number>;
    assert.deepEqual(seed, {
      messages: 6,
      turns: 2,
      steps: 3,
      requests: 2,
      users: 3,
      assistants: 3,
    });
  } finally {
    await session.close();
  }
});

test('DSH worker cancellation aborts an active probe', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cancel-'));
  const server = await replayServer(1_000);
  const template = await profileTemplate(root, server.url);
  process.env.LOOPBACK_API_KEY = 'test';
  process.env.DSH_HOME = '';
  t.after(async () => {
    delete process.env.LOOPBACK_API_KEY;
    delete process.env.DSH_HOME;
    await server.close();
    await rm(root, { recursive: true, force: true });
  });

  const adapter = createDshAdapter(optionsFor(template));
  const { session } = await openSession(adapter, root, 'empty');
  try {
    const controller = new AbortController();
    const probe = session.probe('slow question', controller.signal);
    setTimeout(() => controller.abort(), 150);
    await assert.rejects(
      probe,
      (error: unknown) =>
        error instanceof AdapterError && error.code === 'ABORTED',
    );
  } finally {
    await session.close();
  }
});
