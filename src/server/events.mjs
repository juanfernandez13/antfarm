// Append-only event log (events.jsonl) with size rotation, replay, and derivation of state.json.
// All functions take the directory explicitly; nothing here reads global state.

import fs from 'node:fs';
import path from 'node:path';

export const EVENTS_FILE = 'events.jsonl';
export const STATE_FILE = 'state.json';
export const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
export const DEFAULT_KEEP = 3;

/**
 * @typedef {'prompt'|'session'|'agent_start'|'delegation'|'tool'|'tool_result'|'response'|'human_message'|
 *   'message_delivered'|'denied'|'paused'|'resumed'|'permission_wait'|'compact'|'phase'|'gate_opened'|
 *   'gate_decided'|'question'|'answer'|'suggestion'|'power_changed'|'flow_changed'|'agent_created'} EventKind
 *
 * @typedef {object} AntEvent
 * @property {1} v
 * @property {string} id
 * @property {string} ts           ISO 8601
 * @property {string} [session_id]
 * @property {string} [agent_id]
 * @property {string} [agent_type]
 * @property {string} [parent_id]
 * @property {string} [phase]
 * @property {EventKind} kind
 * @property {string} [summary]
 * @property {Record<string, any>} [data]
 *
 * @typedef {Omit<AntEvent, 'v'|'id'|'ts'> & {ts?: string}} EventInput
 *
 * @typedef {object} ActiveInstance
 * @property {string} agent_id
 * @property {string} agent_type
 * @property {string} status   'running' | 'tool' | 'waiting' | 'paused'
 *
 * @typedef {object} SessionState
 * @property {boolean} attached
 * @property {string|null} phase
 * @property {string|null} step
 * @property {boolean} finished  the main session stopped with no background work in flight
 * @property {ActiveInstance[]} active
 * @property {number} pending_gates
 * @property {number} pending_questions
 * @property {number} pending_messages
 *
 * @typedef {{ v: 1, sessions: Record<string, SessionState> }} StateFile
 */

/**
 * Create an event log in a directory.
 * @param {string} dir  Directory that holds events.jsonl (created on first append).
 * @param {{ maxBytes?: number, keep?: number, clock?: () => number }} [opts]
 *   maxBytes: rotate before an append that would pass this size. keep: rotated files kept
 *   (events.jsonl.1 is the newest). clock: epoch ms source, injectable for tests.
 */
export function createEventLog(dir, opts = {}) {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const keep = Math.max(1, opts.keep ?? DEFAULT_KEEP);
  const clock = opts.clock ?? Date.now;
  const file = path.join(dir, EVENTS_FILE);
  let lastMs = 0;
  let seq = 0;

  /** Sortable id: time (ms, base 36) + per-process sequence + random tail for cross-process uniqueness. */
  function nextId(ms) {
    if (ms === lastMs) seq += 1;
    else {
      lastMs = ms;
      seq = 0;
    }
    const rnd = Math.floor(Math.random() * 36 ** 3).toString(36).padStart(3, '0');
    return `ev_${ms.toString(36).padStart(9, '0')}${seq.toString(36).padStart(3, '0')}${rnd}`;
  }

  function rotate() {
    for (let i = keep; i >= 1; i--) {
      const from = i === 1 ? file : `${file}.${i - 1}`;
      const to = `${file}.${i}`;
      if (!fs.existsSync(from)) continue;
      if (i === keep && fs.existsSync(to)) fs.rmSync(to);
      fs.renameSync(from, to);
    }
  }

  return {
    file,
    /**
     * Append one event. Fills v, id and ts; drops undefined fields.
     * @param {EventInput} input
     * @returns {AntEvent}
     */
    append(input) {
      const ms = clock();
      /** @type {any} */
      const ev = { v: 1, id: nextId(ms), ts: input.ts ?? new Date(ms).toISOString() };
      for (const [k, v] of Object.entries(input)) if (v !== undefined && k !== 'ts') ev[k] = v;
      const line = `${JSON.stringify(ev)}\n`;
      fs.mkdirSync(dir, { recursive: true });
      let size = 0;
      try {
        size = fs.statSync(file).size;
      } catch {
        size = 0;
      }
      if (size > 0 && size + Buffer.byteLength(line) > maxBytes) rotate();
      fs.appendFileSync(file, line);
      return ev;
    },
    /**
     * Replay every event still on disk, oldest first (rotated files included).
     * @param {{ includeRotated?: boolean }} [o]
     * @returns {AntEvent[]}
     */
    replay(o = {}) {
      const files = [];
      if (o.includeRotated !== false) for (let i = keep; i >= 1; i--) files.push(`${file}.${i}`);
      files.push(file);
      return files.flatMap((f) => replayFile(f));
    },
  };
}

/**
 * Read one JSONL file. Missing files give []; malformed lines are skipped, never thrown.
 * @param {string} file
 * @returns {AntEvent[]}
 */
export function replayFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const ev = JSON.parse(line);
      if (ev && typeof ev === 'object' && typeof ev.kind === 'string') out.push(ev);
    } catch {
      // A torn last line after a crash is expected; skip it.
    }
  }
  return out;
}

const KIND_STATUS = {
  agent_start: 'running',
  tool: 'tool',
  tool_result: 'running',
  paused: 'paused',
  resumed: 'running',
  permission_wait: 'waiting',
};

/**
 * Derive state.json from events. Pure.
 * Gates and questions are matched by data.id (gate_opened/gate_decided, question/answer);
 * messages by data.message_id (human_message/message_delivered). A message without a session
 * counts for every attached session. An 'all' message counts as delivered once any recipient got it.
 * @param {Iterable<AntEvent>} events
 * @returns {StateFile}
 */
export function deriveState(events) {
  /** @type {Record<string, SessionState>} */
  const sessions = {};
  /** @type {Map<string, Map<string, ActiveInstance>>} */
  const active = new Map();
  const gates = new Map();
  const questions = new Map();
  const messages = new Map();
  const get = (sid) => {
    if (!sessions[sid]) {
      sessions[sid] = { attached: false, phase: null, step: null, finished: false, active: [], pending_gates: 0, pending_questions: 0, pending_messages: 0 };
      active.set(sid, new Map());
    }
    return sessions[sid];
  };

  for (const ev of events) {
    const sid = ev.session_id;
    const d = ev.data ?? {};
    if (ev.kind === 'human_message') {
      messages.set(d.message_id ?? ev.id, { sid: sid ?? null, done: false });
      continue;
    }
    if (ev.kind === 'message_delivered') {
      for (const id of [d.message_id, ...(Array.isArray(d.message_ids) ? d.message_ids : [])]) {
        if (id && messages.has(id)) messages.get(id).done = true;
      }
      continue;
    }
    if (!sid) continue;
    const s = get(sid);
    switch (ev.kind) {
      case 'session':
        if (d.action === 'attach') s.attached = true;
        if (d.action === 'detach') s.attached = false;
        break;
      case 'phase':
        s.phase = d.phase ?? ev.phase ?? s.phase;
        if (d.step !== undefined) s.step = d.step;
        break;
      case 'gate_opened':
        gates.set(d.id ?? ev.id, { sid, open: true });
        break;
      case 'gate_decided':
        if (gates.has(d.id)) gates.get(d.id).open = false;
        break;
      case 'question':
        questions.set(d.id ?? ev.id, { sid, open: true });
        break;
      case 'answer':
        if (questions.has(d.id)) questions.get(d.id).open = false;
        break;
      case 'response':
        if (ev.agent_id) active.get(sid).delete(ev.agent_id);
        // The main session is finished only on a Stop with no background work in flight (data.final).
        else s.finished = d.final !== false;
        break;
      case 'prompt':
        // Any prompt, including a task notification that wakes the session, starts a new turn.
        s.finished = false;
        break;
      default: {
        const status = KIND_STATUS[ev.kind];
        if (status && ev.agent_id) {
          const cur = active.get(sid).get(ev.agent_id);
          active.get(sid).set(ev.agent_id, { agent_id: ev.agent_id, agent_type: ev.agent_type ?? cur?.agent_type ?? '', status });
        }
      }
    }
  }
  for (const [sid, s] of Object.entries(sessions)) {
    s.active = [...active.get(sid).values()];
    s.pending_gates = [...gates.values()].filter((g) => g.sid === sid && g.open).length;
    s.pending_questions = [...questions.values()].filter((q) => q.sid === sid && q.open).length;
    s.pending_messages = [...messages.values()].filter((m) => !m.done && (m.sid === sid || (m.sid === null && s.attached))).length;
  }
  return { v: 1, sessions };
}

/**
 * Write state.json atomically (temp file then rename) so the statusline never reads a torn file.
 * @param {string} dir
 * @param {StateFile} state
 */
export function writeState(dir, state) {
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, STATE_FILE);
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state)}\n`);
  fs.renameSync(tmp, target);
}

/**
 * Read state.json; null when missing or unreadable.
 * @param {string} dir
 * @returns {StateFile | null}
 */
export function readState(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, STATE_FILE), 'utf8'));
  } catch {
    return null;
  }
}
