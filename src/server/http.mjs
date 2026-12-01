// The HTTP layer: hook and CLI routes (shared secret), panel API (token, Host and Origin checks),
// SSE, static files. Node built-ins only, bound to 127.0.0.1.
//
// route() and applyEffects() are called back to back in the same tick (see router.mjs); everything
// else here is plumbing: persistence, broadcasting, long polls and the guards of spec 7.6 and 10.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { asList, parseFrontmatter, removeField, serialiseFrontmatter, setField } from '../frontmatter.mjs';
import { DEFAULT_PORT, DISPLAY_NAME, NAME, STATE_DIR } from '../name.mjs';
import { createEventLog, deriveState, writeState } from './events.mjs';
import { formatErrors, loadFlow, saveFlow } from './flow.mjs';
import { DisabledAgents, ORCHESTRATOR_ID } from './disabled.mjs';
import { Gates } from './gates.mjs';
import { Inbox } from './inbox.mjs';
import { Lineage } from './lineage.mjs';
import { PauseRegistry } from './pause.mjs';
import { PowersCatalog } from './powers.mjs';
import { applyEffects, route } from './router.mjs';
import { SessionRegistry } from './sessions.mjs';
import { stripHandback, subagentTranscriptPath } from './transcripts.mjs';

export const SECRET_HEADER = `X-${DISPLAY_NAME}-Secret`;
export const DEFAULT_IDLE_MS = 60 * 60 * 1000;
export const MAX_WAIT_MS = 9 * 60 * 1000;
const HEARTBEAT_MS = 25_000;
const MAX_MEMORY_EVENTS = 20_000;
const MAX_HOOK_BODY = 8 * 1024 * 1024;
const MAX_API_BODY = 2 * 1024 * 1024;
const KEY_TTL_MS = 30 * 60 * 1000;

const ID_RE = /^[a-z][a-z0-9-]*$/;
const SKILL_RE = /^[a-z0-9][a-z0-9:_-]*$/;
const SKILL_POWER_PREFIX = 'skill:';
const OPAQUE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const ITEM_ID_RE = /^[a-z]+_[a-z0-9]+$/;
const EPHEMERAL_KINDS = new Set(['gate_opened', 'gate_decided', 'question', 'answer', 'human_message', 'message_delivered']);
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};
const PLACEHOLDER = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${DISPLAY_NAME}</title></head>
<body><h1>${DISPLAY_NAME}</h1><p>The panel is not built yet. The server is running and the API is available.</p></body></html>
`;

class HttpError extends Error {
  /** @param {number} status @param {string} message */
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** @param {unknown} x @returns {x is Record<string, any>} */
const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const clip = (s, n) => {
  const one = String(s ?? '').replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};
const hasControl = (s) => /[\x00-\x08\x0a-\x1f\x7f]/.test(s);

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let over = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        over = true;
        chunks.length = 0;
      } else if (!over) chunks.push(c);
    });
    req.on('end', () => (over ? reject(new HttpError(413, 'request body too large')) : resolve(Buffer.concat(chunks))));
    req.on('error', reject);
  });
}

/** Parse a JSON body; throws HttpError 400 when it is not a JSON object. */
function parseJsonObject(buf) {
  if (buf.length === 0) return {};
  let v;
  try {
    v = JSON.parse(buf.toString('utf8'));
  } catch {
    throw new HttpError(400, 'body is not valid JSON');
  }
  if (!isObj(v)) throw new HttpError(400, 'body must be a JSON object');
  return v;
}

/**
 * @param {{ projectDir: string, port?: number, panelDir?: string, clock?: () => number, idleMs?: number,
 *   maxWaitMs?: number, holdCapMs?: number, heartbeatMs?: number, onIdle?: () => void, onStop?: () => void }} opts
 *   maxWaitMs: server-side cap of gate/ask long polls. holdCapMs: cap of a held PreToolUse.
 *   onIdle / onStop: called after the server stopped itself (idle shutdown, or POST /cli/stop).
 */
export function createServer(opts) {
  const projectDir = path.resolve(opts.projectDir);
  const runtimeDir = path.join(projectDir, STATE_DIR);
  const agentsDir = path.join(projectDir, '.claude', 'agents', NAME);
  const skillsDir = path.join(projectDir, '.claude', 'skills');
  const panelDir = path.resolve(opts.panelDir ?? fileURLToPath(new URL('../panel/', import.meta.url)));
  const clock = opts.clock ?? Date.now;
  const idleMs = opts.idleMs ?? DEFAULT_IDLE_MS;
  const maxWaitMs = Math.min(opts.maxWaitMs ?? MAX_WAIT_MS, MAX_WAIT_MS);
  const holdCapMs = opts.holdCapMs ?? Infinity;
  const heartbeatMs = opts.heartbeatMs ?? HEARTBEAT_MS;
  const wantedPort = opts.port ?? DEFAULT_PORT;
  const token = crypto.randomBytes(24).toString('hex');
  const secret = crypto.randomBytes(32).toString('hex');
  const serverJson = path.join(runtimeDir, 'server.json');

  const log = createEventLog(runtimeDir, { clock });
  /** @type {any[]} */
  let memory = [];
  let dirty = false;
  let lastState = null;
  /** @type {Set<string>} "sid|agent_id|agent_type" touched since the last flush */
  const touched = new Set();
  /** @type {Map<string, { session_id: string, agent_type?: string, transcript?: string }>} */
  const instances = new Map();
  /** @type {Map<string, object>} suggestion id -> what approval applies */
  const suggestionMeta = new Map();
  /** @type {Map<string, { id: string, at: number }>} CLI retry key -> gate or question id */
  const retryKeys = new Map();
  /** @type {Map<string, string>} */
  const directives = new Map();
  /** @type {Set<http.ServerResponse>} */
  const sseClients = new Set();
  /** @type {Set<() => void>} */
  const waiters = new Set();
  let busy = 0;

  const sessions = new SessionRegistry();
  const inbox = new Inbox();
  const pause = new PauseRegistry();
  const powers = new PowersCatalog(agentsDir);
  const lineage = new Lineage();
  const gates = new Gates();
  const disabled = new DisabledAgents();

  function broadcast(name, data) {
    const frame = `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of sseClients) {
      try {
        c.write(frame);
      } catch {
        sseClients.delete(c);
      }
    }
  }

  const events = {
    append(input) {
      const ev = log.append(input);
      memory.push(ev);
      if (memory.length > MAX_MEMORY_EVENTS) memory = memory.slice(-MAX_MEMORY_EVENTS);
      dirty = true;
      if (ev.agent_id && ev.session_id) touched.add(`${ev.session_id}|${ev.agent_id}|${ev.agent_type ?? ''}`);
      broadcast('event', ev);
      if (ev.kind === 'phase') broadcast('phase', { session_id: ev.session_id, phase: ev.data?.phase ?? ev.phase, step: ev.data?.step, reason: ev.data?.reason });
      return ev;
    },
  };
  // The router reads the flow through ctx.flow. flow.json is read on demand, so a PUT /api/flow applies to the
  // next delegation without a restart; an unreadable or invalid file gives null and the rule does not deny.
  const flowSource = { get: () => loadFlow(runtimeDir).flow };
  const stores = { sessions, inbox, pause, powers, lineage, gates, disabled, events, flow: flowSource };

  /** Append an event from an API action; never throws. */
  function emit(fields) {
    try {
      return events.append(fields);
    } catch {
      return null;
    }
  }

  /** Rewrite state.json if anything changed and tell SSE clients which agents moved. */
  function flush() {
    if (!dirty) return;
    dirty = false;
    try {
      lastState = deriveState(memory);
      writeState(runtimeDir, lastState);
      for (const key of touched) {
        const [sid, agentId, agentType] = key.split('|');
        const inst = lastState.sessions[sid]?.active.find((a) => a.agent_id === agentId);
        broadcast('agent', { session_id: sid, agent_id: agentId, agent_type: agentType || undefined, status: inst?.status ?? 'done' });
      }
    } catch {
      // state.json is rebuildable from the events; a failed write must not break a hook.
    }
    touched.clear();
  }

  function snapshot() {
    return {
      v: 1,
      state: lastState ?? deriveState(memory),
      sessions: sessions.list(),
      items: gates.list(),
      paused: pause.list(),
      messages: inbox.list(),
      events: memory.slice(-200),
    };
  }

  // ---- idle shutdown (D17)
  let idleTimer = null;
  function touchIdle() {
    if (!running) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (busy > 0) return touchIdle();
      stop().then(() => opts.onIdle?.());
    }, idleMs);
    idleTimer.unref?.();
  }

  function noteActivity(payload) {
    const sid = isObj(payload) && typeof payload.session_id === 'string' ? payload.session_id : '';
    if (!sid || !sessions.isAttached(sid)) return;
    touchIdle();
    if (typeof payload.agent_id === 'string' && payload.agent_id) {
      const prev = instances.get(payload.agent_id) ?? { session_id: sid };
      prev.agent_type = typeof payload.agent_type === 'string' ? payload.agent_type : prev.agent_type;
      // agent_transcript_path comes only with SubagentStop; before that the path is derived from the session's.
      if (payload.hook_event_name === 'SubagentStop' && typeof payload.agent_transcript_path === 'string') prev.transcript = payload.agent_transcript_path;
      else if (!prev.transcript) prev.transcript = subagentTranscriptPath(payload.transcript_path, payload.agent_id) ?? undefined;
      instances.delete(payload.agent_id);
      instances.set(payload.agent_id, prev);
      if (instances.size > 500) instances.delete(instances.keys().next().value);
    }
  }

  // ---- hook route
  async function handleHook(eventName, payload) {
    const now = clock();
    if (isObj(payload) && payload.hook_event_name === undefined) payload.hook_event_name = eventName;
    const r = route(eventName, payload, { ...stores, now });
    applyEffects(stores, r.effects);
    noteActivity(payload);
    flush();
    if (!r.hold) return r.response;
    busy += 1;
    try {
      const ms = Math.max(0, Math.min(r.hold.deadline - now, holdCapMs));
      const outcome = await pause.wait(r.hold.recipient, ms);
      const branch = outcome === 'resumed' ? r.hold.onResume : r.hold.onTimeout;
      applyEffects(stores, branch.effects);
      flush();
      return branch.response;
    } finally {
      busy -= 1;
    }
  }

  // ---- CLI route
  function resolveSession(body) {
    if (typeof body.session_id === 'string' && OPAQUE_ID_RE.test(body.session_id)) return body.session_id;
    return sessions.attached()[0]?.id;
  }
  const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
  const actorOf = (body, sid) => ({
    ...(sid ? { session_id: sid } : {}),
    ...(typeof body.agent_id === 'string' && OPAQUE_ID_RE.test(body.agent_id) ? { agent_id: body.agent_id } : {}),
    ...(typeof body.agent_type === 'string' && ID_RE.test(body.agent_type) ? { agent_type: body.agent_type } : {}),
  });

  /** Wait until an item is decided, the wait ends, the client leaves or the server stops. */
  function longPoll(res, item, waitMs) {
    busy += 1;
    return new Promise((resolve) => {
      let unsub = null;
      let done = false;
      const finish = (r) => {
        if (done) return;
        done = true;
        busy -= 1;
        clearTimeout(timer);
        unsub?.();
        res.off('close', onClose);
        waiters.delete(onStop);
        resolve(r);
      };
      const onClose = () => finish('aborted');
      const onStop = () => finish('stopped');
      const timer = setTimeout(() => finish('timeout'), waitMs);
      res.on('close', onClose);
      waiters.add(onStop);
      unsub = gates.subscribe(item.id, () => finish('done'));
    });
  }

  function waitMsOf(body) {
    const n = Number(body.wait_ms);
    return Number.isFinite(n) && n >= 0 ? Math.min(n, maxWaitMs) : maxWaitMs;
  }

  /** Reuse the open (or just decided, not yet collected) item of a retried command. */
  function retryItem(key) {
    const hit = retryKeys.get(key);
    if (!hit) return null;
    const item = gates.get(hit.id);
    if (!item || (item.status === 'decided' && clock() - hit.at > KEY_TTL_MS)) {
      retryKeys.delete(key);
      return null;
    }
    return item;
  }

  async function waitAndReply(res, key, item, body, reply) {
    const outcome = await longPoll(res, item, waitMsOf(body));
    if (outcome === 'stopped') return res.destroy();
    if (outcome === 'aborted') return undefined;
    if (outcome === 'timeout') return sendJson(res, 200, { status: 'timeout', id: item.id });
    retryKeys.delete(key);
    return sendJson(res, 200, reply(item));
  }

  async function handleCli(command, body, res) {
    const now = clock();
    const sid = resolveSession(body);
    switch (command) {
      case 'status':
        return sendJson(res, 200, { status: 'ok', port: port(), pid: process.pid, attached: sessions.attached().map((s) => s.id), pending: gates.openCounts() });
      case 'stop':
        sendJson(res, 200, { status: 'ok' });
        setImmediate(() => stop().then(() => opts.onStop?.()));
        return undefined;
      case 'phase': {
        const id = body.id;
        if (typeof id !== 'string' || !ID_RE.test(id) || id.length > 64) throw new HttpError(400, 'phase id must match ^[a-z][a-z0-9-]*$');
        if (!sid) return sendJson(res, 409, { status: 'no_session', message: 'no attached session' });
        const step = typeof body.step === 'string' && /^[\w./ -]{1,20}$/.test(body.step) ? body.step : undefined;
        const reason = str(body.reason, 500);
        sessions.setPhase(sid, id, step);
        events.append({ kind: 'phase', session_id: sid, phase: id, summary: clip(`Phase ${id}${reason ? `: ${reason}` : ''}`, 160), data: { phase: id, step, reason } });
        flush();
        return sendJson(res, 200, { status: 'ok' });
      }
      case 'gate': {
        const label = body.id;
        if (typeof label !== 'string' || !ID_RE.test(label) || label.length > 64) throw new HttpError(400, 'gate id must match ^[a-z][a-z0-9-]*$');
        const key = `${sid ?? ''}|gate|${label}`;
        let item = retryItem(key);
        if (!item) {
          item = gates.open({ kind: 'gate', title: str(body.title, 200) || label, file: str(body.file, 500) || undefined, ...actorOf(body, sid), ts: now });
          retryKeys.set(key, { id: item.id, at: now });
          events.append({ kind: 'gate_opened', ...actorOf(body, sid), summary: clip(`Gate: ${item.title}`, 160), data: { id: item.id, label, title: item.title, file: item.file } });
          broadcast('gate', item);
          flush();
        }
        return waitAndReply(res, key, item, body, (it) => ({ status: it.decision, id: it.id, comment: it.answer ?? '' }));
      }
      case 'ask': {
        const question = str(body.question, 4000).trim();
        if (!question) throw new HttpError(400, 'question must not be empty');
        const key = `${sid ?? ''}|ask|${crypto.createHash('sha1').update(question).digest('hex')}`;
        let item = retryItem(key);
        if (!item) {
          item = gates.open({ kind: 'question', title: clip(question, 120), text: question, ...actorOf(body, sid), ts: now });
          retryKeys.set(key, { id: item.id, at: now });
          events.append({ kind: 'question', ...actorOf(body, sid), summary: clip(`Question: ${question}`, 160), data: { id: item.id, text: question } });
          broadcast('question', item);
          flush();
        }
        return waitAndReply(res, key, item, body, (it) => ({ status: 'answered', id: it.id, answer: it.answer ?? '' }));
      }
      case 'suggest-agent': {
        const content = str(body.content, 100_000);
        const parsed = parseAgentContent(content);
        if (parsed.error) throw new HttpError(400, parsed.error);
        return openSuggestion(res, body, sid, now, { title: `New agent: ${parsed.agent.id}`, text: content, meta: { type: 'agent', agent: parsed.agent }, summary: `Suggested agent ${parsed.agent.id}` });
      }
      case 'suggest-skill': {
        const source = str(body.source, 500).trim();
        if (!source) throw new HttpError(400, 'a skill source is required');
        const reason = str(body.reason, 2000);
        return openSuggestion(res, body, sid, now, { title: `Skill: ${clip(source, 150)}`, text: reason, meta: { type: 'skill', source }, summary: `Suggested skill ${clip(source, 100)}` });
      }
      case 'request-power': {
        const agent = body.agent;
        const power = str(body.power, 200).trim();
        if (typeof agent !== 'string' || !ID_RE.test(agent)) throw new HttpError(400, 'agent must match ^[a-z][a-z0-9-]*$');
        if (!power || hasControl(power)) throw new HttpError(400, 'a power is required');
        if (power.startsWith(SKILL_POWER_PREFIX) && !SKILL_RE.test(power.slice(SKILL_POWER_PREFIX.length))) throw new HttpError(400, 'a skill name must match ^[a-z0-9][a-z0-9:_-]*$');
        return openSuggestion(res, body, sid, now, { title: `Power for ${agent}: ${power}`, text: str(body.reason, 2000), meta: { type: 'power', agent, power }, summary: `${agent} asks for ${power}` });
      }
      default:
        throw new HttpError(404, 'unknown command');
    }
  }

  function openSuggestion(res, body, sid, now, { title, text, meta, summary }) {
    const item = gates.open({ kind: 'suggestion', title, text, ...actorOf(body, sid), ts: now });
    suggestionMeta.set(item.id, meta);
    events.append({ kind: 'suggestion', ...actorOf(body, sid), summary: clip(summary, 160), data: { id: item.id, type: meta.type, title } });
    broadcast('suggestion', item);
    flush();
    return sendJson(res, 200, { status: 'ok', id: item.id });
  }

  // ---- agents
  function agentPath(id) {
    if (typeof id !== 'string' || !ID_RE.test(id) || id.length > 64) throw new HttpError(400, 'invalid agent id');
    return path.join(agentsDir, `${id}.md`);
  }

  function readAgentFile(id) {
    const file = agentPath(id);
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      throw new HttpError(404, 'no such agent');
    }
    return { file, doc: parseFrontmatter(text) };
  }

  function agentView(id, doc) {
    const tools = asList(doc.data.tools);
    return {
      id,
      name: typeof doc.data.name === 'string' ? doc.data.name : id,
      description: typeof doc.data.description === 'string' ? doc.data.description : '',
      tools: tools.length ? tools : null,
      disallowedTools: asList(doc.data.disallowedTools),
      model: typeof doc.data.model === 'string' ? doc.data.model : null,
      skills: asList(doc.data.skills),
      enabled: !disabled.has(id),
      directive: directives.get(id) ?? '',
      prompt: doc.body,
    };
  }

  function cleanList(v, field, { required } = {}) {
    const list = Array.isArray(v) ? v : typeof v === 'string' ? asList(v) : null;
    if (!list) throw new HttpError(400, `${field} must be a list of strings`);
    const out = [];
    for (const raw of list) {
      const s = typeof raw === 'string' ? raw.trim() : '';
      if (!s || s.length > 200 || /[,\x00-\x1f\x7f]/.test(s)) throw new HttpError(400, `${field} has an invalid entry`);
      if (!out.includes(s)) out.push(s);
    }
    if (required && out.length === 0) {
      throw new HttpError(400, `${field} must not be empty: an agent with no tools field gets every tool`);
    }
    return out;
  }
  function cleanSkills(v) {
    const list = cleanList(v, 'skills');
    for (const name of list) if (!SKILL_RE.test(name)) throw new HttpError(400, `skill name "${name}" must match ^[a-z0-9][a-z0-9:_-]*$`);
    return list;
  }
  function cleanModel(v) {
    if (typeof v !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:\-[\]]{0,79}$/.test(v)) throw new HttpError(400, 'invalid model');
    return v;
  }
  function cleanDescription(v) {
    if (typeof v !== 'string' || !v.trim() || v.length > 1000 || hasControl(v)) throw new HttpError(400, 'description must be one non-empty line');
    return v.trim();
  }
  function cleanPrompt(v) {
    if (typeof v !== 'string' || v.length > 100_000) throw new HttpError(400, 'prompt must be a string up to 100000 characters');
    return v;
  }

  function persistDirectives() {
    try {
      writeAtomic(path.join(runtimeDir, 'directives.json'), `${JSON.stringify(Object.fromEntries(directives), null, 2)}\n`);
    } catch {
      // The directive stays in memory.
    }
  }

  function persistDisabled() {
    try {
      writeAtomic(path.join(runtimeDir, 'disabled.json'), `${JSON.stringify(disabled.list(), null, 2)}\n`);
    } catch {
      // The switch stays in memory.
    }
  }

  function updateAgent(id, body) {
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled must be true or false');
      if (id === ORCHESTRATOR_ID && !body.enabled) throw new HttpError(400, 'the orchestrator cannot be switched off');
    }
    const { file, doc: parsed } = readAgentFile(id);
    if (!parsed.hasFrontmatter) throw new HttpError(422, 'the agent file has no front matter');
    let doc = parsed;
    const changed = [];
    const set = (key, value) => {
      doc = setField(doc, key, value);
      changed.push(key);
    };
    const setOrRemove = (key, list) => {
      if (list.length === 0) {
        doc = removeField(doc, key);
        changed.push(key);
      } else set(key, list);
    };
    if (body.tools !== undefined) set('tools', cleanList(body.tools, 'tools', { required: true }));
    if (body.disallowedTools !== undefined) setOrRemove('disallowedTools', cleanList(body.disallowedTools, 'disallowedTools'));
    if (body.skills !== undefined) setOrRemove('skills', cleanSkills(body.skills));
    if (body.model !== undefined) set('model', cleanModel(body.model));
    if (body.description !== undefined) set('description', cleanDescription(body.description));
    if (body.prompt !== undefined) {
      const p = cleanPrompt(body.prompt);
      doc = { ...doc, body: p === '' || p.endsWith('\n') ? p : `${p}\n` };
      changed.push('prompt');
    }
    if (body.directive !== undefined) {
      if (typeof body.directive !== 'string' || body.directive.length > 4000) throw new HttpError(400, 'directive must be a string up to 4000 characters');
      const text = body.directive.trim();
      if (text) directives.set(id, text);
      else directives.delete(id);
      powers.setDirective(id, text);
      persistDirectives();
      changed.push('directive');
    }
    if (body.enabled !== undefined && id !== ORCHESTRATOR_ID) {
      if (disabled.set(id, !body.enabled)) {
        persistDisabled();
        changed.push('enabled');
      }
    }
    if (changed.some((c) => c !== 'directive' && c !== 'enabled')) {
      writeAtomic(file, serialiseFrontmatter(doc));
      powers.cache.delete(id); // do not rely on mtime resolution
    }
    if (changed.length) {
      const e = emit({
        kind: 'power_changed',
        agent_type: id,
        summary: `Changed ${changed.join(', ')} of ${id}`,
        data: { agent_type: id, changed, ...(changed.includes('enabled') ? { enabled: !disabled.has(id) } : {}), ...(changed.includes('model') ? { model: doc.data.model } : {}) },
      });
      if (e) broadcast('agent', { agent_type: id, changed });
      flush();
    }
    return agentView(id, doc);
  }

  /**
   * Approval of a `skill:<name>` power: add the skill to the agent's `skills` front matter and nothing else.
   * It applies the next time the agent is invoked. Other powers (tools, models) stay manual.
   */
  function applySkillPower(agent, name) {
    try {
      if (!SKILL_RE.test(name)) return { ok: false, error: 'invalid skill name' };
      const current = agentView(agent, readAgentFile(agent).doc).skills;
      if (current.includes(name)) return { ok: true, agent, skill: name, unchanged: true };
      updateAgent(agent, { skills: [...current, name] });
      return { ok: true, agent, skill: name };
    } catch (e) {
      return { ok: false, error: e instanceof HttpError ? e.message : 'could not add the skill' };
    }
  }

  /** Create <id>.md; refuses to overwrite. */
  function createAgent(spec) {
    const file = agentPath(spec.id);
    let doc = parseFrontmatter('---\n---\n');
    doc = setField(doc, 'name', spec.id);
    doc = setField(doc, 'description', cleanDescription(spec.description));
    doc = setField(doc, 'tools', cleanList(spec.tools, 'tools', { required: true }).join(', '));
    if (spec.model !== undefined) doc = setField(doc, 'model', cleanModel(spec.model));
    const skills = spec.skills === undefined ? [] : cleanSkills(spec.skills);
    if (skills.length) doc = setField(doc, 'skills', skills.join(', '));
    const prompt = spec.prompt === undefined ? '' : cleanPrompt(spec.prompt);
    doc = { ...doc, body: prompt === '' || prompt.endsWith('\n') ? prompt : `${prompt}\n` };
    fs.mkdirSync(agentsDir, { recursive: true });
    try {
      fs.writeFileSync(file, serialiseFrontmatter(doc), { flag: 'wx' });
    } catch (e) {
      if (e.code === 'EEXIST') throw new HttpError(409, `agent ${spec.id} already exists`);
      throw e;
    }
    powers.cache.delete(spec.id);
    emit({ kind: 'agent_created', agent_type: spec.id, summary: `Created agent ${spec.id}`, data: { agent_type: spec.id } });
    flush();
    return agentView(spec.id, doc);
  }

  /** Only whitelisted fields of a suggested agent file are kept (no hooks, no MCP servers). */
  function parseAgentContent(content) {
    const doc = parseFrontmatter(content);
    if (!doc.hasFrontmatter) return { error: 'the agent file needs front matter' };
    const id = doc.data.name;
    if (typeof id !== 'string' || !ID_RE.test(id) || id.length > 64) return { error: 'name must match ^[a-z][a-z0-9-]*$' };
    const tools = asList(doc.data.tools);
    if (!tools.length) return { error: 'tools must list at least one tool' };
    if (typeof doc.data.description !== 'string' || !doc.data.description.trim()) return { error: 'description is required' };
    const agent = { id, description: doc.data.description, tools, prompt: doc.body };
    if (typeof doc.data.model === 'string') agent.model = doc.data.model;
    const skills = asList(doc.data.skills);
    if (skills.length) agent.skills = skills;
    return { agent };
  }

  function listAgentIds() {
    try {
      return fs
        .readdirSync(agentsDir)
        .filter((f) => f.endsWith('.md') && ID_RE.test(f.slice(0, -3)))
        .map((f) => f.slice(0, -3))
        .sort();
    } catch {
      return [];
    }
  }

  function listSkills() {
    let names;
    try {
      names = fs.readdirSync(skillsDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const out = [];
    for (const d of names) {
      if (!d.isDirectory() || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(d.name)) continue;
      let description = '';
      try {
        const doc = parseFrontmatter(fs.readFileSync(path.join(skillsDir, d.name, 'SKILL.md'), 'utf8'));
        if (typeof doc.data.description === 'string') description = clip(doc.data.description, 300);
      } catch {
        // A folder without SKILL.md is still listed.
      }
      out.push({ id: d.name, description });
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }

  // ---- transcripts
  const EMPTY_SUMMARY = () => ({ available: false, message_count: 0, usage: null, messages: [], thinking: [], thinking_available: false, thinking_blocks: 0, skipped: 0 });

  function summariseTranscript(file) {
    const out = EMPTY_SUMMARY();
    let fd;
    try {
      if (!path.isAbsolute(file) || !/\.jsonl?$/i.test(file)) return out;
      const st = fs.statSync(file);
      if (!st.isFile()) return out;
      const cap = 8 * 1024 * 1024;
      const len = Math.min(st.size, cap);
      const buf = Buffer.alloc(len);
      fd = fs.openSync(file, 'r');
      fs.readSync(fd, buf, 0, len, st.size - len);
      let text = buf.toString('utf8');
      if (st.size > cap) text = text.slice(text.indexOf('\n') + 1);
      out.available = true;
      const usageKeys = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'];
      // One API message is written as one line per content block, all with the same message.id and the same
      // usage (output_tokens grows). Count each message once, with the usage of its last line.
      /** @type {Map<string, any>} */
      const usageById = new Map();
      const loose = [];
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        let o;
        try {
          o = JSON.parse(line);
        } catch {
          out.skipped += 1;
          continue;
        }
        if (!isObj(o)) {
          out.skipped += 1;
          continue;
        }
        const m = isObj(o.message) ? o.message : o;
        const u = isObj(m.usage) ? m.usage : isObj(o.usage) ? o.usage : null;
        if (u) {
          if (typeof m.id === 'string' && m.id) usageById.set(m.id, u);
          else loose.push(u);
        }
        if (Array.isArray(m.content)) {
          for (const b of m.content) {
            if (!isObj(b) || b.type !== 'thinking') continue;
            out.thinking_blocks += 1;
            if (typeof b.thinking === 'string' && b.thinking.trim()) {
              out.thinking_available = true;
              out.thinking.push(b.thinking.slice(0, 2000));
            }
          }
        }
        const role = typeof m.role === 'string' ? m.role : typeof o.type === 'string' ? o.type : null;
        const content = m.content ?? o.content ?? o.text;
        const msg = contentText(content);
        if (role && (msg || content !== undefined)) {
          out.message_count += 1;
          out.messages.push({ role, text: msg.slice(0, 2000) });
        }
      }
      out.messages = out.messages.slice(-200);
      out.thinking = out.thinking.slice(-50);
      const usage = Object.fromEntries(usageKeys.map((k) => [k, 0]));
      let sawUsage = false;
      for (const u of [...usageById.values(), ...loose]) {
        for (const k of usageKeys) {
          if (Number.isFinite(u[k])) {
            usage[k] += u[k];
            sawUsage = true;
          }
        }
      }
      if (sawUsage) out.usage = usage;
    } catch {
      out.skipped += 1;
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
    return out;
  }

  /**
   * The text of a message content: a string, or blocks. A tool_result block carries its text in `content`, a
   * string or (every subagent hand-back) an array of text blocks, so descend.
   */
  function contentText(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content
      .map((b) => {
        if (typeof b === 'string') return b;
        if (!isObj(b)) return '';
        if (typeof b.text === 'string') return b.text;
        if (b.type === 'tool_result' || b.content !== undefined) return stripHandback(contentText(b.content));
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }

  function agentContext(id, url) {
    const wanted = url.searchParams.get('instance');
    let inst = null;
    let instId = null;
    if (wanted !== null) {
      if (!OPAQUE_ID_RE.test(wanted)) throw new HttpError(400, 'invalid instance id');
      inst = instances.get(wanted) ?? null;
      instId = wanted;
    } else if (instances.has(id)) {
      inst = instances.get(id);
      instId = id;
    } else {
      for (const [k, v] of [...instances].reverse()) {
        if (v.agent_type === id && v.transcript) {
          inst = v;
          instId = k;
          break;
        }
      }
    }
    const summary = inst?.transcript ? summariseTranscript(inst.transcript) : EMPTY_SUMMARY();
    return { id, instance: inst ? { agent_id: instId, agent_type: inst.agent_type ?? null, session_id: inst.session_id } : null, ...summary };
  }

  // ---- panel API
  const api = [];
  const on = (method, re, fn) => api.push({ method, re, fn });

  on('GET', /^\/api\/state$/, () => snapshot());
  // The panel's history: the last events in memory, optionally for one session and/or agent type.
  on('GET', /^\/api\/events$/, ({ url }) => {
    const q = url.searchParams;
    const sid = q.get('session_id');
    const type = q.get('agent_type');
    if (sid !== null && !OPAQUE_ID_RE.test(sid)) throw new HttpError(400, 'invalid session_id');
    if (type !== null && !ID_RE.test(type)) throw new HttpError(400, 'invalid agent_type');
    const n = Number(q.get('limit') ?? 500);
    const limit = Number.isInteger(n) && n > 0 ? Math.min(n, 5000) : 500;
    const list = memory.filter((e) => (sid === null || !e.session_id || e.session_id === sid) && (type === null || e.agent_type === type));
    return { events: list.slice(-limit) };
  });
  on('GET', /^\/api\/sessions$/, () => ({ sessions: sessions.list() }));
  on('POST', /^\/api\/sessions\/([^/]+)\/attach$/, ({ m, body }) => {
    const sid = decodeURIComponent(m[1]);
    if (!OPAQUE_ID_RE.test(sid) || !sessions.get(sid)) throw new HttpError(404, 'unknown session');
    const detach = body.attached === false || body.detach === true;
    if (detach) sessions.detach(sid);
    else sessions.attach(sid);
    emit({ kind: 'session', session_id: sid, summary: detach ? 'Session detached' : 'Session attached', data: { action: detach ? 'detach' : 'attach', via: 'panel' } });
    if (!detach) touchIdle();
    flush();
    return { ok: true, session: sessions.get(sid) };
  });

  on('GET', /^\/api\/agents$/, () => ({
    agents: listAgentIds().flatMap((id) => {
      try {
        return [agentView(id, readAgentFile(id).doc)];
      } catch {
        return [];
      }
    }),
  }));
  on('POST', /^\/api\/agents$/, ({ body }) => {
    if (typeof body.id !== 'string') throw new HttpError(400, 'invalid agent id');
    return { status: 201, body: createAgent(body) };
  });
  on('PUT', /^\/api\/agents\/([^/]+)$/, ({ m, body }) => updateAgent(decodeURIComponent(m[1]), body));
  on('GET', /^\/api\/agents\/([^/]+)\/context$/, ({ m, url }) => {
    const id = decodeURIComponent(m[1]);
    if (!ID_RE.test(id) && !OPAQUE_ID_RE.test(id)) throw new HttpError(400, 'invalid agent id');
    return agentContext(id, url);
  });

  on('POST', /^\/api\/messages$/, ({ body }) => {
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text || text.length > 8000) throw new HttpError(400, 'text must be 1 to 8000 characters');
    const target = parseTarget(body.target);
    let sid = typeof body.session_id === 'string' && OPAQUE_ID_RE.test(body.session_id) ? body.session_id : undefined;
    if (!sid && target.kind === 'instance') sid = instances.get(target.agent_id)?.session_id;
    if (!sid && target.kind === 'orchestrator') sid = sessions.attached()[0]?.id;
    const msg = inbox.add({ text, target, ...(sid ? { session_id: sid } : {}), ts: clock() });
    emit({ kind: 'human_message', ...(sid ? { session_id: sid } : {}), summary: clip(text, 160), data: { message_id: msg.id, target, text: text.slice(0, 2000) } });
    flush();
    return { ok: true, message: msg };
  });

  on('POST', /^\/api\/pause$/, ({ body }) => {
    const target = parseTarget(body.target);
    const resume = body.action === 'resume' || body.paused === false;
    if (!resume && body.action !== undefined && body.action !== 'pause') throw new HttpError(400, 'action must be pause or resume');
    const hit = [...instances]
      .filter(([k, v]) => target.kind === 'all' || (target.kind === 'instance' && k === target.agent_id) || (target.kind === 'agent_type' && v.agent_type === target.agent_type))
      .map(([agent_id, v]) => ({ agent_id, ...v }));
    if (resume) pause.resume(target);
    else pause.pause(target, clock());
    for (const i of hit) {
      emit({ kind: resume ? 'resumed' : 'paused', session_id: i.session_id, agent_id: i.agent_id, agent_type: i.agent_type, summary: resume ? 'Resumed by the human' : 'Paused by the human', data: { target, by: 'human' } });
    }
    if (hit.length === 0) emit({ kind: resume ? 'resumed' : 'paused', summary: `${resume ? 'Resumed' : 'Paused'} ${target.kind}`, data: { target, by: 'human' } });
    flush();
    return { ok: true, paused: pause.list() };
  });

  on('POST', /^\/api\/gates\/([^/]+)\/decision$/, ({ m, body }) => {
    const id = decodeURIComponent(m[1]);
    if (!ITEM_ID_RE.test(id)) throw new HttpError(400, 'invalid id');
    if (gates.get(id)?.kind !== 'gate') throw new HttpError(404, 'no such gate');
    const comment = typeof body.comment === 'string' ? body.comment.slice(0, 4000) : undefined;
    const r = gates.decide(id, { decision: body.decision, comment, ts: clock() });
    if (!r.ok) throw decisionError(r.error);
    events.append({ kind: 'gate_decided', ...itemActor(r.item), summary: `Gate ${r.item.decision}: ${clip(r.item.title, 100)}`, data: { id, decision: r.item.decision, comment } });
    broadcast('gate', r.item);
    flush();
    return { ok: true, item: r.item };
  });

  on('POST', /^\/api\/questions\/([^/]+)\/answer$/, ({ m, body }) => {
    const id = decodeURIComponent(m[1]);
    if (!ITEM_ID_RE.test(id)) throw new HttpError(400, 'invalid id');
    if (gates.get(id)?.kind !== 'question') throw new HttpError(404, 'no such question');
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text || text.length > 8000) throw new HttpError(400, 'text must be 1 to 8000 characters');
    const r = gates.answer(id, { text, ts: clock() });
    if (!r.ok) throw decisionError(r.error);
    events.append({ kind: 'answer', ...itemActor(r.item), summary: clip(`Answer: ${text}`, 160), data: { id, text: text.slice(0, 2000) } });
    broadcast('question', r.item);
    flush();
    return { ok: true, item: r.item };
  });

  on('POST', /^\/api\/suggestions\/([^/]+)\/decision$/, ({ m, body }) => {
    const id = decodeURIComponent(m[1]);
    if (!ITEM_ID_RE.test(id)) throw new HttpError(400, 'invalid id');
    if (gates.get(id)?.kind !== 'suggestion') throw new HttpError(404, 'no such suggestion');
    const comment = typeof body.comment === 'string' ? body.comment.slice(0, 4000) : undefined;
    const r = gates.decide(id, { decision: body.decision, comment, ts: clock() });
    if (!r.ok) throw decisionError(r.error);
    let applied = null;
    const meta = suggestionMeta.get(id);
    if (r.item.decision === 'approved' && meta?.type === 'agent') {
      try {
        applied = { ok: true, agent: createAgent(meta.agent).id };
      } catch (e) {
        applied = { ok: false, error: e instanceof HttpError ? e.message : 'could not create the agent' };
      }
    }
    if (r.item.decision === 'approved' && meta?.type === 'power' && meta.power.startsWith(SKILL_POWER_PREFIX)) {
      applied = applySkillPower(meta.agent, meta.power.slice(SKILL_POWER_PREFIX.length));
    }
    events.append({ kind: 'suggestion', ...itemActor(r.item), summary: `Suggestion ${r.item.decision}: ${clip(r.item.title, 100)}`, data: { id, decision: r.item.decision, comment, applied } });
    broadcast('suggestion', r.item);
    flush();
    return { ok: true, item: r.item, applied };
  });

  on('GET', /^\/api\/flow$/, () => {
    const { flow, errors } = loadFlow(runtimeDir);
    return { flow, errors };
  });
  on('PUT', /^\/api\/flow$/, ({ body }) => {
    const flow = isObj(body.flow) && body.phases === undefined ? body.flow : body;
    const known = listAgentIds();
    const r = saveFlow(runtimeDir, flow, known.length ? { knownAgents: known } : {});
    if (!r.ok) return { status: 422, body: { ok: false, errors: r.errors, message: formatErrors(r.errors) } };
    emit({ kind: 'flow_changed', summary: 'Flow saved', data: { phases: flow.phases.length, links: flow.phases.reduce((n, ph) => n + (ph.links?.length ?? 0), 0) } });
    broadcast('flow', { flow });
    flush();
    return { ok: true };
  });
  on('GET', /^\/api\/skills$/, () => ({ skills: listSkills() }));

  function parseTarget(t) {
    if (!isObj(t)) throw new HttpError(400, 'target is required');
    switch (t.kind) {
      case 'all':
      case 'orchestrator':
        return { kind: t.kind };
      case 'instance':
        if (typeof t.agent_id !== 'string' || !OPAQUE_ID_RE.test(t.agent_id)) throw new HttpError(400, 'invalid agent_id');
        return { kind: 'instance', agent_id: t.agent_id };
      case 'agent_type':
        if (typeof t.agent_type !== 'string' || !ID_RE.test(t.agent_type)) throw new HttpError(400, 'invalid agent_type');
        return { kind: 'agent_type', agent_type: t.agent_type };
      default:
        throw new HttpError(400, 'invalid target kind');
    }
  }
  const itemActor = (item) => ({
    ...(item.session_id ? { session_id: item.session_id } : {}),
    ...(item.agent_id ? { agent_id: item.agent_id } : {}),
    ...(item.agent_type ? { agent_type: item.agent_type } : {}),
  });
  function decisionError(code) {
    if (code === 'not_found') return new HttpError(404, 'not found');
    if (code === 'already_decided') return new HttpError(409, 'already decided');
    return new HttpError(400, code === 'invalid_decision' ? 'invalid decision' : 'wrong kind of item');
  }

  // ---- guards
  let allowedHosts = new Set();
  let allowedOrigins = new Set();

  function checkLocalHostAndOrigin(req) {
    if (!allowedHosts.has(String(req.headers.host ?? '').toLowerCase())) throw new HttpError(403, 'bad Host header');
    const origin = req.headers.origin;
    if (origin !== undefined && !allowedOrigins.has(String(origin).toLowerCase())) throw new HttpError(403, 'bad Origin header');
  }

  function checkToken(req, url, allowQuery) {
    const auth = req.headers.authorization;
    let got = typeof auth === 'string' && /^Bearer /i.test(auth) ? auth.slice(7).trim() : null;
    if (got === null && allowQuery) got = url.searchParams.get('token');
    if (typeof got !== 'string' || !safeEqual(got, token)) throw new HttpError(401, 'missing or wrong token');
  }

  function checkSecret(req) {
    if (req.headers.origin !== undefined) throw new HttpError(403, 'Origin header not allowed');
    const got = req.headers[SECRET_HEADER.toLowerCase()];
    if (typeof got !== 'string' || !safeEqual(got, secret)) throw new HttpError(401, 'missing or wrong secret');
    if (req.method !== 'POST') throw new HttpError(405, 'POST only');
    if (!/^application\/json\s*(;|$)/i.test(String(req.headers['content-type'] ?? ''))) throw new HttpError(415, 'application/json only');
  }

  // ---- request handling
  function headers(extra = {}) {
    return { 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': CSP, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', ...extra };
  }
  function sendJson(res, status, obj) {
    if (res.headersSent || res.destroyed) return;
    const text = JSON.stringify(obj);
    res.writeHead(status, headers({ 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) }));
    res.end(text);
  }

  async function handle(req, res) {
    let url;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      return sendJson(res, 400, { error: 'bad URL' });
    }
    const p = url.pathname;
    const isHook = p.startsWith('/hook/');
    try {
      if (isHook || p.startsWith('/cli/')) {
        checkSecret(req);
        const name = decodeURIComponent(p.slice(isHook ? 6 : 5));
        const buf = await readBody(req, MAX_HOOK_BODY);
        if (isHook) {
          let payload;
          try {
            if (!/^[A-Za-z]{1,40}$/.test(name)) throw new Error('bad event name');
            payload = JSON.parse(buf.toString('utf8'));
            return sendJson(res, 200, await handleHook(name, payload));
          } catch {
            return sendJson(res, 200, {}); // hooks never block on error
          }
        }
        let body;
        try {
          body = parseJsonObject(buf);
          return await handleCli(name, body, res);
        } catch (e) {
          if (e instanceof HttpError) return sendJson(res, e.status, { status: 'error', message: e.message });
          return sendJson(res, 500, { status: 'error', message: 'internal error' });
        }
      }
      if (p.startsWith('/api/')) return await handleApi(req, res, url);
      return handleStatic(req, res, url);
    } catch (e) {
      if (e instanceof HttpError) return sendJson(res, e.status, isHook ? {} : { error: e.message });
      return sendJson(res, isHook ? 200 : 500, isHook ? {} : { error: 'internal error' });
    }
  }

  async function handleApi(req, res, url) {
    checkLocalHostAndOrigin(req);
    const isStream = req.method === 'GET' && url.pathname === '/api/stream';
    checkToken(req, url, isStream);
    if (isStream) return openStream(req, res);
    const route_ = api.find((r) => r.method === req.method && r.re.test(url.pathname));
    if (!route_) {
      if (api.some((r) => r.re.test(url.pathname))) throw new HttpError(405, 'method not allowed');
      throw new HttpError(404, 'not found');
    }
    let body = {};
    if (req.method === 'POST' || req.method === 'PUT') {
      if (!/^application\/json\s*(;|$)/i.test(String(req.headers['content-type'] ?? ''))) throw new HttpError(415, 'application/json only');
      body = parseJsonObject(await readBody(req, MAX_API_BODY));
    }
    const out = route_.fn({ m: route_.re.exec(url.pathname), body, url });
    if (isObj(out) && typeof out.status === 'number' && 'body' in out) return sendJson(res, out.status, out.body);
    return sendJson(res, 200, out);
  }

  function openStream(req, res) {
    req.socket.setTimeout(0);
    res.writeHead(200, headers({ 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' }));
    res.write(`retry: 3000\nevent: snapshot\ndata: ${JSON.stringify(snapshot())}\n\n`);
    sseClients.add(res);
    res.on('close', () => sseClients.delete(res));
  }

  function handleStatic(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method not allowed');
    checkLocalHostAndOrigin(req);
    let rel;
    try {
      rel = decodeURIComponent(url.pathname);
    } catch {
      throw new HttpError(400, 'bad path');
    }
    if (rel.includes('\0') || rel.includes('\\')) throw new HttpError(400, 'bad path');
    const clean = path.posix.normalize(`/${rel}`);
    let file = path.resolve(panelDir, `.${clean}`);
    if (file !== panelDir && !file.startsWith(panelDir + path.sep)) throw new HttpError(403, 'forbidden');
    try {
      if (fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
    } catch {
      // handled below
    }
    let real;
    try {
      real = fs.realpathSync(file);
      const root = fs.realpathSync(panelDir);
      if (real !== root && !real.startsWith(root + path.sep)) throw new HttpError(403, 'forbidden');
      if (!fs.statSync(real).isFile()) throw new Error('not a file');
    } catch (e) {
      if (e instanceof HttpError) throw e;
      if (clean === '/' || clean === '/index.html') return sendHtml(res, req, PLACEHOLDER);
      throw new HttpError(404, 'not found');
    }
    const type = TYPES[path.extname(real).toLowerCase()] ?? 'application/octet-stream';
    if (path.basename(real) === 'index.html') return sendHtml(res, req, fs.readFileSync(real, 'utf8'));
    const data = fs.readFileSync(real);
    res.writeHead(200, headers({ 'Content-Type': type, 'Content-Length': data.length }));
    return res.end(req.method === 'HEAD' ? undefined : data);
  }

  function sendHtml(res, req, html) {
    const out = Buffer.from(html.replaceAll('__PANEL_TOKEN__', token), 'utf8');
    res.writeHead(200, headers({ 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': out.length }));
    res.end(req.method === 'HEAD' ? undefined : out);
  }

  // ---- lifecycle
  /** @type {http.Server | null} */
  let server = null;
  let running = false;
  let heartbeat = null;
  const port = () => (server?.address() && typeof server.address() === 'object' ? server.address().port : wantedPort);

  async function start() {
    if (running) return;
    fs.mkdirSync(runtimeDir, { recursive: true });
    const prev = readJson(serverJson);
    if (prev && prev.pid !== process.pid && pidAlive(prev.pid)) {
      throw new Error(`${DISPLAY_NAME} is already running for this project (pid ${prev.pid}, port ${prev.port}). Stop it with "${NAME} stop".`);
    }
    // Restore attachments and phases; gates, questions and messages live in memory only, so they are not replayed.
    const old = log.replay();
    for (const [sid, s] of Object.entries(deriveState(old).sessions)) {
      if (!s.attached) continue;
      sessions.see(sid, { ts: 0 });
      sessions.attach(sid);
      if (s.phase) sessions.setPhase(sid, s.phase, s.step ?? undefined);
    }
    memory = old.filter((e) => !EPHEMERAL_KINDS.has(e.kind)).slice(-MAX_MEMORY_EVENTS);
    const saved = readJson(path.join(runtimeDir, 'directives.json'));
    if (isObj(saved)) {
      for (const [id, text] of Object.entries(saved)) {
        if (ID_RE.test(id) && typeof text === 'string' && text) {
          directives.set(id, text);
          powers.setDirective(id, text);
        }
      }
    }

    const savedOff = readJson(path.join(runtimeDir, 'disabled.json'));
    if (Array.isArray(savedOff)) for (const id of savedOff) if (typeof id === 'string' && ID_RE.test(id)) disabled.set(id, true);

    const secretFile = path.join(runtimeDir, 'secret');
    try {
      fs.rmSync(secretFile, { force: true });
    } catch {
      // ignore
    }
    fs.writeFileSync(secretFile, secret, { mode: 0o600 });
    try {
      fs.chmodSync(secretFile, 0o600);
    } catch {
      // Not supported on every platform.
    }

    server = http.createServer((req, res) => {
      handle(req, res).catch(() => sendJson(res, 500, { error: 'internal error' }));
    });
    await new Promise((resolve, reject) => {
      server.once('error', (e) => {
        server = null;
        reject(e.code === 'EADDRINUSE' ? new Error(`Port ${wantedPort} is already in use. Stop the other process or choose another port (--port N).`) : e);
      });
      server.listen(wantedPort, '127.0.0.1', resolve);
    });
    const actual = port();
    allowedHosts = new Set([`localhost:${actual}`, `127.0.0.1:${actual}`]);
    allowedOrigins = new Set([`http://localhost:${actual}`, `http://127.0.0.1:${actual}`]);
    running = true;
    writeAtomic(serverJson, `${JSON.stringify({ port: actual, pid: process.pid, started: new Date(clock()).toISOString() })}\n`);
    dirty = true;
    flush();
    server.on('error', () => {});
    heartbeat = setInterval(() => {
      for (const c of sseClients) {
        try {
          c.write(': heartbeat\n\n');
        } catch {
          sseClients.delete(c);
        }
      }
    }, heartbeatMs);
    heartbeat.unref?.();
    touchIdle();
  }

  async function stop() {
    if (!running && !server) return;
    running = false;
    clearTimeout(idleTimer);
    clearInterval(heartbeat);
    try {
      const info = readJson(serverJson);
      if (info && info.pid === process.pid) fs.rmSync(serverJson, { force: true });
    } catch {
      // ignore
    }
    for (const w of [...waiters]) w();
    for (const w of pause.waiters.splice(0)) w.resolve('timeout');
    for (const c of sseClients) c.end();
    sseClients.clear();
    const s = server;
    server = null;
    if (!s) return;
    await new Promise((resolve) => {
      s.close(() => resolve());
      s.closeAllConnections?.();
    });
  }

  return {
    start,
    stop,
    get port() {
      return port();
    },
    get url() {
      return `http://127.0.0.1:${port()}/`;
    },
    token,
    secret,
  };
}
