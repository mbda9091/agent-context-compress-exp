import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { zstdDecompressSync } from 'node:zlib';

import { createPiAdapter } from '../src/adapters/pi.ts';
import { AdapterError } from '../src/protocol.ts';
import type { SampleMessage } from '../src/protocol.ts';

type Loopback = {
  url: string;
  close(): Promise<void>;
  bodies: string[];
};

async function loopback(): Promise<Loopback> {
  const bodies: string[] = [];
  const server: Server = createServer(async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(200);
      res.end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    let raw = Buffer.concat(chunks);
    if (req.headers['content-encoding'] === 'zstd') raw = zstdDecompressSync(raw);
    const body = raw.toString('utf8');
    bodies.push(body);
    const payload = JSON.parse(body) as any;
    const text = JSON.stringify(payload).includes('<conversation>')
      ? 'summary checkpoint'
      : 'pong';
    const usage = text === 'pong'
      ? {
          input_tokens: 11,
          input_tokens_details: { cached_tokens: 2 },
          output_tokens: 3,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 14,
        }
      : {
          input_tokens: 200,
          input_tokens_details: { cached_tokens: 5 },
          output_tokens: 2,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 202,
        };
    const item = {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text, annotations: [] }],
    };
    const started = {
      id: 'resp_1',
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
      usage,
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
    url: `http://127.0.0.1:${address.port}`,
    bodies,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

function mockToken(): string {
  const payload = Buffer.from(JSON.stringify({
    'https://api.openai.com/auth': { chatgpt_account_id: 'mock-account' },
  })).toString('base64url');
  return `e30.${payload}.sig`;
}

async function agentTemplate(root: string): Promise<string> {
  const dir = join(root, 'pi-agent-template');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'auth.json'), JSON.stringify({
    'openai-codex': {
      type: 'oauth',
      access: mockToken(),
      refresh: 'mock-refresh',
      expires: 9999999999999,
      accountId: 'mock-account',
    },
  }));
  return dir;
}

async function fixture(t: TestContext): Promise<{
  root: string;
  server: Loopback;
  adapter: ReturnType<typeof createPiAdapter>;
  evidenceDir: string;
}> {
  const root = await mkdtemp(join(tmpdir(), 'pi-adapter-'));
  const server = await loopback();
  const template = await agentTemplate(root);
  const adapter = createPiAdapter({
    agentDirTemplate: template,
    provider: 'openai-codex',
    model: { id: 'gpt-6-luna', effort: 'high' },
    baseUrl: server.url,
  });
  const cwd = join(root, 'work');
  const evidenceDir = join(root, 'evidence', 'pi-default', 'before', '1');
  await mkdir(cwd, { recursive: true });
  await mkdir(evidenceDir, { recursive: true });
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, server, adapter, evidenceDir };
}

const MESSAGES: SampleMessage[] = [
  { sampleMessage: 1, role: 'user', text: 'u1' },
  { sampleMessage: 2, role: 'user', text: 'u2' },
  { sampleMessage: 3, role: 'assistant', text: 'a1' },
  { sampleMessage: 4, role: 'assistant', text: 'a2' },
  { sampleMessage: 5, role: 'user', text: 'u3' },
  { sampleMessage: 6, role: 'assistant', text: 'a3' },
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

test('Pi route and import/readback use the real SDK', async (t) => {
  const { root, server, adapter, evidenceDir } = await fixture(t);
  const route = await adapter.resolveRoute(AbortSignal.timeout(20_000));
  assert.equal(route.version, '1.8.0');
  assert.equal(route.route.provider, 'openai-codex');
  assert.equal(route.route.model, 'gpt-6-luna');
  assert.equal(route.route.effort, 'high');
  assert.equal(route.route.api, 'openai-codex-responses');
  assert.equal(route.route.endpoint, new URL(server.url).toString());
  assert.equal(route.route.outputReserve, 128000);

  const unsupported = createPiAdapter({
    agentDirTemplate: await agentTemplate(join(root, 'unsupported')),
    provider: 'openai-codex',
    model: { id: 'gpt-6-luna', effort: 'bogus' },
    baseUrl: server.url,
  });
  await assert.rejects(
    unsupported.resolveRoute(AbortSignal.timeout(20_000)),
    (error: unknown) =>
      error instanceof AdapterError && error.code === 'EFFORT_MISMATCH',
  );

  const session = await adapter.openSession(
    { cwd: join(root, 'work'), evidenceDir, branch: 'before' },
    AbortSignal.timeout(20_000),
  );
  t.after(async () => session.close());
  assert.ok(session.id.length > 0);
  const imported = await session.importHistory(MESSAGES, AbortSignal.timeout(20_000));
  assert.deepEqual(imported.map((entry) => entry.sampleMessage), [1, 2, 3, 4, 5, 6]);
  const read = await session.readHistory(AbortSignal.timeout(10_000));
  assert.deepEqual(read.messages, MESSAGES.map(({ role, text }) => ({ role, text })));

  const probe = await session.probe('fixed question', AbortSignal.timeout(20_000));
  assert.equal(probe.finalText, 'pong');
  assert.equal(probe.requestId, 'resp_1');
  assert.equal(probe.responseId, 'resp_1');
  assert.equal(probe.actualRoute.model, 'gpt-6-luna');
  assert.equal(probe.actualRoute.api, 'openai-codex-responses');
  assert.equal(probe.actualRoute.endpoint, new URL(server.url).toString());
  assert.equal(probe.actualRoute.effort, 'high');
  assert.equal(probe.actualRoute.outputReserve, 128000);
  assert.equal(probe.usage?.inputTotal, 11);
  assert.equal(probe.usage?.cacheRead, 2);
  assert.equal(probe.usage?.output, 3);
  assert.equal(probe.requestCheck?.promptSha256, sha256('fixed question'));
  assert.equal(probe.requestCheck?.historySha256, hashHistory(MESSAGES));
  assert.equal(probe.requestCheck?.checkpointId, null);
  const probeRaw = await readFile(
    join(evidenceDir, 'probe.json'),
    'utf8',
  );
  const probeEvidence = JSON.parse(probeRaw) as any;
  assert.equal(probeEvidence.payload.model, 'gpt-6-luna');
  assert.equal(probeEvidence.payload.reasoning.effort, 'high');
  assert.equal(probeEvidence.activeTools.length, 0);
  assert.equal(probeEvidence.actualUsage.inputTotal, 11);
  assert.equal(probeEvidence.payload.model, 'gpt-6-luna');
  assert.equal(probeEvidence.payload.reasoning.effort, 'high');
  assert.doesNotMatch(probeRaw, /authorization|api[_-]?key|bearer/i);
  const payloadRaw = await readFile(join(evidenceDir, 'payload.json'), 'utf8');
  assert.doesNotMatch(payloadRaw, /authorization|api[_-]?key|bearer/i);
  await session.close();
});

test('Pi manual compaction records checkpoint and retained mapping', async (t) => {
  const { root, adapter, evidenceDir } = await fixture(t);
  const session = await adapter.openSession(
    { cwd: join(root, 'work'), evidenceDir, branch: 'after' },
    AbortSignal.timeout(20_000),
  );
  try {
    const messages: SampleMessage[] = Array.from({ length: 30 }, (_, index) => ({
      sampleMessage: index + 1,
      role: index % 2 === 0 ? 'user' : 'assistant',
      text: `history-${index} ` + 'hello world '.repeat(800),
    }));
    await session.importHistory(messages, AbortSignal.timeout(20_000));
    const compaction = await session.compact(AbortSignal.timeout(120_000));
    assert.equal(compaction.kind, 'pi-builtin');
    assert.equal(compaction.effort, null);
    assert.equal(compaction.retainTarget, 20_000);
    assert.ok((compaction.retainedMessageIds?.length ?? 0) > 0);
    assert.ok((compaction.retainedTokensEstimated ?? 0) > 0);
    assert.ok(compaction.usage !== null);
    const evidence = JSON.parse(
      await readFile(join(evidenceDir, 'compaction.json'), 'utf8'),
    ) as {
      checkpointId: string;
      firstKeptEntryId: string;
      retainedMessageIds: number[];
      retainedTokensEstimated: number;
      newCompactions: number;
    };
    assert.equal(evidence.checkpointId, compaction.checkpointId);
    assert.ok(evidence.firstKeptEntryId.length > 0);
    assert.deepEqual(evidence.retainedMessageIds, compaction.retainedMessageIds);
    assert.equal(evidence.retainedTokensEstimated, compaction.retainedTokensEstimated);
    assert.equal(evidence.newCompactions, 1);
    assert.ok(evidence.retainedMessageIds.length < messages.length);

    const probe = await session.probe('fixed question', AbortSignal.timeout(20_000));
    assert.equal(probe.finalText, 'pong');
    assert.equal(probe.requestCheck?.checkpointId, compaction.checkpointId);
    assert.equal(probe.requestCheck?.promptSha256, sha256('fixed question'));
    assert.ok(probe.requestCheck?.historySha256 !== null);
    const probeEvidence = JSON.parse(
      await readFile(join(evidenceDir, 'probe.json'), 'utf8'),
    ) as { requestMatches: boolean; actualMessages: Array<{ role: string; text: string }> };
    assert.equal(probeEvidence.requestMatches, true);
    assert.ok(probeEvidence.actualMessages.length > (compaction.retainedMessageIds?.length ?? 0));
    assert.match(
      probeEvidence.actualMessages[0]?.text ?? '',
      /The conversation history before this point was compacted into the following summary:/,
    );
    assert.equal(probeEvidence.actualMessages.at(-1)?.text, 'fixed question');
    const retainedTexts = (compaction.retainedMessageIds ?? []).map((id) =>
      messages.find((message) => message.sampleMessage === id)?.text,
    );
    assert.deepEqual(
      probeEvidence.actualMessages.slice(1, -1).map((message) => message.text),
      retainedTexts,
    );
  } finally {
    await session.close();
  }
});
