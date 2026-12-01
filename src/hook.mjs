// Command hook bridge. Usage: node hook.mjs <Event>   (the hook payload arrives on stdin)
//
// Never gets in the way: whatever happens, the exit code is 0 and nothing goes to stderr.
// Start-up time is the cost that matters, so only node:fs and node:path load on the fast path;
// node:http is imported only once a live server is known to exist.

import fs from 'node:fs';
import path from 'node:path';
import { DISPLAY_NAME, STATE_DIR } from './name.mjs';

const PRE_TOOL_TIMEOUT_MS = 590_000;
const OTHER_TIMEOUT_MS = 4_000;
const LOG_MAX_BYTES = 100 * 1024;

const event = process.argv[2] || '';

function done() {
  process.exit(0);
}

function logError(dir, message) {
  try {
    const file = path.join(dir, STATE_DIR, 'hook-errors.log');
    try {
      if (fs.statSync(file).size > LOG_MAX_BYTES) fs.renameSync(file, `${file}.1`);
    } catch {
      // No log yet.
    }
    fs.appendFileSync(file, `${new Date().toISOString()} ${event || '?'} ${String(message).slice(0, 500)}\n`);
  } catch {
    // Nowhere to report; stay silent.
  }
}

/** The live server of a project directory, or null (no server.json, or its pid is gone). */
function liveServer(dir) {
  let info;
  try {
    info = JSON.parse(fs.readFileSync(path.join(dir, STATE_DIR, 'server.json'), 'utf8'));
    process.kill(info.pid, 0);
  } catch (e) {
    if (!(e && e.code === 'EPERM')) return null; // EPERM: the process exists but is not ours
  }
  return info && Number.isInteger(info.port) ? info : null;
}

function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks)));
    process.stdin.on('error', () => resolve(Buffer.concat(chunks)));
  });
}

async function main() {
  if (!/^[A-Za-z]{1,40}$/.test(event)) return done();
  let dir = process.env.CLAUDE_PROJECT_DIR;
  let body = null;
  if (!dir) {
    // No environment variable: the payload's cwd is the next best guess, which needs stdin first.
    body = await readStdin();
    try {
      const cwd = JSON.parse(body.toString('utf8')).cwd;
      if (typeof cwd === 'string' && cwd) dir = cwd;
    } catch {
      // Not JSON; fall through to process.cwd().
    }
    dir = dir || process.cwd();
  }
  const info = liveServer(dir); // fast path: nothing running, nothing to do
  if (!info) return done();

  const timeoutMs = event === 'PreToolUse' ? PRE_TOOL_TIMEOUT_MS : OTHER_TIMEOUT_MS;
  setTimeout(() => {
    logError(dir, `timeout after ${timeoutMs} ms`);
    done();
  }, timeoutMs + 500).unref();

  let secret;
  try {
    secret = fs.readFileSync(path.join(dir, STATE_DIR, 'secret'), 'utf8').trim();
  } catch (e) {
    logError(dir, `cannot read secret: ${e.code ?? e.message}`);
    return done();
  }
  if (body === null) body = await readStdin();

  const { default: http } = await import('node:http');
  await new Promise((resolve) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: info.port,
        path: `/hook/${event}`,
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': body.length, [`x-${DISPLAY_NAME.toLowerCase()}-secret`]: secret },
      },
      (res) => {
        const out = [];
        res.on('data', (c) => out.push(c));
        res.on('end', () => {
          try {
            if (res.statusCode !== 200) throw new Error(`server answered ${res.statusCode}`);
            const j = JSON.parse(Buffer.concat(out).toString('utf8'));
            if (j && typeof j === 'object' && !Array.isArray(j) && Object.keys(j).length > 0) {
              process.stdout.write(JSON.stringify(j), () => resolve());
              return;
            }
          } catch (e) {
            logError(dir, e.message);
          }
          resolve();
        });
        res.on('error', (e) => {
          logError(dir, e.message);
          resolve();
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      logError(dir, `no answer within ${timeoutMs} ms`);
      req.destroy();
      resolve();
    });
    req.on('error', (e) => {
      logError(dir, e.message);
      resolve();
    });
    req.end(body);
  });
  done();
}

main().catch((e) => {
  try {
    logError(process.env.CLAUDE_PROJECT_DIR || process.cwd(), e && e.message);
  } finally {
    done();
  }
});
