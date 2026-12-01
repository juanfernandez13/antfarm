import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { route, applyEffects } from '../../src/server/router.mjs';
import { NOT_LINKED_DENY_REASON } from '../../src/server/links.mjs';
import { SessionRegistry } from '../../src/server/sessions.mjs';
import { Inbox } from '../../src/server/inbox.mjs';
import { PauseRegistry } from '../../src/server/pause.mjs';
import { PowersCatalog } from '../../src/server/powers.mjs';
import { Lineage } from '../../src/server/lineage.mjs';
import { Gates } from '../../src/server/gates.mjs';
import { DisabledAgents } from '../../src/server/disabled.mjs';
import { createEventLog } from '../../src/server/events.mjs';

// Payloads are SYNTHETIC, shaped after the spec.
const SID = 'sess-1';
const T0 = Date.UTC(2026, 10, 30, 12, 0, 0);
const FLOW = { v: 1, phases: [{ id: 'construction', agents: ['builder'], links: [['builder', 'reviewer']] }, { id: 'ideation', agents: ['architect'] }] };

function setup(flow = FLOW, phase = 'construction') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-links-'));
  const stores = {
    sessions: new SessionRegistry(),
    inbox: new Inbox(),
    pause: new PauseRegistry(),
    powers: new PowersCatalog(path.join(dir, 'agents')),
    lineage: new Lineage(),
    gates: new Gates(),
    disabled: new DisabledAgents(),
    events: createEventLog(path.join(dir, 'state'), { clock: () => T0 }),
    flow: { get: () => (typeof flow === 'function' ? flow() : flow) },
  };
  stores.sessions.see(SID, { ts: T0 });
  stores.sessions.attach(SID);
  if (phase) stores.sessions.setPhase(SID, phase);
  return {
    stores,
    hook: (name, payload) => {
      const r = route(name, payload, { ...stores, now: T0 });
      applyEffects(stores, r.effects);
      return r;
    },
    denied: () => stores.events.replay().filter((e) => e.kind === 'denied'),
  };
}
const call = (to, extra = {}) => ({ session_id: SID, cwd: '/work/p', hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { subagent_type: to, description: 'x' }, tool_use_id: 'tu_1', ...extra });
const nested = (from, to) => call(to, { agent_id: 'ag_1', agent_type: from });
const decision = (r) => r.response.hookSpecificOutput?.permissionDecision;

test('a nested delegation along a link is allowed and queued', () => {
  const t = setup();
  const r = t.hook('PreToolUse', nested('builder', 'reviewer'));
  assert.deepEqual(r.response, {});
  assert.deepEqual(t.denied(), []);
  assert.ok(r.effects.some((e) => e.type === 'queue_delegation'));
});

test('a nested delegation without a link is denied with the reason, recorded as denied and never queued', () => {
  const t = setup();
  for (const [from, to] of [['builder', 'keeper'], ['reviewer', 'builder']]) {
    const r = t.hook('PreToolUse', nested(from, to));
    assert.equal(decision(r), 'deny');
    assert.equal(r.response.hookSpecificOutput.permissionDecisionReason, `This agent is not linked to ${to} in the current mode. Ask the orchestrator, or ask the human to draw the link on the Antfarm panel.`);
    assert.equal(r.response.hookSpecificOutput.permissionDecisionReason, NOT_LINKED_DENY_REASON(to));
    assert.ok(!r.effects.some((e) => e.type === 'queue_delegation'));
  }
  const d = t.denied();
  assert.equal(d.length, 2);
  assert.equal(d[0].data.by, 'links');
  assert.equal(d[0].agent_type, 'builder');
});

test('links belong to the session mode: the same call is denied in a mode that has no links', () => {
  const t = setup(FLOW, 'ideation');
  assert.equal(decision(t.hook('PreToolUse', nested('builder', 'reviewer'))), 'deny');
  const none = setup({ v: 1, phases: [{ id: 'construction', agents: ['builder'] }] });
  assert.equal(decision(none.hook('PreToolUse', nested('builder', 'reviewer'))), 'deny');
});

test('the orchestrator is never denied by links, and "Task" counts as a delegation tool', () => {
  const t = setup({ v: 1, phases: [{ id: 'construction', agents: ['builder'] }] });
  assert.deepEqual(t.hook('PreToolUse', call('keeper')).response, {});
  assert.deepEqual(t.denied(), []);
  assert.equal(decision(t.hook('PreToolUse', { ...nested('builder', 'keeper'), tool_name: 'Task' })), 'deny');
  assert.equal(t.denied().length, 1);
});

test('an unreadable flow, a throwing flow, or an unmarked mode does not deny', () => {
  assert.deepEqual(setup(null).hook('PreToolUse', nested('builder', 'keeper')).response, {});
  assert.deepEqual(setup(() => { throw new Error('boom'); }).hook('PreToolUse', nested('builder', 'keeper')).response, {});
  assert.deepEqual(setup(FLOW, null).hook('PreToolUse', nested('builder', 'keeper')).response, {});
  const noStore = setup();
  delete noStore.stores.flow;
  assert.deepEqual(noStore.hook('PreToolUse', nested('builder', 'keeper')).response, {});
});

test('the switched-off rule still wins, and other tools are not touched by links', () => {
  const t = setup();
  t.stores.disabled.set('reviewer', true);
  assert.match(t.hook('PreToolUse', nested('builder', 'reviewer')).response.hookSpecificOutput.permissionDecisionReason, /switched off/);
  const read = { ...nested('builder', 'x'), tool_name: 'Read', tool_input: { file_path: 'a.txt' } };
  assert.deepEqual(setup().hook('PreToolUse', read).response, {});
});
