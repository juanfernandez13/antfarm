import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NAME } from '../../src/name.mjs';
import { route, applyEffects } from '../../src/server/router.mjs';
import { SessionRegistry } from '../../src/server/sessions.mjs';
import { Inbox } from '../../src/server/inbox.mjs';
import { PauseRegistry, PAUSE_TIMEOUT_MS, PAUSE_DENY_REASON } from '../../src/server/pause.mjs';
import { PowersCatalog } from '../../src/server/powers.mjs';
import { Lineage } from '../../src/server/lineage.mjs';
import { Gates } from '../../src/server/gates.mjs';
import { createEventLog } from '../../src/server/events.mjs';

// All payloads below are SYNTHETIC: shaped after the spec, not recorded from a real Claude Code run.
const SID = 'sess-1';
const CWD = '/work/project';
const T0 = Date.UTC(2026, 10, 30, 12, 0, 0);

function setup({ agents = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-router-'));
  const agentsDir = path.join(dir, 'agents');
  fs.mkdirSync(agentsDir);
  for (const [id, text] of Object.entries(agents)) fs.writeFileSync(path.join(agentsDir, `${id}.md`), text);
  const stores = {
    sessions: new SessionRegistry(),
    inbox: new Inbox(),
    pause: new PauseRegistry(),
    powers: new PowersCatalog(agentsDir),
    lineage: new Lineage(),
    gates: new Gates(),
    events: createEventLog(path.join(dir, 'state'), { clock: () => T0 }),
  };
  let now = T0;
  const api = {
    stores,
    dir,
    tick: (ms) => (now += ms),
    /** route + apply, as the HTTP layer does; returns the route result */
    hook(eventName, payload) {
      const r = route(eventName, payload, { ...stores, now });
      applyEffects(stores, r.effects);
      return r;
    },
    attach() {
      stores.sessions.see(SID, { cwd: CWD, ts: now });
      stores.sessions.attach(SID);
    },
    eventsOfKind: (k) => stores.events.replay().filter((e) => e.kind === k),
  };
  return api;
}

const base = (extra = {}) => ({ session_id: SID, cwd: CWD, transcript_path: 't.jsonl', permission_mode: 'default', ...extra });
const sub = (type, id, extra = {}) => base({ agent_id: id, agent_type: type, ...extra });
const pre = (tool, input, extra = {}) => ({ ...base(extra), hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, tool_use_id: extra.tool_use_id ?? 'tu_1' });
const post = (tool, extra = {}) => ({ ...base(extra), hook_event_name: 'PostToolUse', tool_name: tool, tool_input: {}, tool_response: 'ok', tool_use_id: 'tu_1' });
const context = (r) => r.response.hookSpecificOutput?.additionalContext;
const denyReason = (r) => r.response.hookSpecificOutput?.permissionDecisionReason;

test('unattached session is inert: {} and only a recently-seen effect', () => {
  const t = setup();
  for (const [name, payload] of [
    ['PreToolUse', pre('Bash', { command: 'ls' })],
    ['PostToolUse', post('Bash')],
    ['Stop', base({ last_assistant_message: 'x' })],
    ['SessionStart', base({ source: 'resume' })],
    ['UserPromptSubmit', base({ prompt: 'hello' })],
  ]) {
    const r = t.hook(name, payload);
    assert.deepEqual(r.response, {}, name);
    assert.ok(r.effects.every((e) => e.type === 'see_session'), name);
  }
  assert.equal(t.stores.events.replay().length, 0);
  assert.equal(t.stores.sessions.isAttached(SID), false);
  assert.ok(t.stores.sessions.get(SID));
});

test('attach by prompt: "/<name>" attaches, "/<name>:init" and other prompts do not', () => {
  const t = setup();
  t.hook('UserPromptSubmit', base({ prompt: `/${NAME}:init` }));
  assert.equal(t.stores.sessions.isAttached(SID), false);
  t.hook('UserPromptSubmit', base({ prompt: `/${NAME}x do it` }));
  assert.equal(t.stores.sessions.isAttached(SID), false);
  t.hook('UserPromptSubmit', base({ prompt: 'please run /' + NAME }));
  assert.equal(t.stores.sessions.isAttached(SID), false);
  t.hook('UserPromptSubmit', base({ prompt: `  /${NAME} build a thing` }));
  assert.equal(t.stores.sessions.isAttached(SID), true);
  assert.deepEqual(t.eventsOfKind('prompt').length, 1);
  assert.equal(t.eventsOfKind('session')[0].data.action, 'attach');
});

test('subagent events cannot attach a session', () => {
  const t = setup();
  t.hook('UserPromptSubmit', sub('frontend', 'a1', { prompt: `/${NAME} hi` }));
  assert.equal(t.stores.sessions.isAttached(SID), false);
});

test('internal agents (agent_id with empty agent_type) are ignored', () => {
  const t = setup();
  t.attach();
  const r = t.hook('PreToolUse', { ...pre('Bash', { command: 'echo > .claude/settings.json' }), agent_id: 'int1', agent_type: '' });
  assert.deepEqual(r, { response: {}, effects: [] });
  const r2 = t.hook('SubagentStart', { ...base(), agent_id: 'int1', agent_type: '' });
  assert.deepEqual(r2, { response: {}, effects: [] });
  assert.equal(t.stores.events.replay().length, 0);
});

test('PreToolUse order: pause, then powers, then protected files, then delegation, then tool record', () => {
  const t = setup({ agents: { frontend: '---\nname: frontend\ntools: Read, Grep\n---\nbody\n' } });
  t.attach();
  const target = { kind: 'instance', agent_id: 'f1' };

  // Everything wrong at once: paused wins.
  t.stores.pause.pause(target, T0);
  let r = t.hook('PreToolUse', pre('Write', { file_path: '.claude/agents/x.md' }, { agent_id: 'f1', agent_type: 'frontend' }));
  assert.ok(r.hold);
  assert.deepEqual(r.response, {});

  // Not paused: powers wins over the guard (Write is not in tools).
  t.stores.pause.resume(target);
  r = t.hook('PreToolUse', pre('Write', { file_path: '.claude/agents/x.md' }, { agent_id: 'f1', agent_type: 'frontend' }));
  assert.match(denyReason(r), /removed by the human/);

  // Powers allow Read; the guard does not apply to Read; the tool is recorded.
  r = t.hook('PreToolUse', pre('Read', { file_path: '/work/project/src/a.ts' }, { agent_id: 'f1', agent_type: 'frontend' }));
  assert.deepEqual(r.response, {});
  assert.equal(r.effects.at(-1).event.kind, 'tool');
  assert.equal(r.effects.at(-1).event.summary, 'Read src/a.ts');

  // Guard denies for an orchestrator-level Write (powers do not apply to the orchestrator).
  r = t.hook('PreToolUse', pre('Write', { file_path: '.claude/settings.json' }));
  assert.match(denyReason(r), /Only the human changes the team/);

  // Delegation is recorded before the tool.
  r = t.hook('PreToolUse', pre('Agent', { subagent_type: 'backend', description: 'Do API', prompt: 'p' }));
  assert.deepEqual(r.effects.map((e) => e.type === 'event' ? e.event.kind : e.type), ['queue_delegation', 'delegation', 'tool']);
});

test('a denied call is never recorded as a delegation', () => {
  const t = setup({ agents: { handyman: '---\ntools: Read\n---\n' } });
  t.attach();
  const r = t.hook('PreToolUse', pre('Agent', { subagent_type: 'backend' }, { agent_id: 'h1', agent_type: 'handyman' }));
  assert.match(denyReason(r), /removed by the human/);
  assert.equal(t.stores.lineage.pending().length, 0);
  assert.equal(t.eventsOfKind('denied').length, 1);
});

test('never emits allow', () => {
  const t = setup({ agents: { a: '---\ntools: Read\n---\n' } });
  t.attach();
  const results = [
    t.hook('PreToolUse', pre('Read', { file_path: 'x' }, { agent_id: 'a1', agent_type: 'a' })),
    t.hook('PreToolUse', pre('Bash', { command: 'ls' })),
    t.hook('PreToolUse', pre('Write', { file_path: '.claude/skills/x' })),
    t.hook('PermissionRequest', base({ tool_name: 'Bash' })),
  ];
  for (const r of results) assert.ok(!JSON.stringify(r.response).includes('"allow"'));
});

test('Task is accepted as the delegation tool name', () => {
  const t = setup();
  t.attach();
  const r = t.hook('PreToolUse', pre('Task', { subagent_type: 'critic', description: 'd' }));
  assert.ok(r.effects.some((e) => e.type === 'queue_delegation'));
});

test('exactly-once delivery across PostToolUse and PostToolBatch for parallel tools', () => {
  const t = setup();
  t.attach();
  t.stores.inbox.add({ text: 'use the other API', target: { kind: 'instance', agent_id: 'f1' }, ts: T0 });
  const a = t.hook('PostToolUse', post('Read', { agent_id: 'f1', agent_type: 'frontend' }));
  const b = t.hook('PostToolUse', post('Grep', { agent_id: 'f1', agent_type: 'frontend' }));
  const c = t.hook('PostToolBatch', base({ agent_id: 'f1', agent_type: 'frontend' }));
  assert.match(context(a), /^\[Message from the human via the .* panel, \d\d:\d\d\] use the other API$/);
  assert.equal(context(b), undefined);
  assert.equal(context(c), undefined);
  assert.equal(t.eventsOfKind('message_delivered').length, 1);
});

test('PostToolBatch can be the one that delivers; several messages are one per line', () => {
  const t = setup();
  t.attach();
  t.stores.inbox.add({ text: 'one', target: { kind: 'all' }, ts: T0 });
  t.stores.inbox.add({ text: 'two', target: { kind: 'all' }, ts: T0 });
  const r = t.hook('PostToolBatch', base({ agent_id: 'f1', agent_type: 'frontend' }));
  assert.equal(r.response.hookSpecificOutput.hookEventName, 'PostToolBatch');
  assert.equal(context(r).split('\n').length, 2);
  // "all" is once per recipient: another instance and the orchestrator still get it.
  assert.ok(context(t.hook('PostToolUse', post('Read', { agent_id: 'b1', agent_type: 'backend' }))));
  assert.ok(context(t.hook('PostToolUse', post('Read'))));
  assert.equal(context(t.hook('PostToolUse', post('Read'))), undefined);
});

test('an agent-type message is taken by the first instance only', () => {
  const t = setup();
  t.attach();
  t.stores.inbox.add({ text: 'for frontends', target: { kind: 'agent_type', agent_type: 'frontend' }, ts: T0 });
  const first = t.hook('PostToolUse', post('Read', { agent_id: 'f2', agent_type: 'frontend' }));
  const other = t.hook('PostToolUse', post('Read', { agent_id: 'f1', agent_type: 'frontend' }));
  const wrongType = t.hook('PostToolUse', post('Read', { agent_id: 'b1', agent_type: 'backend' }));
  assert.ok(context(first));
  assert.equal(context(other), undefined);
  assert.equal(context(wrongType), undefined);
});

test('orchestrator messages: delivered on UserPromptSubmit, not to subagents', () => {
  const t = setup();
  t.attach();
  t.stores.inbox.add({ text: 'when you are back', target: { kind: 'orchestrator' }, ts: T0 });
  assert.equal(context(t.hook('PostToolUse', post('Read', { agent_id: 'f1', agent_type: 'frontend' }))), undefined);
  const r = t.hook('UserPromptSubmit', base({ prompt: 'next' }));
  assert.match(context(r), /when you are back/);
  assert.equal(r.response.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.equal(context(t.hook('UserPromptSubmit', base({ prompt: 'again' }))), undefined);
});

test('Stop blocks once for an undelivered message and never twice for the same one', () => {
  const t = setup();
  t.attach();
  t.stores.inbox.add({ text: 'one more thing', target: { kind: 'instance', agent_id: 'f1' }, ts: T0 });
  const stop = () => t.hook('SubagentStop', base({ agent_id: 'f1', agent_type: 'frontend', last_assistant_message: 'done', stop_hook_active: false }));
  const first = stop();
  assert.equal(first.response.decision, 'block');
  assert.match(first.response.reason, /one more thing/);
  const second = stop();
  assert.deepEqual(second.response, {});
  assert.equal(t.eventsOfKind('response').length, 2);
});

test('Stop with nothing pending is {}', () => {
  const t = setup();
  t.attach();
  assert.deepEqual(t.hook('Stop', base({ last_assistant_message: 'bye' })).response, {});
});

test('Stop loop protection: at most 3 consecutive blocks, then stop with a warning', () => {
  const t = setup();
  t.attach();
  const warnings = [];
  t.stores.onWarn = (w) => warnings.push(w);
  const who = { agent_id: 'f1', agent_type: 'frontend' };
  const results = [];
  for (let i = 0; i < 5; i++) {
    t.stores.inbox.add({ text: `m${i}`, target: { kind: 'instance', agent_id: 'f1' }, ts: T0 });
    results.push(t.hook('SubagentStop', base({ ...who, stop_hook_active: i > 0 })));
  }
  assert.deepEqual(results.map((r) => r.response.decision ?? null), ['block', 'block', 'block', null, null]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /3 blocks/);
  // The undelivered messages are still pending (the orchestrator-level D11 path is not used for instances).
  assert.equal(t.stores.inbox.pendingFor({ session_id: SID, ...who }).length, 2);
});

test('Stop does not block when stop_hook_active is set by a hook that is not ours', () => {
  const t = setup();
  t.attach();
  t.stores.inbox.add({ text: 'x', target: { kind: 'instance', agent_id: 'f1' }, ts: T0 });
  const r = t.hook('SubagentStop', base({ agent_id: 'f1', agent_type: 'frontend', stop_hook_active: true }));
  assert.deepEqual(r.response, {});
});

test('pause: held, resume answers {}, timeout answers deny with the spec text', async () => {
  const t = setup();
  t.attach();
  t.stores.pause.pause({ kind: 'agent_type', agent_type: 'frontend' }, T0);
  const r = t.hook('PreToolUse', pre('Edit', { file_path: 'src/a.ts' }, { agent_id: 'f1', agent_type: 'frontend' }));
  assert.ok(r.hold);
  assert.equal(r.hold.deadline, T0 + PAUSE_TIMEOUT_MS);
  assert.equal(PAUSE_TIMEOUT_MS, 570_000);
  assert.deepEqual(r.hold.onResume.response, {});
  assert.equal(denyReason({ response: r.hold.onTimeout.response }), PAUSE_DENY_REASON);
  assert.match(PAUSE_DENY_REASON, /Finish this step with a summary of what you did and wait\.$/);
  // Another agent type is not held.
  assert.equal(t.hook('PreToolUse', pre('Edit', { file_path: 'a' }, { agent_id: 'b1', agent_type: 'backend' })).hold, undefined);

  // Resume releases the waiter.
  const who = { session_id: SID, agent_id: 'f1', agent_type: 'frontend' };
  const waiting = t.stores.pause.wait(who, PAUSE_TIMEOUT_MS, { setTimeout: () => 0, clearTimeout: () => {} });
  t.stores.pause.resume({ kind: 'agent_type', agent_type: 'frontend' });
  assert.equal(await waiting, 'resumed');

  // Timeout path with an injected timer.
  t.stores.pause.pause({ kind: 'all' }, T0);
  let fire;
  const timed = t.stores.pause.wait(who, 10, { setTimeout: (fn) => ((fire = fn), 1), clearTimeout: () => {} });
  fire();
  assert.equal(await timed, 'timeout');
});

test('pause does not hold tools of an unattached session', () => {
  const t = setup();
  t.stores.pause.pause({ kind: 'all' }, T0);
  assert.equal(t.hook('PreToolUse', pre('Bash', { command: 'ls' })).hold, undefined);
});

test('lineage pairing with two parallel delegations of the same type', () => {
  const t = setup();
  t.attach();
  t.hook('PreToolUse', pre('Agent', { subagent_type: 'frontend', description: 'A' }, { tool_use_id: 'tuA' }));
  t.hook('PreToolUse', pre('Agent', { subagent_type: 'frontend', description: 'B' }, { agent_id: 'fm1', agent_type: 'foreman', tool_use_id: 'tuB' }));
  assert.equal(t.stores.lineage.pending(SID).length, 2);

  // No tool_use_id on the payload: oldest first.
  const s1 = t.hook('SubagentStart', sub('frontend', 'x1'));
  const s2 = t.hook('SubagentStart', sub('frontend', 'x2'));
  assert.equal(s1.effects.find((e) => e.type === 'event').event.parent_id, undefined); // orchestrator parent
  assert.equal(s2.effects.find((e) => e.type === 'event').event.parent_id, 'fm1');
  assert.equal(t.stores.lineage.parentOf('x2'), 'fm1');
  assert.equal(t.stores.lineage.pending(SID).length, 0);

  // With tool_use_id on the payload the id wins over order.
  t.hook('PreToolUse', pre('Agent', { subagent_type: 'backend' }, { tool_use_id: 'tuC' }));
  t.hook('PreToolUse', pre('Agent', { subagent_type: 'backend' }, { agent_id: 'fm1', agent_type: 'foreman', tool_use_id: 'tuD' }));
  t.hook('SubagentStart', sub('backend', 'y1', { tool_use_id: 'tuD' }));
  assert.equal(t.stores.lineage.parentOf('y1'), 'fm1');
  t.hook('SubagentStart', sub('backend', 'y2'));
  assert.equal(t.stores.lineage.parentOf('y2'), null);
  assert.equal(t.stores.lineage.pending(SID).length, 0);
});

test('SubagentStart context: directive, phase and the response sections', () => {
  const t = setup();
  t.attach();
  t.stores.sessions.setPhase(SID, 'build', '2/4');
  t.stores.powers.setDirective('frontend', 'Prefer small components.');
  const ctx = context(t.hook('SubagentStart', sub('frontend', 'f1')));
  assert.match(ctx, /Prefer small components\./);
  assert.match(ctx, /Current phase: build/);
  assert.match(ctx, /## Result.*## Files changed.*## Open issues.*## Needs powers.*## Suggestions/);
  const plain = context(t.hook('SubagentStart', sub('backend', 'b1')));
  assert.doesNotMatch(plain, /Directive/);
});

test('SessionStart re-injects state on resume, compact and clear only', () => {
  const t = setup();
  t.attach();
  t.stores.sessions.setPhase(SID, 'spec', '1/3');
  const gate = t.stores.gates.open({ kind: 'gate', title: 'Approve spec', session_id: SID, ts: T0 });
  t.stores.gates.open({ kind: 'question', title: 'q', text: 'Which database?', session_id: SID, ts: T0 });
  t.stores.inbox.add({ text: 'hold on', target: { kind: 'orchestrator' }, ts: T0 });
  for (const source of ['startup', 'fork']) assert.deepEqual(t.hook('SessionStart', base({ source })).response, {}, source);
  const r = t.hook('SessionStart', base({ source: 'compact', model: 'm' }));
  const text = context(r);
  assert.match(text, /Phase: spec/);
  assert.match(text, /Step: 1\/3/);
  assert.ok(text.includes(gate.id));
  assert.match(text, /Which database\?/);
  assert.match(text, /hold on/);
  // The message was delivered by that injection.
  assert.equal(t.stores.inbox.pendingFor({ session_id: SID }).length, 0);
});

test('PermissionRequest, Notification and compaction hooks are recorded and answer {}', () => {
  const t = setup();
  t.attach();
  for (const [name, p] of [
    ['PermissionRequest', base({ agent_id: 'f1', agent_type: 'frontend', tool_name: 'Bash' })],
    ['Notification', base({ message: 'Claude needs your permission' })],
    ['PreCompact', base({ trigger: 'auto' })],
    ['PostCompact', base()],
  ]) assert.deepEqual(t.hook(name, p).response, {}, name);
  assert.equal(t.eventsOfKind('permission_wait').length, 2);
  assert.equal(t.eventsOfKind('compact').length, 2);
});

test('PostToolUse records a clipped result and the duration', () => {
  const t = setup();
  t.attach();
  t.hook('PostToolUse', { ...post('Bash'), tool_response: { stdout: 'x'.repeat(5000) }, duration_ms: 120 });
  const ev = t.eventsOfKind('tool_result')[0];
  assert.equal(ev.data.duration_ms, 120);
  assert.ok(ev.data.result.length <= 300);
});

test('route never throws on garbage input', () => {
  const t = setup();
  t.attach();
  const ctxs = [undefined, null, 5, {}, { now: 'x', sessions: 3, inbox: { pendingFor() { throw new Error('boom'); } } }, { ...t.stores, now: T0 }];
  const payloads = [undefined, null, 0, 'str', [], {}, { session_id: 7 }, { session_id: SID, agent_id: {}, tool_input: 'x', tool_name: 5 },
    { session_id: SID, prompt: { a: 1 } }, base({ tool_input: null, tool_name: 'Bash' }), base({ tool_input: { command: 99 }, tool_name: 'Bash' }),
    base({ tool_input: { file_path: {} }, tool_name: 'Edit' }), base({ last_assistant_message: 5 })];
  const names = [undefined, null, 5, '', 'Nope', 'PreToolUse', 'PostToolUse', 'PostToolBatch', 'Stop', 'SubagentStop', 'SubagentStart', 'SessionStart', 'UserPromptSubmit', 'PermissionRequest'];
  for (const c of ctxs) for (const p of payloads) for (const n of names) {
    const r = route(n, p, c);
    assert.ok(r && typeof r.response === 'object' && Array.isArray(r.effects));
  }
  // A store that throws degrades to {}.
  const bad = { ...t.stores, now: T0, inbox: { pendingFor() { throw new Error('boom'); } } };
  assert.deepEqual(route('PostToolUse', post('Read'), bad), { response: {}, effects: [] });
});

test('route has no side effects on the stores (only applyEffects mutates)', () => {
  const t = setup();
  t.attach();
  t.stores.inbox.add({ text: 'x', target: { kind: 'all' }, ts: T0 });
  const before = JSON.stringify(t.stores.inbox.list());
  route('PostToolUse', post('Read'), { ...t.stores, now: T0 });
  route('Stop', base({}), { ...t.stores, now: T0 });
  assert.equal(JSON.stringify(t.stores.inbox.list()), before);
  assert.equal(t.stores.events.replay().length, 0);
});

test('tool summaries: Bash command, file path, Grep/Glob pattern, WebFetch URL', () => {
  const t = setup();
  t.attach();
  const summary = (tool, input) => t.hook('PreToolUse', pre(tool, input)).effects.at(-1).event.summary;
  assert.equal(summary('Bash', { command: 'npm test' }), 'Bash npm test');
  assert.equal(summary('Edit', { file_path: 'C:\\work\\project\\src\\a.ts' }).startsWith('Edit '), true);
  assert.equal(summary('Grep', { pattern: 'foo.*bar' }), 'Grep foo.*bar');
  assert.equal(summary('Glob', { pattern: '**/*.ts' }), 'Glob **/*.ts');
  assert.equal(summary('WebFetch', { url: 'https://example.com/x' }), 'WebFetch https://example.com/x');
  assert.ok(summary('Bash', { command: 'x'.repeat(1000) }).length <= 160);
});
