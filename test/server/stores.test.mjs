import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DISPLAY_NAME } from '../../src/name.mjs';
import { SessionRegistry } from '../../src/server/sessions.mjs';
import { Inbox, matchesTarget, formatMessages } from '../../src/server/inbox.mjs';
import { PauseRegistry } from '../../src/server/pause.mjs';
import { Lineage } from '../../src/server/lineage.mjs';
import { Gates } from '../../src/server/gates.mjs';

const T = 1_700_000_000_000;

test('sessions: bounded recently-seen list; attached sessions are never evicted', () => {
  const r = new SessionRegistry({ maxRecent: 3 });
  r.see('keep', { ts: 1 });
  r.attach('keep');
  for (let i = 0; i < 10; i++) r.see(`s${i}`, { ts: i });
  const ids = r.list().map((s) => s.id);
  assert.equal(ids.length, 4); // 3 unattached + the attached one
  assert.ok(ids.includes('keep'));
  assert.deepEqual(ids.filter((i) => i !== 'keep'), ['s9', 's8', 's7']);
  assert.equal(r.isAttached('keep'), true);
  assert.equal(r.isAttached('s9'), false);
  r.setPhase('keep', 'build', '1/2');
  assert.equal(r.get('keep').phase, 'build');
  r.detach('keep');
  assert.equal(r.attached().length, 0);
});

test('inbox targets: instance, agent type, orchestrator, everyone', () => {
  assert.equal(matchesTarget({ kind: 'instance', agent_id: 'a' }, { agent_id: 'a' }), true);
  assert.equal(matchesTarget({ kind: 'instance', agent_id: 'a' }, { agent_id: 'b' }), false);
  assert.equal(matchesTarget({ kind: 'agent_type', agent_type: 'x' }, { agent_id: 'a', agent_type: 'x' }), true);
  assert.equal(matchesTarget({ kind: 'agent_type', agent_type: 'x' }, {}), false);
  assert.equal(matchesTarget({ kind: 'orchestrator' }, {}), true);
  assert.equal(matchesTarget({ kind: 'orchestrator' }, { agent_id: 'a' }), false);
  assert.equal(matchesTarget({ kind: 'all' }, {}), true);
  assert.equal(matchesTarget(undefined, {}), false);
});

test('inbox: exactly once per recipient, scoped by session, markDelivered is idempotent', () => {
  const inbox = new Inbox();
  const m = inbox.add({ text: 'hi', target: { kind: 'all' }, session_id: 's1', ts: T });
  const a = { session_id: 's1', agent_id: 'a' };
  const b = { session_id: 's1', agent_id: 'b' };
  assert.equal(inbox.pendingFor({ session_id: 's2', agent_id: 'z' }).length, 0);
  assert.equal(inbox.pendingFor(a).length, 1);
  assert.equal(inbox.markDelivered([m.id], a).length, 1);
  assert.equal(inbox.markDelivered([m.id], a).length, 0);
  assert.equal(inbox.pendingFor(a).length, 0);
  assert.equal(inbox.pendingFor(b).length, 1);
  assert.equal(inbox.countPending('s1'), 0); // delivered to someone
});

test('formatMessages: the injected text format, one line per message', () => {
  const d = new Date(T);
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const text = formatMessages([{ ts: T, text: 'a' }, { ts: T, text: 'b' }]);
  const line = (x) => `[Message from the human via the ${DISPLAY_NAME} panel, ${hhmm}] ${x}`;
  assert.equal(text, `${line('a')}
${line('b')}`);
});

test('pause: instance, type and all targets; resume releases only what is no longer paused', async () => {
  const p = new PauseRegistry();
  const a = { session_id: 's', agent_id: 'a', agent_type: 'frontend' };
  p.pause({ kind: 'instance', agent_id: 'a' }, T);
  p.pause({ kind: 'instance', agent_id: 'a' }, T);
  p.pause({ kind: 'agent_type', agent_type: 'frontend' }, T);
  assert.equal(p.list().length, 2);
  const waiting = p.wait(a, 1000, { setTimeout: () => 0, clearTimeout: () => {} });
  p.resume({ kind: 'instance', agent_id: 'a' });
  assert.ok(p.isPaused(a)); // still paused through its type
  p.resume({ kind: 'agent_type', agent_type: 'frontend' });
  assert.equal(await waiting, 'resumed');
  assert.equal(p.isPaused(a), null);
  assert.equal(await p.wait(a), 'resumed'); // not paused: returns at once
});

test('lineage: expiry of stale delegations', () => {
  const l = new Lineage({ ttlMs: 1000 });
  l.enqueue({ session_id: 's', parent_id: null, parent_type: null, subagent_type: 'x', tool_use_id: 't1', ts: 0 });
  l.enqueue({ session_id: 's', parent_id: null, parent_type: null, subagent_type: 'x', tool_use_id: 't2', ts: 5000 });
  assert.deepEqual(l.pending('s').map((d) => d.tool_use_id), ['t2']);
  assert.equal(l.pair({ session_id: 'other', agent_type: 'x', agent_id: 'q' }), null);
});

test('gates: open, list, decide, answer, waiters resolve, no double decision', async () => {
  const g = new Gates();
  const gate = g.open({ kind: 'gate', title: 'Spec', file: 'docs/spec.md', session_id: 's', ts: T });
  const q = g.open({ kind: 'question', title: 'q', text: 'Which DB?', session_id: 's', ts: T });
  const sug = g.open({ kind: 'suggestion', title: 'new agent', ts: T });
  assert.match(gate.id, /^gate_/);
  assert.notEqual(gate.id, q.id);
  assert.deepEqual(g.openCounts('s'), { gates: 1, questions: 1, suggestions: 1 }); // sessionless item counts everywhere

  const waiter = g.wait(gate.id);
  let called = 0;
  g.subscribe(q.id, () => called++);
  assert.deepEqual(g.decide(gate.id, { decision: 'maybe', ts: T }), { ok: false, error: 'invalid_decision' });
  assert.equal(g.decide(gate.id, { decision: 'approved', comment: 'ok', ts: T + 5 }).ok, true);
  const done = await waiter;
  assert.equal(done.decision, 'approved');
  assert.equal(done.answer, 'ok');
  assert.deepEqual(g.decide(gate.id, { decision: 'approved', ts: T }), { ok: false, error: 'already_decided' });

  assert.deepEqual(g.decide(q.id, { decision: 'approved', ts: T }), { ok: false, error: 'wrong_kind' });
  assert.equal(g.answer(q.id, { text: 'Postgres', ts: T }).ok, true);
  assert.equal(called, 1);
  assert.equal((await g.wait(q.id)).answer, 'Postgres'); // already decided: resolves at once
  assert.deepEqual(g.answer('nope', { text: 'x', ts: T }), { ok: false, error: 'not_found' });
  await assert.rejects(g.wait('nope'));

  assert.equal(g.setVerdict(sug.id, { verdict: 'cut', reason: 'no evidence' }).verdict, 'cut');
  assert.equal(g.setVerdict(sug.id, { verdict: 'meh' }), undefined);
  assert.equal(g.list({ status: 'open' }).length, 1);
  assert.equal(g.list({ kind: 'gate', status: 'decided' }).length, 1);
});
