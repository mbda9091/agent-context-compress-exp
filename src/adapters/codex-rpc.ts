import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface, type Interface } from 'node:readline';

import { AdapterError } from '../protocol.ts';

export type RpcRecord = Record<string, unknown>;

export type CodexEvent = {
  method: string;
  params: RpcRecord;
  index: number;
};

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
};

const CLOSE_EOF_GRACE_MS = 500;
const CLOSE_TERM_GRACE_MS = 200;
const CLOSE_KILL_GRACE_MS = 100;

function isRecord(value: unknown): value is RpcRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): RpcRecord {
  return isRecord(value) ? value : {};
}

/**
 * One stdio app-server process. Requests are matched by id; notifications are
 * retained in arrival order so a caller can inspect events that arrived before
 * the matching request response.
 */
export class CodexRpc {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly lines: Interface;
  private readonly pending = new Map<string, Pending>();
  private readonly waiters = new Set<() => void>();
  private readonly events: CodexEvent[] = [];
  private nextId = 1;
  private closed = false;
  private exited = false;
  private closePromise: Promise<void> | null = null;

  private constructor(
    executable: string,
    args: readonly string[],
    options: { cwd: string; env: NodeJS.ProcessEnv },
  ) {
    this.child = spawn(executable, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.lines = createInterface({ input: this.child.stdout });
    this.lines.on('line', (line) => this.handleLine(line));
    this.child.stderr.resume();
    this.child.stdin.on('error', () => {
      this.fail(new AdapterError({
        status: 'failed',
        code: 'APP_SERVER_STDIN_FAILED',
      }));
    });
    this.child.on('error', (error) => {
      this.fail(new AdapterError({
        status: 'failed',
        code: 'APP_SERVER_FAILED',
        message: error.message,
      }));
    });
    this.child.on('exit', (code, signal) => {
      this.exited = true;
      if (!this.closed) {
        this.fail(new AdapterError({
          status: 'failed',
          code: 'APP_SERVER_EXITED',
          message: `app-server exited (${String(code ?? signal ?? 'unknown')})`,
        }));
      }
    });
  }

  static start(
    executable: string,
    args: readonly string[],
    options: { cwd: string; env: NodeJS.ProcessEnv },
  ): CodexRpc {
    return new CodexRpc(executable, args, options);
  }

  cursor(): number {
    return this.events.length;
  }

  eventsSince(cursor: number): readonly CodexEvent[] {
    return this.events.slice(Math.max(0, cursor));
  }

  async request(
    method: string,
    params: RpcRecord,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (this.closed) {
      throw new AdapterError({
        status: 'missing',
        code: 'APP_SERVER_CLOSED',
      });
    }
    if (signal.aborted) {
      throw new AdapterError({ status: 'failed', code: 'ABORTED' });
    }

    const id = this.nextId;
    this.nextId += 1;
    const promise = new Promise<unknown>((resolve, reject) => {
      const onAbort = (): void => {
        this.pending.delete(String(id));
        reject(new AdapterError({ status: 'failed', code: 'ABORTED' }));
      };
      const cleanup = (): void => {
        signal.removeEventListener('abort', onAbort);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.pending.set(String(id), { resolve, reject, cleanup });
    });

    try {
      this.write({ id, method, params });
    } catch (error) {
      const pending = this.pending.get(String(id));
      pending?.cleanup();
      this.pending.delete(String(id));
      throw error;
    }
    return promise;
  }

  notify(method: string, params?: RpcRecord): void {
    if (this.closed) {
      return;
    }
    this.write(params === undefined ? { method } : { method, params });
  }

  async waitFor(
    predicate: (event: CodexEvent) => boolean,
    start: number,
    signal: AbortSignal,
  ): Promise<CodexEvent> {
    for (;;) {
      for (let index = Math.max(0, start); index < this.events.length; index += 1) {
        const event = this.events[index];
        if (event !== undefined && predicate(event)) {
          return event;
        }
      }
      if (this.closed) {
        throw new AdapterError({
          status: 'missing',
          code: 'APP_SERVER_CLOSED',
        });
      }
      await this.waitForNext(signal);
    }
  }

  async close(): Promise<void> {
    if (this.closePromise !== null) {
      return this.closePromise;
    }
    this.closed = true;
    for (const pending of this.pending.values()) {
      pending.cleanup();
      pending.reject(new AdapterError({
        status: 'missing',
        code: 'APP_SERVER_CLOSED',
      }));
    }
    this.pending.clear();
    this.wakeWaiters();

    this.closePromise = (async () => {
      if (this.exited) {
        this.lines.close();
        return;
      }
      try {
        this.child.stdin.end();
      } catch {
        // The stdin error handler already failed any pending requests.
      }
      if (await this.waitForExit(CLOSE_EOF_GRACE_MS)) {
        this.lines.close();
        return;
      }
      this.child.kill('SIGTERM');
      if (await this.waitForExit(CLOSE_TERM_GRACE_MS)) {
        this.lines.close();
        return;
      }
      this.child.kill('SIGKILL');
      await this.waitForExit(CLOSE_KILL_GRACE_MS);
      this.lines.close();
    })();
    return this.closePromise;
  }

  private async waitForExit(ms: number): Promise<boolean> {
    if (this.exited) {
      return true;
    }
    return new Promise<boolean>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onExit = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        resolve(true);
      };
      this.child.once('exit', onExit);
      timer = setTimeout(() => {
        this.child.removeListener('exit', onExit);
        resolve(false);
      }, ms);
    });
  }

  private write(value: RpcRecord): void {
    if (this.closed) {
      throw new AdapterError({
        status: 'missing',
        code: 'APP_SERVER_CLOSED',
      });
    }
    this.child.stdin.write(
      JSON.stringify(value) + '\n',
      'utf8',
      (error) => {
        if (error) {
          this.fail(new AdapterError({
            status: 'failed',
            code: 'APP_SERVER_STDIN_FAILED',
          }));
        }
      },
    );
  }

  private handleLine(line: string): void {
    if (this.closed || line.length === 0) {
      return;
    }
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(value)) {
      return;
    }

    const id = value.id;
    if (
      (typeof id === 'number' || typeof id === 'string') &&
      ('result' in value || 'error' in value)
    ) {
      const pending = this.pending.get(String(id));
      if (pending === undefined) {
        return;
      }
      this.pending.delete(String(id));
      pending.cleanup();
      if ('error' in value) {
        pending.reject(new AdapterError({
          status: 'failed',
          code: 'RPC_ERROR',
        }));
      } else {
        pending.resolve(value.result);
      }
      return;
    }

    const method = value.method;
    if (typeof method !== 'string') {
      return;
    }
    if (typeof id === 'number' || typeof id === 'string') {
      // Server-initiated request (approval etc.). The experiment has no
      // interactive approver; answer with a protocol error instead of hanging.
      this.write({
        id,
        error: { code: -32601, message: 'unsupported' },
      });
      return;
    }
    this.events.push({
      method,
      params: asRecord(value.params),
      index: this.events.length,
    });
    this.wakeWaiters();
  }

  private fail(error: Error): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.lines.close();
    for (const pending of this.pending.values()) {
      pending.cleanup();
      pending.reject(error);
    }
    this.pending.clear();
    this.wakeWaiters();
  }

  private wakeWaiters(): void {
    for (const waiter of this.waiters) {
      waiter();
    }
  }

  private waitForNext(signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      return Promise.reject(new AdapterError({
        status: 'failed',
        code: 'ABORTED',
      }));
    }
    return new Promise<void>((resolve, reject) => {
      const done = (): void => {
        this.waiters.delete(done);
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = (): void => {
        this.waiters.delete(done);
        reject(new AdapterError({ status: 'failed', code: 'ABORTED' }));
      };
      this.waiters.add(done);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
}
