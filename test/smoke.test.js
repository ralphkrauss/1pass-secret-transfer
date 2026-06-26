import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, '..');
const cli = path.join(repoRoot, 'bin', '1pass-secret-transfer.js');

function waitForUrl(child) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timeout = setTimeout(() => reject(new Error(`timed out waiting for URL\nstdout:\n${stdout}\nstderr:\n${stderr}`)), 5000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      const match = stdout.match(/URL:\s+(http:\/\/\S+)/);
      if (match) {
        clearTimeout(timeout);
        resolve(match[1]);
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.once('exit', (code) => {
      clearTimeout(timeout);
      reject(new Error(`process exited before URL with code ${code}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    });
  });
}

async function waitForExit(child) {
  if (child.exitCode !== null) return child.exitCode;
  const result = await Promise.race([
    once(child, 'exit'),
    new Promise((_, reject) => setTimeout(() => reject(new Error('child did not exit')), 3000)),
  ]);
  return result[0];
}

test('send serves a file once over localhost', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), '1pst-send-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const secretFile = path.join(dir, 'secret.txt');
  await writeFile(secretFile, 'shh\n', { mode: 0o600 });

  const child = spawn(process.execPath, [cli, 'send', secretFile, '--host', '127.0.0.1', '--port', '0'], {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    if (!child.killed) child.kill();
  });

  const url = await waitForUrl(child);
  const first = await fetch(url);
  assert.equal(first.status, 200);
  assert.match(first.headers.get('cache-control') || '', /no-store/);
  assert.equal(await first.text(), 'shh\n');

  let secondStatus;
  let secondFailed = false;
  try {
    const second = await fetch(url);
    secondStatus = second.status;
    await second.text();
  } catch {
    secondFailed = true;
  }
  assert.ok(secondFailed || secondStatus === 410, `expected second GET to fail or return 410, got ${secondStatus}`);

  assert.equal(await waitForExit(child), 0);
});

test('receive writes a submitted secret once', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), '1pst-receive-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outFile = path.join(dir, 'received.txt');

  const child = spawn(process.execPath, [cli, 'receive', '--out', outFile, '--host', '127.0.0.1', '--port', '0'], {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    if (!child.killed) child.kill();
  });

  const url = await waitForUrl(child);
  const body = new URLSearchParams({ secret: 'submitted secret\n' });
  const first = await fetch(url, {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  });
  assert.equal(first.status, 200);
  assert.equal(await readFile(outFile, 'utf8'), 'submitted secret\n');

  if (process.platform !== 'win32') {
    const mode = (await stat(outFile)).mode & 0o777;
    assert.equal(mode, 0o600);
  }

  let secondStatus;
  let secondFailed = false;
  try {
    const second = await fetch(url, {
      method: 'POST',
      body: new URLSearchParams({ secret: 'too late' }),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    secondStatus = second.status;
    await second.text();
  } catch {
    secondFailed = true;
  }
  assert.ok(secondFailed || secondStatus === 410, `expected second POST to fail or return 410, got ${secondStatus}`);

  assert.equal(await waitForExit(child), 0);
});
