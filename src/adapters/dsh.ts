import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

import { AdapterError } from '../protocol.ts';
import type {
  Adapter,
  Branch,
  Compaction,
  HistoryMessage,
  ImportedMessage,
  Probe,
  Route,
  SampleMessage,
  Session,
} from '../protocol.ts';

const WORKER_PATH = fileURLToPath(new URL('./dsh-worker.ts', import.meta.url));
const CLOSE_WAIT_MS = 1_000;

export type DshAdapterOptions = {
  executable: string;
  homeTemplate: string;
  profile: string;
  provider: string;
  model: { id: string; effort: string };
  retainTokens?: number | null;
};

type WorkerConfig = {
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

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
};

class DshWorkerClient {
  private readonly child: ChildProcess;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private closed = false;
  private exited = false;
  private closePromise: Promise<void> | null = null;

  private constructor(child: ChildProcess) {
    this.child = child;
    child.on('message', (message: any) => this.onMessage(message));
    child.on('error', () => this.failAll());
    child.on('exit', () => {
      this.exited = true;
      this.failAll();
    });
  }

  static async start(
    config: WorkerConfig,
    cwd: string,
    signal: AbortSignal,
  ): Promise<DshWorkerClient> {
    const child = fork(WORKER_PATH, [], {
      cwd,
      env: { ...process.env, DSH_HOME: '' },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const client = new DshWorkerClient(child);
    try {
      await client.waitReady(config, signal);
      return client;
    } catch (error) {
      child.kill('SIGTERM');
      await client.waitForExit(CLOSE_WAIT_MS);
      if (!client.exited) child.kill('SIGKILL');
      throw error;
    }
  }

  request(
    op: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new AdapterError({
        status: 'missing',
        code: 'WORKER_CLOSED',
      }));
    }
    if (signal.aborted) {
      return Promise.reject(new AdapterError({ status: 'failed', code: 'ABORTED' }));
    }
    const id = this.nextId;
    this.nextId += 1;
    return new Promise<unknown>((resolvePromise, rejectPromise) => {
      const onAbort = (): void => {
        this.pending.delete(id);
        try {
          this.send({ op: 'cancel', targetId: id });
        } catch {
          // The worker is already gone; the request is rejected below.
        }
        rejectPromise(new AdapterError({ status: 'failed', code: 'ABORTED' }));
      };
      const cleanup = (): void => {
        signal.removeEventListener('abort', onAbort);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        resolve: resolvePromise,
        reject: rejectPromise,
        cleanup,
      });
      try {
        this.send({ id, op, params });
      } catch (error) {
        const pending = this.pending.get(id);
        pending?.cleanup();
        this.pending.delete(id);
        rejectPromise(error);
      }
    });
  }

  async close(): Promise<void> {
    if (this.closePromise !== null) {
      return this.closePromise;
    }
    this.closePromise = (async () => {
      for (const id of [...this.pending.keys()]) {
        try {
          this.send({ op: 'cancel', targetId: id });
        } catch {
          break;
        }
      }
      try {
        if (!this.closed) {
          const id = this.nextId;
          this.nextId += 1;
          const closeRequest = new Promise<void>((resolvePromise) => {
            this.pending.set(id, {
              resolve: () => resolvePromise(),
              reject: () => resolvePromise(),
              cleanup: () => {},
            });
          });
          try {
            this.send({ id, op: 'close', params: {} });
          } catch {
            // The child is already gone.
          }
          await Promise.race([
            closeRequest,
            new Promise<void>((resolvePromise) => {
              const timer = setTimeout(resolvePromise, CLOSE_WAIT_MS);
              timer.unref();
            }),
          ]);
        }
        await this.waitForExit(CLOSE_WAIT_MS);
      } finally {
        this.failAll();
        if (!this.exited) {
          this.child.kill('SIGTERM');
          await this.waitForExit(250);
        }
        if (!this.exited) {
          this.child.kill('SIGKILL');
        }
      }
    })();
    return this.closePromise;
  }

  private waitForExit(ms: number): Promise<void> {
    if (this.exited) return Promise.resolve();
    return new Promise<void>((resolvePromise) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onExit = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        resolvePromise();
      };
      this.child.once('exit', onExit);
      timer = setTimeout(() => {
        this.child.off('exit', onExit);
        resolvePromise();
      }, ms);
    });
  }

  private waitReady(config: WorkerConfig, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolvePromise, rejectPromise) => {
      const cleanup = (): void => {
        this.child.off('message', onMessage);
        this.child.off('exit', onExit);
        this.child.off('error', onExit);
        signal.removeEventListener('abort', onAbort);
      };
      const onMessage = (message: any): void => {
        if (message?.event === 'ready') {
          cleanup();
          resolvePromise();
        } else if (message?.event === 'fatal') {
          cleanup();
          rejectPromise(new AdapterError({
            status: 'failed',
            code: String(message.code ?? 'DSH_BOOT_FAILED'),
          }));
        }
      };
      const onExit = (): void => {
        cleanup();
        rejectPromise(new AdapterError({
          status: 'missing',
          code: 'WORKER_CLOSED',
        }));
      };
      const onAbort = (): void => {
        cleanup();
        this.child.kill('SIGTERM');
        rejectPromise(new AdapterError({ status: 'failed', code: 'ABORTED' }));
      };
      this.child.on('message', onMessage);
      this.child.once('exit', onExit);
      this.child.once('error', onExit);
      signal.addEventListener('abort', onAbort, { once: true });
      this.send({ op: 'init', params: config });
    });
  }

  private onMessage(message: any): void {
    if (typeof message?.id !== 'number') return;
    const pending = this.pending.get(message.id);
    if (pending === undefined) return;
    this.pending.delete(message.id);
    pending.cleanup();
    if (message.error !== undefined) {
      const error = message.error;
      pending.reject(new AdapterError({
        status: error.status === 'missing' ? 'missing' : 'failed',
        code: typeof error.code === 'string' ? error.code : 'DSH_OPERATION_FAILED',
        probe: error.probe ?? null,
        compaction: error.compaction ?? null,
        evidence: Array.isArray(error.evidence) ? error.evidence : [],
      }));
    } else {
      pending.resolve(message.result);
    }
  }

  private send(value: unknown): void {
    if (!this.child.connected) {
      throw new AdapterError({ status: 'missing', code: 'WORKER_CLOSED' });
    }
    this.child.send(value as any, (error) => {
      if (error) {
        this.failAll();
      }
    });
  }

  private failAll(): void {
    this.closed = true;
    for (const pending of this.pending.values()) {
      pending.cleanup();
      pending.reject(new AdapterError({
        status: 'missing',
        code: 'WORKER_CLOSED',
      }));
    }
    this.pending.clear();
  }
}

class DshSession implements Session {
  readonly id: string;
  private readonly worker: DshWorkerClient;

  constructor(worker: DshWorkerClient, id: string) {
    this.worker = worker;
    this.id = id;
  }

  async importHistory(
    messages: readonly SampleMessage[],
    signal: AbortSignal,
  ): Promise<ImportedMessage[]> {
    return await this.worker.request(
      'importHistory',
      { messages },
      signal,
    ) as ImportedMessage[];
  }

  async readHistory(
    signal: AbortSignal,
  ): Promise<{ messages: HistoryMessage[]; evidence: any }> {
    return await this.worker.request('readHistory', {}, signal) as {
      messages: HistoryMessage[];
      evidence: any;
    };
  }

  async compact(signal: AbortSignal): Promise<Compaction> {
    return await this.worker.request('compact', {}, signal) as Compaction;
  }

  async probe(prompt: string, signal: AbortSignal): Promise<Probe> {
    return await this.worker.request('probe', { prompt }, signal) as Probe;
  }

  async close(): Promise<void> {
    await this.worker.close();
  }
}

export function createDshAdapter(options: DshAdapterOptions): Adapter {
  if (
    options.executable.length === 0 ||
    options.homeTemplate.length === 0 ||
    options.profile.length === 0 ||
    options.provider.length === 0 ||
    options.model.id.length === 0 ||
    options.model.effort.length === 0
  ) {
    throw new AdapterError({
      status: 'failed',
      code: 'DSH_ADAPTER_CONFIG_INVALID',
    });
  }
  const retainTokens = options.retainTokens ?? null;
  return {
    async resolveRoute(signal: AbortSignal): Promise<{ version: string; route: Route }> {
      const worker = await DshWorkerClient.start(
        {
          mode: 'resolve',
          executable: options.executable,
          homeTemplate: options.homeTemplate,
          profile: options.profile,
          provider: options.provider,
          model: options.model.id,
          effort: options.model.effort,
          retainTokens,
        },
        process.cwd(),
        signal,
      );
      try {
        return await worker.request('resolveRoute', {}, signal) as {
          version: string;
          route: Route;
        };
      } finally {
        await worker.close();
      }
    },

    async openSession(
      input: { cwd: string; evidenceDir: string; branch: Branch },
      signal: AbortSignal,
    ): Promise<Session> {
      const runDir = resolve(input.evidenceDir, '../../../..');
      const sessionId = `dsh-${randomUUID()}`;
      const worker = await DshWorkerClient.start(
        {
          mode: 'session',
          executable: options.executable,
          homeTemplate: options.homeTemplate,
          profile: options.profile,
          provider: options.provider,
          model: options.model.id,
          effort: options.model.effort,
          retainTokens,
          sessionId,
          cwd: input.cwd,
          evidenceDir: input.evidenceDir,
          runDir,
        },
        input.cwd,
        signal,
      );
      return new DshSession(worker, sessionId);
    },
  };
}
