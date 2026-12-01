// Shared helpers for the I/O tests: a real server on an ephemeral port over a temp project directory.
// Everything here is SYNTHETIC: hook payloads are shaped after the spec, not recorded from Claude Code.

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DISPLAY_NAME, NAME, STATE_DIR } from '../../src/name.mjs';
import { createServer } from '../../src/server/http.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const SECRET_HEADER = `X-${DISPLAY_NAME}-Secret`;
export const SID = 'sess-1';

export function tmpDir(prefix = 'af-io-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** A project directory with the shipped agents and flow copied in. */
export function makeProject({ agents = true } = {}) {
  const dir = tmpDir();
  if (agents) {
    const to = path.join(dir, '.claude', 'agents', NAME);
    fs.mkdirSync(to, { recursive: true });
    fs.cpSync(path.join(ROOT, 'template', 'agents'), to, { recursive: true });
  }
  return dir;
}

/** Plain http request; returns { status, headers, text, json }. */
export function raw(port, { method = 'GET', path: p = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const h = { ...headers };
    if (data) h['content-length'] = data.length;
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json;
        try {
          json = JSON.parse(text);
        } catch {
          json = undefined;
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end(data ?? undefined);
  });
}

export async function boot(opts = {}) {
  const projectDir = opts.projectDir ?? makeProject();
  const server = createServer({ projectDir, port: 0, panelDir: opts.panelDir ?? path.join(projectDir, 'no-panel'), idleMs: 3_600_000, ...opts });
  await server.start();
  const port = server.port;
  const host = `127.0.0.1:${port}`;
  const t = {
    projectDir,
    server,
    port,
    runtimeDir: path.join(projectDir, STATE_DIR),
    /** POST /hook/<event> with the right secret. */
    hook: (event, payload, extra = {}) =>
      raw(port, { method: 'POST', path: `/hook/${event}`, headers: { 'content-type': 'application/json', [SECRET_HEADER]: server.secret, ...extra }, body: payload }),
    /** POST /cli/<command> with the right secret. */
    cli: (command, body = {}) =>
      raw(port, { method: 'POST', path: `/cli/${command}`, headers: { 'content-type': 'application/json', [SECRET_HEADER]: server.secret }, body }),
    /** Panel API call with the right token, Host and no Origin. */
    api: (method, p, body, headers = {}) =>
      raw(port, { method, path: p, headers: { host, authorization: `Bearer ${server.token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, body }),
    events: () => {
      try {
        return fs
          .readFileSync(path.join(projectDir, STATE_DIR, 'events.jsonl'), 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l));
      } catch {
        return [];
      }
    },
    state: () => JSON.parse(fs.readFileSync(path.join(projectDir, STATE_DIR, 'state.json'), 'utf8')),
    payload: (extra = {}) => ({ session_id: SID, cwd: projectDir, transcript_path: 't.jsonl', ...extra }),
    /** Attach SID with a /antfarm prompt. */
    attach: () => t.hook('UserPromptSubmit', t.payload({ hook_event_name: 'UserPromptSubmit', prompt: `/${NAME} build a thing` })),
    /** Start a subagent instance. */
    startAgent: (id, type) => t.hook('SubagentStart', t.payload({ hook_event_name: 'SubagentStart', agent_id: id, agent_type: type })),
    close: async () => {
      await server.stop();
      fs.rmSync(projectDir, { recursive: true, force: true });
    },
  };
  return t;
}

/** Run a node script as a child process. Resolves { code, stdout, stderr, ms }. */
export function runNode(args, { env = {}, input, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const e = { ...process.env, ...env };
    for (const k of Object.keys(e)) if (e[k] === undefined) delete e[k];
    const t0 = Date.now();
    const child = spawn(process.execPath, args, { env: e, cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr, ms: Date.now() - t0 }));
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}

/** Start a node child without waiting; returns { done: Promise<result>, kill }. */
export function spawnNode(args, opts = {}) {
  let child;
  const done = new Promise((resolve, reject) => {
    const e = { ...process.env, ...(opts.env ?? {}) };
    for (const k of Object.keys(e)) if (e[k] === undefined) delete e[k];
    child = spawn(process.execPath, args, { env: e, cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  return { done, kill: () => child.kill() };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Poll until fn() returns something truthy. */
export async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('condition not met in time');
    await sleep(15);
  }
}
