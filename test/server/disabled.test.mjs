import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DisabledAgents, AGENT_OFF_DENY_REASON, ORCHESTRATOR_ID } from '../../src/server/disabled.mjs';
import { route, applyEffects, boundedInput } from '../../src/server/router.mjs';
import { SessionRegistry } from '../../src/server/sessions.mjs';
import { Inbox } from '../../src/server/inbox.mjs';
import { PauseRegistry } from '../../src/server/pause.mjs';
import { PowersCatalog } from '../../src/server/powers.mjs';
import { Lineage } from '../../src/server/lineage.mjs';
import { Gates } from '../../src/server/gates.mjs';
import { createEventLog } from '../../src/server/events.mjs';

// Payloads are SYNTHETIC, shaped after the spec.
const SID = 'sess-1';
const T0 = Date.UTC(2026, 10, 30, 12, 0, 0);

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-disabled-'));
  const stores = {
    sessions: new SessionRegistry(),
    inbox: new Inbox(),
    pause: new PauseRegistry(),
    powers: new PowersCatalog(path.join(dir, 'agents')),
    lineage: new Lineage(),
    gates: new Gates(),
    disabled: new DisabledAgents(),
    events: createEventLog(path.join(dir, 'state'), { clock: () => T0 }),
  };
  stores.sessions.see(SID, { ts: T0 });
  stores.sessions.attach(SID);
  return {
    stores,
    hook: (name, payload) => {
      const r = route(name, payload, { ...stores, now: T0 });
      applyEffects(stores, r.effects);
      return r;
    },
    events: (k) => stores.events.replay().filter((e) => e.kind === k),
  };
}
const pre = (tool, input, extra = {}) => ({ session_id: SID, cwd: '/work/p', hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, tool_use_id: 'tu_1', ...extra });

test('DisabledAgents: set, has, list; the orchestrator can never be switched off', () => {
  const d = new DisabledAgents(['critic', ORCHESTRATOR_ID]);
  assert.deepEqual(d.list(), ['critic']);
  assert.equal(d.set('security', true), true);
  assert.equal(d.set('security', true), false);
  assert.equal(d.has('security'), true);
  assert.equal(d.set(ORCHESTRATOR_ID, true), false);
  assert.equal(d.has(ORCHESTRATOR_ID), false);
  assert.equal(d.set('security', false), true);
  assert.deepEqual(d.list(), ['critic']);
});

test('a delegation to a disabled agent is denied with the spec reason, recorded as denied and never queued', () => {
  const t = setup();
  t.stores.disabled.set('critic', true);
  const r = t.hook('PreToolUse', pre('Agent', { subagent_type: 'critic', description: 'Challenge', prompt: 'p' }));
  const out = r.response.hookSpecificOutput;
  assert.equal(out.permissionDecision, 'deny');
  assert.equal(out.permissionDecisionReason, 'This agent was switched off by the human on the Antfarm panel. Continue without it and say that it was skipped.');
  assert.equal(out.permissionDecisionReason, AGENT_OFF_DENY_REASON);
  assert.equal(t.stores.lineage.pending().length, 0);
  assert.equal(t.events('delegation').length, 0);
  const denied = t.events('denied');
  assert.equal(denied.length, 1);
  assert.equal(denied[0].data.by, 'disabled');
  assert.equal(denied[0].data.reason, AGENT_OFF_DENY_REASON);
});

test('the Task tool name is covered, other agents and other tools are untouched, and switching on restores it', () => {
  const t = setup();
  t.stores.disabled.set('critic', true);
  assert.equal(t.hook('PreToolUse', pre('Task', { subagent_type: 'critic' })).response.hookSpecificOutput?.permissionDecision, 'deny');
  const other = t.hook('PreToolUse', pre('Agent', { subagent_type: 'keeper', description: 'x' }));
  assert.deepEqual(other.response, {});
  assert.equal(t.stores.lineage.pending().length, 1);
  assert.deepEqual(t.hook('PreToolUse', pre('Read', { file_path: '/work/p/a.md' }, { agent_id: 'c1', agent_type: 'critic' })).response, {});
  t.stores.disabled.set('critic', false);
  assert.deepEqual(t.hook('PreToolUse', pre('Agent', { subagent_type: 'critic' })).response, {});
});

test('the rule comes after pause (the call is held) and before the delegation is queued', () => {
  const t = setup();
  t.stores.disabled.set('critic', true);
  t.stores.pause.pause({ kind: 'orchestrator' }, T0);
  const held = t.hook('PreToolUse', pre('Agent', { subagent_type: 'critic' }));
  assert.ok(held.hold, 'a paused caller is held first');
  t.stores.pause.resume({ kind: 'orchestrator' });
  const r = t.hook('PreToolUse', pre('Agent', { subagent_type: 'critic' }));
  assert.equal(r.effects.some((e) => e.type === 'queue_delegation'), false);
  assert.equal(r.response.hookSpecificOutput.permissionDecision, 'deny');
});

test('a missing disabled store behaves as empty', () => {
  const r = route('PreToolUse', pre('Agent', { subagent_type: 'critic' }), { now: T0, sessions: { isAttached: () => true, get: () => undefined } });
  assert.deepEqual(r.response, {});
});

test('the tool event carries a bounded copy of the tool input', () => {
  const t = setup();
  const r = t.hook('PreToolUse', pre('Write', { file_path: '/work/p/a.txt', content: 'x'.repeat(5000), n: 3 }));
  const ev = t.events('tool')[0];
  assert.equal(ev.data.tool_input.file_path, '/work/p/a.txt');
  assert.ok(ev.data.tool_input.content.length <= 2001);
  assert.equal(ev.data.tool_input.n, 3);
  assert.deepEqual(r.response, {});
  assert.deepEqual(boundedInput('nope'), {});
  const huge = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, 'y'.repeat(1900)]));
  assert.ok(JSON.stringify(boundedInput(huge)).length < 8100);
});
