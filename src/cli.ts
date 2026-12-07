import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import type { GroupId } from './protocol.ts';
import type { RunInput, TimeoutConfig } from './run.ts';
import { createCodexAdapter } from './adapters/codex.ts';
import { createDshAdapter } from './adapters/dsh.ts';
import { createPiAdapter } from './adapters/pi.ts';
import { selectAttempts } from './report.ts';
import type { ExperimentAdapters, RunOutcome } from './run.ts';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const HELP = `Usage: node src/run.ts --mode <smoke|full> --config <path> [--resume <run-id>]

Run the Pi/DSH/Codex experiment from a local schemaVersion 1 JSON config.
Offline deterministic replay: node --test test/run.test.ts
`;

type CliMode = 'smoke' | 'full';

type CliConfig = {
  sampleDir: string;
  model: { id: string; effort: string };
  codex: {
    executable: string;
    provider: string;
    homeTemplate: string;
    maxInputTokens?: number;
    outputReserve?: number;
  };
  dsh: {
    provider: string;
    profile: string;
    homeTemplate: string;
    executable?: string;
  };
  pi: {
    agentDirTemplate: string;
  };
  timeoutMs?: Partial<TimeoutConfig>;
  smoke?: {
    firstMessage: number;
    lastMessage: number;
    questionIds: string[];
  };
};

class CliError extends Error {
  code: string;

  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

export async function runCli(
  args: readonly string[],
  runExperimentFn: (input: RunInput, adapters: ExperimentAdapters) => Promise<RunOutcome>,
  groupIds: readonly GroupId[],
): Promise<number> {
  try {
    const parsed = parseArgs(args);
    if (parsed.help) {
      process.stdout.write(HELP);
      return 0;
    }
    const configPath = resolve(REPO_ROOT, parsed.config);
    let raw: string;
    try {
      raw = await readFile(configPath, 'utf8');
    } catch {
      throw new CliError('CONFIG_READ_FAILED');
    }
    const config = parseConfig(raw, parsed.mode);
    const implementationRef = await gitHead();
    const adapters = createAdapters(config);
    const input: RunInput = {
      sampleDir: resolve(REPO_ROOT, config.sampleDir),
      mode: parsed.mode,
      implementationRef,
      adapterConfigSha256: createHash('sha256').update(raw, 'utf8').digest('hex'),
      model: config.model,
      ...(parsed.mode === 'smoke' ? { smoke: config.smoke } : {}),
      ...(config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }),
      ...(parsed.resume === undefined ? {} : { resume: parsed.resume }),
      runsDir: join(REPO_ROOT, 'runs'),
    };
    const outcome = await runExperimentFn(input, adapters);
    const summaryPath = join(outcome.runDir, 'summary.md');
    process.stdout.write(`runId: ${outcome.runId}\n`);
    process.stdout.write(`summary: ${summaryPath}\n`);
    const missing = missingPairs(outcome.results, groupIds);
    if (missing.length > 0) {
      for (const item of missing) {
        process.stderr.write(`pair-incomplete: ${item.group}/${item.branch}: ${item.reason}\n`);
      }
      return 1;
    }
    return 0;
  } catch (error) {
    if (error instanceof CliError) {
      process.stderr.write(`${error.code}\n`);
    } else if (error instanceof Error && error.name === 'RunError') {
      const code = (error as Error & { code?: string }).code ?? 'RUN_FAILED';
      process.stderr.write(`${code}\n`);
    } else {
      process.stderr.write('RUN_FAILED\n');
    }
    return 1;
  }
}

function parseArgs(args: readonly string[]): {
  mode: CliMode;
  config: string;
  resume?: string;
  help: boolean;
} {
  let mode: CliMode | null = null;
  let config: string | null = null;
  let resume: string | undefined;
  let help = false;
  const seen = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === '--help' || argument === '-h') {
      help = true;
      continue;
    }
    if (argument !== '--mode' && argument !== '--config' && argument !== '--resume') {
      throw new CliError('ARGS_INVALID');
    }
    if (seen.has(argument)) throw new CliError('ARGS_INVALID');
    seen.add(argument);
    const value = args[index + 1];
    if (value === undefined || value.length === 0 || value.startsWith('--')) {
      throw new CliError('ARGS_INVALID');
    }
    index += 1;
    if (argument === '--mode') {
      if (value !== 'smoke' && value !== 'full') throw new CliError('MODE_INVALID');
      mode = value;
    } else if (argument === '--config') {
      config = value;
    } else {
      resume = value;
    }
  }
  if (help) return { mode: mode ?? 'smoke', config: config ?? '', resume, help: true };
  if (mode === null || config === null) throw new CliError('ARGS_INVALID');
  return { mode, config, resume, help: false };
}

function parseConfig(raw: string, mode: CliMode): CliConfig {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new CliError('CONFIG_INVALID');
  }
  if (!isRecord(value) || value.schemaVersion !== 1) {
    throw new CliError('CONFIG_INVALID');
  }
  const model = requireRecord(value.model);
  const codex = requireRecord(value.codex);
  const dsh = requireRecord(value.dsh);
  const pi = requireRecord(value.pi);
  const sampleDir = optionalString(value.sampleDir) ?? '.tmp/compaction-200k';
  const config: CliConfig = {
    sampleDir,
    model: {
      id: requireString(model.id),
      effort: requireString(model.effort),
    },
    codex: {
      executable: requireString(codex.executable),
      provider: requireString(codex.provider),
      homeTemplate: requireString(codex.homeTemplate),
      ...(optionalPositive(codex.maxInputTokens, 'maxInputTokens')),
      ...(optionalNonNegative(codex.outputReserve, 'outputReserve')),
    },
    dsh: {
      provider: requireString(dsh.provider),
      profile: requireString(dsh.profile),
      homeTemplate: requireString(dsh.homeTemplate),
      ...(dsh.executable === undefined
        ? {}
        : { executable: requireString(dsh.executable) }),
    },
    pi: {
      agentDirTemplate: requireString(pi.agentDirTemplate),
    },
  };
  if (value.timeoutMs !== undefined) {
    if (!isRecord(value.timeoutMs)) throw new CliError('CONFIG_INVALID');
    config.timeoutMs = value.timeoutMs as Partial<TimeoutConfig>;
  }
  if (mode === 'smoke') {
    if (!isRecord(value.smoke)) throw new CliError('CONFIG_INVALID');
    config.smoke = value.smoke as CliConfig['smoke'];
  }
  return config;
}

function resolveExecutable(value: string): string {
  if (isAbsolute(value)) return value;
  if (value.startsWith('.') || value.includes('/') || value.includes('\\')) {
    return resolve(REPO_ROOT, value);
  }
  return value;
}

function createAdapters(config: CliConfig): ExperimentAdapters {
  const model = config.model;
  const codex = config.codex;
  const dsh = config.dsh;
  const pi = config.pi;
  const codexExecutable = resolveExecutable(codex.executable);
  const dshExecutable = resolveExecutable(dsh.executable ?? 'dsh');
  return {
    'codex-native': createCodexAdapter({
      executable: codexExecutable,
      provider: codex.provider,
      homeTemplate: resolve(REPO_ROOT, codex.homeTemplate),
      model,
      ...(codex.maxInputTokens === undefined ? {} : { maxInputTokens: codex.maxInputTokens }),
      ...(codex.outputReserve === undefined ? {} : { outputReserve: codex.outputReserve }),
    }),
    'dsh-default': createDshAdapter({
      executable: dshExecutable,
      homeTemplate: resolve(REPO_ROOT, dsh.homeTemplate),
      profile: dsh.profile,
      provider: dsh.provider,
      model,
      retainTokens: null,
    }),
    'dsh-retain-20k': createDshAdapter({
      executable: dshExecutable,
      homeTemplate: resolve(REPO_ROOT, dsh.homeTemplate),
      profile: dsh.profile,
      provider: dsh.provider,
      model,
      retainTokens: 20_000,
    }),
    'pi-default': createPiAdapter({
      agentDirTemplate: resolve(REPO_ROOT, pi.agentDirTemplate),
      provider: 'openai-codex',
      model,
    }),
  };
}

function missingPairs(
  results: RunOutcome['results'],
  groupIds: readonly GroupId[],
): Array<{ group: string; branch: string; reason: string }> {
  const selected = selectAttempts(results);
  const missing: Array<{ group: string; branch: string; reason: string }> = [];
  for (const group of groupIds) {
    for (const branch of ['before', 'after'] as const) {
      const result = selected.find(
        (entry) => entry.group === group && entry.branch === branch,
      )?.result;
      if (result === undefined || result === null || result.status !== 'ok') {
        missing.push({
          group,
          branch,
          reason: result?.error?.code ?? result?.status ?? 'missing',
        });
      }
    }
  }
  return missing;
}

async function gitHead(): Promise<string> {
  try {
    const result = await execFileAsync('git', ['rev-parse', 'HEAD'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    const value = result.stdout.trim();
    if (value.length === 0) throw new Error('empty');
    return value;
  } catch {
    throw new CliError('IMPLEMENTATION_REF_MISSING');
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new CliError('CONFIG_INVALID');
  return value;
}

function requireString(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new CliError('CONFIG_INVALID');
  }
  return value;
}

function optionalString(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return requireString(value);
}

function optionalPositive(value: unknown, name: string): Record<string, number> {
  if (value === undefined) return {};
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new CliError('CONFIG_INVALID');
  }
  return { [name]: value };
}

function optionalNonNegative(value: unknown, name: string): Record<string, number> {
  if (value === undefined) return {};
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new CliError('CONFIG_INVALID');
  }
  return { [name]: value };
}
