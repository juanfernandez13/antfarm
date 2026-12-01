import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEventLog, replayFile, deriveState, writeState, readState } from '../../src/server/events.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'af-events-'));
const T0 = Date.UTC(2026, 10, 30, 19, 32, 10, 412);

test('append writes the spec shape, drops undefined fields, and ids sort by time then sequence', () => {
  const dir = tmp();
  let now = T0;
  const log = createEventLog(dir, { clock: () => now });
  const a = log.append({ session_id: 's', agent_id: 'a1', agent_type: 'frontend', kind: 'tool', summary: 'Edit x', data: { tool_name: 'Edit' }, parent_id: undefined });
  const b = log.append({ session_id: 's', kind: 'prompt' });
  now += 1;
  const c = log.append({ session_id: 's', kind: 'prompt' });
  assert.equal(a.v, 1);
  assert.equal(a.ts, '2026-11-30T19:32:10.412Z');
  assert.match(a.id, /^ev_[0-9a-z]+$/);
  assert.ok(!('parent_id' in a));
  assert.deepEqual([a.id, b.id, c.id], [a.id, b.id, c.id].slice().sort());
  assert.equal(new Set([a.id, b.id, c.id]).size, 3);
  const lines = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 3);
  assert.deepEqual(JSON.parse(lines[0]), a);
});

test('rotation by size keeps a bounded number of files and replay returns oldest first', () => {
  const dir = tmp();
  let n = 0;
  const log = createEventLog(dir, { maxBytes: 600, keep: 2, clock: () => T0 + n++ });
  const written = [];
  for (let i = 0; i < 40; i++) written.push(log.append({ session_id: 's', kind: 'prompt', summary: `event ${i}` }).summary);
  const files = fs.readdirSync(dir).sort();
  assert.deepEqual(files, ['events.jsonl', 'events.jsonl.1', 'events.jsonl.2']);
  for (const f of files) assert.ok(fs.statSync(path.join(dir, f)).size <= 600 + 200, f);
  const replayed = log.replay().map((e) => e.summary);
  assert.ok(replayed.length < 40 && replayed.length > 5);
  assert.deepEqual(replayed, written.slice(40 - replayed.length)); // a contiguous, ordered tail
  assert.deepEqual(log.replay({ includeRotated: false }).map((e) => e.summary), replayFile(path.join(dir, 'events.jsonl')).map((e) => e.summary));
});

test('replay skips malformed and torn lines and tolerates a missing file', () => {
  const dir = tmp();
  assert.deepEqual(replayFile(path.join(dir, 'nope.jsonl')), []);
  const file = path.join(dir, 'events.jsonl');
  fs.writeFileSync(file, '{"v":1,"id":"a","kind":"prompt"}\nnot json\n{"no":"kind"}\n\n{"v":1,"id":"b","kind":"tool"}\n{"v":1,"id":"c","ki');
  assert.deepEqual(replayFile(file).map((e) => e.id), ['a', 'b']);
});

test('deriveState: attach, phase, active instances, pending counts', () => {
  const E = (kind, extra = {}) => ({ v: 1, id: `ev_${Math.random()}`, ts: '2026-11-30T00:00:00Z', session_id: 's1', kind, ...extra });
  const events = [
    E('session', { data: { action: 'attach' } }),
    E('phase', { data: { phase: 'build', step: '3/5' } }),
    E('agent_start', { agent_id: 'f1', agent_type: 'frontend' }),
    E('agent_start', { agent_id: 'b1', agent_type: 'backend' }),
    E('tool', { agent_id: 'f1', agent_type: 'frontend', summary: 'Edit x' }),
    E('paused', { agent_id: 'b1', agent_type: 'backend' }),
    E('gate_opened', { data: { id: 'g1' } }),
    E('gate_opened', { data: { id: 'g2' } }),
    E('gate_decided', { data: { id: 'g1' } }),
    E('question', { data: { id: 'q1' } }),
    E('human_message', { data: { message_id: 'm1' } }),
    E('human_message', { data: { message_id: 'm2' } }),
    E('human_message', { data: { message_id: 'm3' } }),
    E('message_delivered', { data: { message_ids: ['m1'] } }),
    E('response', { agent_id: 'b1', agent_type: 'backend' }),
    E('agent_start', { agent_id: 'x', agent_type: 'critic', session_id: 's2' }),
  ];
  const s = deriveState(events);
  assert.equal(s.v, 1);
  assert.deepEqual(s.sessions.s1, {
    attached: true,
    phase: 'build',
    step: '3/5',
    finished: false,
    active: [{ agent_id: 'f1', agent_type: 'frontend', status: 'tool' }],
    pending_gates: 1,
    pending_questions: 1,
    pending_messages: 2,
  });
  assert.equal(s.sessions.s2.attached, false);
  assert.equal(s.sessions.s2.active.length, 1);
  assert.equal(s.sessions.s2.pending_messages, 0);
});

test('state.json is written atomically and is rebuildable from the log', () => {
  const dir = tmp();
  const log = createEventLog(dir, { clock: () => T0 });
  log.append({ session_id: 's', kind: 'session', data: { action: 'attach' } });
  log.append({ session_id: 's', kind: 'phase', data: { phase: 'spec' } });
  log.append({ session_id: 's', kind: 'human_message', data: { message_id: 'm' } });
  const state = deriveState(log.replay());
  writeState(dir, state);
  assert.deepEqual(readState(dir), state);
  assert.equal(state.sessions.s.pending_messages, 1);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), []);
  assert.equal(readState(path.join(dir, 'missing')), null);
});
