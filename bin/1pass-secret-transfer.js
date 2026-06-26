#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, chmod, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';

const DEFAULT_MAX_BYTES = 1024 * 1024;
const SHUTDOWN_AFTER_CONSUME_MS = 750;

function usage(exitCode = 0) {
  const text = `Usage:
  1pass-secret-transfer send <file> [--host <ip>] [--port <port>] [--pin <pin>]
  1pass-secret-transfer receive --out <file> [--host <ip>] [--port <port>] [--pin <pin>] [--max-bytes <bytes>]

Defaults:
  --host        Discovered with: tailscale ip -4
  --port        0 (ask the OS for a free port)
  --once        Always on: one successful transfer consumes the URL

Local test/development example:
  1pass-secret-transfer send ./secret.txt --host 127.0.0.1
`;
  (exitCode === 0 ? console.log : console.error)(text);
  process.exit(exitCode);
}

function nextValue(argv, index, key) {
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) {
    throw new Error(`Missing value for --${key}`);
  }
  return value;
}

function parsePositiveInteger(value, name, allowZero = false) {
  if (!/^\d+$/.test(String(value))) {
    throw new Error(`--${name} must be an integer`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < (allowZero ? 0 : 1)) {
    throw new Error(`--${name} is out of range`);
  }
  return parsed;
}

function parseArgs(argv) {
  const opts = { port: 0, maxBytes: DEFAULT_MAX_BYTES };
  const positional = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
      continue;
    }
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }

    const equal = arg.indexOf('=');
    const key = arg.slice(2, equal === -1 ? undefined : equal);
    const inlineValue = equal === -1 ? undefined : arg.slice(equal + 1);
    const value = () => {
      if (inlineValue !== undefined) return inlineValue;
      const next = nextValue(argv, i, key);
      i += 1;
      return next;
    };

    switch (key) {
      case 'host':
        opts.host = value();
        break;
      case 'port':
        opts.port = parsePositiveInteger(value(), key, true);
        break;
      case 'out':
        opts.out = value();
        break;
      case 'pin':
        opts.pin = value();
        if (opts.pin.length === 0) throw new Error('--pin cannot be empty');
        break;
      case 'max-bytes':
        opts.maxBytes = parsePositiveInteger(value(), key);
        break;
      case 'once':
        opts.once = true;
        break;
      default:
        throw new Error(`Unknown option: --${key}`);
    }
  }

  return { command: positional.shift(), positional, opts };
}

function isIPv4(value) {
  return /^(?:\d{1,3}\.){3}\d{1,3}$/.test(value) && value.split('.').every((part) => Number(part) <= 255);
}

function assertSafeBindHost(host) {
  const normalized = host.toLowerCase().replace(/^\[(.*)\]$/, '$1');
  if (normalized === '0.0.0.0' || normalized === '::' || normalized === '') {
    throw new Error('Refusing to bind to a wildcard/public host. Use a Tailscale IP or --host 127.0.0.1 for local testing.');
  }
}

function discoverTailscaleIPv4() {
  let output;
  try {
    output = execFileSync('tailscale', ['ip', '-4'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    throw new Error('Could not discover a Tailscale IPv4 address with `tailscale ip -4`. Start Tailscale or pass --host 127.0.0.1 for local testing.');
  }
  const ip = output.trim().split(/\s+/).find(isIPv4);
  if (!ip) {
    throw new Error('`tailscale ip -4` did not return an IPv4 address. Pass --host explicitly.');
  }
  return ip;
}

function resolveBindHost(opts) {
  const host = opts.host || discoverTailscaleIPv4();
  assertSafeBindHost(host);
  return host;
}

function randomToken() {
  return randomBytes(24).toString('base64url');
}

function hostForUrl(host) {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

function noStore(headers = {}) {
  return {
    'Cache-Control': 'no-store, max-age=0',
    Pragma: 'no-cache',
    Expires: '0',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  };
}

function sendText(res, status, text, headers = {}) {
  res.writeHead(status, noStore({ 'Content-Type': 'text/plain; charset=utf-8', ...headers }));
  res.end(text);
}

function sendHtml(res, status, html) {
  res.writeHead(status, noStore({ 'Content-Type': 'text/html; charset=utf-8' }));
  res.end(html);
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function encodeRFC5987(value) {
  return encodeURIComponent(value)
    .replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

function contentDisposition(filename) {
  const fallback = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\\r\n]/g, '_') || 'secret';
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeRFC5987(filename)}`;
}

function methodNotAllowed(res, allowed) {
  sendText(res, 405, 'Method not allowed.\n', { Allow: allowed.join(', ') });
}

function safeEquals(a, b) {
  const left = Buffer.from(String(a ?? ''), 'utf8');
  const right = Buffer.from(String(b ?? ''), 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

async function readBody(req, maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      req.destroy();
      const error = new Error(`Request body is larger than ${maxBytes} bytes`);
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function formParams(req, body) {
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (!contentType.includes('application/x-www-form-urlencoded')) return null;
  return new URLSearchParams(body);
}

async function suppliedPin(req, url, maxBytes) {
  const header = req.headers['x-secret-pin'];
  if (header !== undefined) return Array.isArray(header) ? header[0] : header;
  if (req.method === 'POST') {
    const body = await readBody(req, maxBytes);
    const params = formParams(req, body);
    return params ? params.get('pin') : body;
  }
  return url.searchParams.get('pin');
}

function downloadPinForm(route, filename) {
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Download ${escapeHtml(filename)}</title>
<h1>Download ${escapeHtml(filename)}</h1>
<form method="post" action="${escapeHtml(route)}" autocomplete="off">
  <label>PIN <input name="pin" type="password" autofocus required></label>
  <button type="submit">Download once</button>
</form>
<p>This URL can be used once. Do not paste secrets into chat.</p>
</html>`;
}

function receiveForm(route, pinEnabled) {
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Submit secret once</title>
<h1>Submit secret once</h1>
<form method="post" action="${escapeHtml(route)}" autocomplete="off">
  ${pinEnabled ? '<label>PIN <input name="pin" type="password" required></label><br>' : ''}
  <label>Secret<br><textarea name="secret" rows="12" cols="72" autofocus required spellcheck="false"></textarea></label><br>
  <button type="submit">Submit once</button>
</form>
<p>The receiver writes this to a local file. Do not paste secrets into Slack.</p>
</html>`;
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      resolve();
    });
  });
}

function installSignalHandlers(server) {
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

function scheduleShutdown(server) {
  if (server.shutdownTimer) return;
  server.shutdownTimer = setTimeout(() => {
    server.close(() => {});
  }, SHUTDOWN_AFTER_CONSUME_MS);
  server.shutdownTimer.unref();
}

async function serveFile(file, opts) {
  const absoluteFile = path.resolve(file);
  const info = await stat(absoluteFile);
  if (!info.isFile()) throw new Error(`${file} is not a regular file`);

  const host = resolveBindHost(opts);
  const token = randomToken();
  const filename = path.basename(absoluteFile) || 'secret';
  const route = `/s/${token}/${encodeURIComponent(filename)}`;
  let consumed = false;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${hostForUrl(host)}`);
    if (url.pathname !== route) {
      sendText(res, 404, 'Not found.\n');
      return;
    }
    if (consumed) {
      sendText(res, 410, 'Gone. This transfer URL has already been consumed.\n');
      return;
    }

    try {
      if (opts.pin) {
        if (req.method === 'GET') {
          sendHtml(res, 200, downloadPinForm(route, filename));
          return;
        }
        if (req.method !== 'POST') {
          methodNotAllowed(res, ['GET', 'POST']);
          return;
        }
        const pin = await suppliedPin(req, url, 16 * 1024);
        if (!safeEquals(pin, opts.pin)) {
          sendText(res, 403, 'Forbidden.\n');
          return;
        }
      } else if (req.method !== 'GET' && req.method !== 'HEAD') {
        methodNotAllowed(res, ['GET', 'HEAD']);
        return;
      }

      const headers = noStore({
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(info.size),
        'Content-Disposition': contentDisposition(filename),
      });

      if (req.method === 'HEAD') {
        res.writeHead(200, headers);
        res.end();
        return;
      }

      consumed = true;
      res.writeHead(200, headers);
      const stream = createReadStream(absoluteFile);
      stream.on('error', () => res.destroy());
      res.on('close', () => scheduleShutdown(server));
      stream.pipe(res);
    } catch (error) {
      sendText(res, error.statusCode || 500, `${error.message}\n`);
    }
  });

  server.requestTimeout = 2 * 60 * 1000;
  installSignalHandlers(server);
  await listen(server, opts.port, host);
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : opts.port;
  const url = `http://${hostForUrl(host)}:${actualPort}${route}`;
  console.log(`URL: ${url}`);
  if (opts.pin) console.log('PIN enabled: share the PIN separately, not in Slack.');
  console.log('Waiting for one successful download. Press Ctrl+C to cancel.');
}

async function outputPathMustNotExist(outPath) {
  try {
    await access(outPath);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  throw new Error(`Refusing to overwrite existing file: ${outPath}`);
}

async function receiveSecret(out, opts) {
  const absoluteOut = path.resolve(out);
  await outputPathMustNotExist(absoluteOut);
  const parentInfo = await stat(path.dirname(absoluteOut));
  if (!parentInfo.isDirectory()) throw new Error(`Output parent is not a directory: ${path.dirname(absoluteOut)}`);

  const host = resolveBindHost(opts);
  const token = randomToken();
  const route = `/r/${token}`;
  let consumed = false;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${hostForUrl(host)}`);
    if (url.pathname !== route) {
      sendText(res, 404, 'Not found.\n');
      return;
    }
    if (consumed) {
      sendText(res, 410, 'Gone. This receive URL has already been consumed.\n');
      return;
    }
    if (req.method === 'GET') {
      sendHtml(res, 200, receiveForm(route, Boolean(opts.pin)));
      return;
    }
    if (req.method !== 'POST') {
      methodNotAllowed(res, ['GET', 'POST']);
      return;
    }

    try {
      const body = await readBody(req, opts.maxBytes);
      const params = formParams(req, body);
      const pin = req.headers['x-secret-pin'] || (params ? params.get('pin') : url.searchParams.get('pin'));
      if (opts.pin && !safeEquals(pin, opts.pin)) {
        sendText(res, 403, 'Forbidden.\n');
        return;
      }
      const secret = params ? params.get('secret') : body;
      if (secret === null || secret === '') {
        sendText(res, 400, 'Missing secret.\n');
        return;
      }

      await writeFile(absoluteOut, secret, { flag: 'wx', mode: 0o600 });
      await chmod(absoluteOut, 0o600).catch(() => {});
      consumed = true;
      sendText(res, 200, `Saved ${Buffer.byteLength(secret)} bytes.\n`);
      scheduleShutdown(server);
    } catch (error) {
      sendText(res, error.statusCode || 500, `${error.message}\n`);
    }
  });

  server.requestTimeout = 2 * 60 * 1000;
  installSignalHandlers(server);
  await listen(server, opts.port, host);
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : opts.port;
  const url = `http://${hostForUrl(host)}:${actualPort}${route}`;
  console.log(`URL: ${url}`);
  if (opts.pin) console.log('PIN enabled: share the PIN separately, not in Slack.');
  console.log(`Waiting for one secret. Output: ${absoluteOut}`);
}

async function main() {
  const { command, positional, opts } = parseArgs(process.argv.slice(2));
  if (opts.help || !command) usage(0);

  if (command === 'send') {
    if (positional.length !== 1) usage(1);
    await serveFile(positional[0], opts);
    return;
  }

  if (command === 'receive') {
    if (positional.length !== 0 || !opts.out) usage(1);
    await receiveSecret(opts.out, opts);
    return;
  }

  usage(1);
}

main().catch((error) => {
  console.error(`Error: ${error.message}`);
  process.exitCode = 1;
});
