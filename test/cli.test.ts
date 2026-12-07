import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function cli(args: readonly string[]): ReturnType<typeof spawnSync> {
  return spawnSync(process.execPath, ['src/run.ts', ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 20_000,
  });
}

test('prints CLI help without reading a config', () => {
  const result = cli(['--help']);
  assert.equal(result.status, 0);
  assert.match(String(result.stdout), /Usage: node src\/run\.ts/);
  assert.match(String(result.stdout), /Offline deterministic replay/);
});

test('rejects invalid mode and missing arguments', () => {
  const mode = cli(['--mode', 'offline', '--config', 'missing.json']);
  assert.notEqual(mode.status, 0);
  assert.match(String(mode.stderr), /MODE_INVALID/);

  const missing = cli([]);
  assert.notEqual(missing.status, 0);
  assert.match(String(missing.stderr), /ARGS_INVALID/);
});

test('rejects an invalid schemaVersion 1 config before running', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-cli-config-'));
  const path = join(root, 'config.json');
  await writeFile(path, JSON.stringify({ schemaVersion: 1 }), 'utf8');
  try {
    const result = cli(['--mode', 'smoke', '--config', path]);
    assert.notEqual(result.status, 0);
    assert.match(String(result.stderr), /CONFIG_INVALID/);
    assert.doesNotMatch(String(result.stdout), /schemaVersion/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
