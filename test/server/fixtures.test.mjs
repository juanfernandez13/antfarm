// Tests built from REAL hook payloads recorded in Claude Code 2.1.283 sessions (test/fixtures/hooks/).
// Variants are derived by editing a copy in the test; the fixture files are never modified.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { route, applyEffects } from '../../src/server/router.mjs';
import { SessionRegistry } from '../../src/server/sessions.mjs';
import { Inbox } from '../../src/server/inbox.mjs';
import { PauseRegistry } from '../../src/server/pause.mjs';
import { PowersCatalog } from '../../src/server/powers.mjs';
import { Lineage } from '../../src/server/lineage.mjs';
import { Gates } from '../../src/server/gates.mjs';
import { createEventLog, deriveState } from '../../src/server/events.mjs';
import { stripHandback, subagentTranscriptPath } from '../../src/server/transcripts.mjs';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'hooks');
const T0 = Date.UTC(2026, 10, 30, 12, 0, 0);
const fixture = (name) => JSON.parse(fs.readFileSync(path.join(DIR, `${name}.json`), 'utf8'));
const copy = (o) => structuredClone(o);

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-fix-'));
  const agentsDir = path.join(dir, 'agents');
  fs.mkdirSync(agentsDir);
  const stores = {
    sessions: new SessionRegistry(),
    inbox: new Inbox(),
    pause: new PauseRegistry(),
    powers: new PowersCatalog(agentsDir),
    lineage: new Lineage(),
    gates: new Gates(),
    events: createEventLog(path.join(dir, 'state'), { clock: () => T0 }),
  };
  const api = {
    stores,
    hook(payload) {
      const r = route(payload.hook_event_name, payload, { ...stores, now: T0 });
      applyEffects(stores, r.effects);
      return r;
    },
    attach(sessionId) {
      stores.sessions.see(sessionId, { cwd: '/x', ts: T0 });
      stores.sessions.attach(sessionId);
    },
    events: (kind) => stores.events.replay().filter((e) => !kind || e.kind === kind),
  };
  return api;
}

const NAMES = fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, '')).sort();

// What each fixture must produce: [event kind of the last event, pattern of its summary] (null: no event).
const EXPECT = {
  SessionStart: ['session', /Session started \(startup\)/],
  UserPromptSubmit: ['prompt', /First read package\.json/],
  'UserPromptSubmit.task-notification': ['prompt', /^<task-notification>/],
  PreToolUse: ['tool', /^Read <PROJECT>\/package\.json$/],
  'PreToolUse.subagent': ['tool', /^Read <PROJECT>\/src\/math\.js$/],
  'PreToolUse.delegation': ['tool', /^Agent critic$/],
  'PreToolUse.delegation.subagent': ['tool', /^Agent reviewer$/],
  PostToolUse: ['tool_result', /^Read done \(12 ms\)$/],
  'PostToolUse.subagent': ['tool_result', /^Read done \(8 ms\)$/],
  'PostToolUse.delegation': ['tool_result', /^Agent launched \(9 ms\)$/],
  'PostToolUse.delegation-foreground': ['tool_result', /^Agent done/],
  PostToolBatch: [null, null],
  'PostToolBatch.subagent': [null, null],
  SubagentStart: ['agent_start', /^critic started$/],
  SubagentStop: ['response', /This file exports a simple `add` function/],
  'SubagentStop.after-block': ['response', /^Acknowledged/],
  Stop: ['response', /^Waiting for 2 background tasks/],
};

test('the fixture list is covered by this suite', () => {
  assert.deepEqual(NAMES, Object.keys(EXPECT).sort());
});

for (const name of NAMES) {
  test(`fixture ${name} routes on an attached session without throwing`, () => {
    const t = setup();
    const p = fixture(name);
    t.attach(p.session_id);
    const r = route(p.hook_event_name, p, { ...t.stores, now: T0 });
    assert.ok(r && Array.isArray(r.effects) && typeof r.response === 'object');
    applyEffects(t.stores, r.effects);
    const [kind, summary] = EXPECT[name];
    const evs = t.events();
    if (kind === null) assert.equal(evs.length, 0, 'no event expected');
    else {
      const last = evs.at(-1);
      assert.equal(last.kind, kind);
      assert.match(last.summary, summary);
      assert.equal(last.session_id, p.session_id);
      if (p.agent_id) assert.equal(last.agent_id, p.agent_id);
    }
    // Nothing is pending: no fixture may block or deny.
    assert.equal(r.response.decision, undefined);
    assert.equal(r.response.hookSpecificOutput?.permissionDecision, undefined);
  });

  test(`fixture ${name} on an unattached session is inert`, () => {
    const t = setup();
    const p = fixture(name);
    const r = route(p.hook_event_name, p, { ...t.stores, now: T0 });
    assert.deepEqual(r.response, {});
    assert.ok(r.effects.every((e) => e.type === 'see_session'));
  });
}

test('SubagentStart answers with the phase and the report sections', () => {
  const t = setup();
  const p = fixture('SubagentStart');
  t.attach(p.session_id);
  const ctx = t.hook(p).response.hookSpecificOutput;
  assert.equal(ctx.hookEventName, 'SubagentStart');
  assert.match(ctx.additionalContext, /## Result/);
});

test('UserPromptSubmit of a task notification is a background_agent prompt carrying the agent and the call', () => {
  const t = setup();
  // The placeholders contain "<": use plain ids in a copy so the tags parse as real ones do.
  const p = copy(fixture('UserPromptSubmit.task-notification'));
  p.prompt = p.prompt.replace('<task-id><AGENT_ID>', '<task-id>agent1').replace('<tool-use-id><TOOL_USE_ID>', '<tool-use-id>toolu_1');
  t.attach(p.session_id);
  t.hook(p);
  const e = t.events('prompt')[0];
  assert.equal(e.data.origin, 'background_agent');
  assert.equal(e.data.task_id, 'agent1');
  assert.equal(e.data.tool_use_id, 'toolu_1');
  assert.equal(e.data.status, 'completed');
});

// ---- 1. Stop for the main session while background agents run

test('main Stop with background work in flight is not final and not "Stopped"', () => {
  const t = setup();
  const p = fixture('Stop');
  t.attach(p.session_id);
  t.hook(p);
  const e = t.events('response')[0];
  assert.equal(e.data.final, false);
  assert.equal(e.data.background_tasks.length, 2);
  assert.equal(e.data.background_tasks[0].agent_type, 'critic');
  assert.match(e.summary, /Waiting for 2 background tasks/);
  assert.doesNotMatch(e.summary, /^Stopped/);
  assert.equal(deriveState(t.events()).sessions[p.session_id].finished, false);
});

test('main Stop with no background work is final; a task notification reopens the turn', () => {
  const t = setup();
  const p = copy(fixture('Stop'));
  p.background_tasks = [];
  p.last_assistant_message = 'Both agents agree.';
  t.attach(p.session_id);
  t.hook(p);
  const e = t.events('response')[0];
  assert.equal(e.data.final, true);
  assert.equal(e.summary, 'Both agents agree.');
  assert.equal(deriveState(t.events()).sessions[p.session_id].finished, true);
  t.hook(fixture('UserPromptSubmit.task-notification'));
  assert.equal(deriveState(t.events()).sessions[p.session_id].finished, false);
});

test('main Stop: tasks that already completed do not count as in flight; odd lists are tolerated', () => {
  const t = setup();
  const p = copy(fixture('Stop'));
  p.background_tasks = [{ id: 'a', status: 'completed' }, { id: 'b', status: 'failed' }];
  t.attach(p.session_id);
  t.hook(p);
  assert.equal(t.events('response')[0].data.final, true);
  for (const odd of [null, 'x', 5, [null, 'x', 3], {}]) {
    const q = copy(fixture('Stop'));
    q.background_tasks = odd;
    assert.doesNotThrow(() => t.hook(q));
  }
});

test('the early Stop still delivers a pending message and keeps the loop protection', () => {
  const t = setup();
  const p = fixture('Stop');
  t.attach(p.session_id);
  for (let i = 0; i < 5; i++) t.stores.inbox.add({ text: `m${i}`, target: { kind: 'orchestrator' }, ts: T0 });
  const first = t.hook(p);
  assert.equal(first.response.decision, 'block');
  const warnings = [];
  t.stores.onWarn = (w) => warnings.push(w);
  const decisions = [first.response.decision];
  for (let i = 0; i < 4; i++) {
    const q = copy(p);
    q.stop_hook_active = true;
    t.stores.inbox.add({ text: `n${i}`, target: { kind: 'orchestrator' }, ts: T0 });
    decisions.push(t.hook(q).response.decision);
  }
  assert.deepEqual(decisions.slice(0, 3), ['block', 'block', 'block']);
  assert.equal(decisions[3], undefined);
});

test('SubagentStop is the completion of that agent: final, and it leaves the active list', () => {
  const t = setup();
  const start = fixture('SubagentStart');
  t.attach(start.session_id);
  t.hook(start);
  t.hook(fixture('PreToolUse.subagent'));
  assert.equal(deriveState(t.events()).sessions[start.session_id].active.length, 1);
  // The real SubagentStop lists the agent itself among the running background tasks: it is still done.
  t.hook(fixture('SubagentStop'));
  const e = t.events('response')[0];
  assert.equal(e.data.final, true);
  assert.equal(deriveState(t.events()).sessions[start.session_id].active.length, 0);
});

// ---- 2. async launch versus completion

test('PostToolUse of a background Agent call is a launch, with the agent id', () => {
  const t = setup();
  const p = fixture('PostToolUse.delegation');
  t.attach(p.session_id);
  t.hook(p);
  const e = t.events('tool_result')[0];
  assert.equal(e.summary, 'Agent launched (9 ms)');
  assert.equal(e.data.launched, true);
  assert.equal(e.data.agent_id, '<AGENT_ID>');
});

test('PostToolUse of a foreground Agent call is a completion', () => {
  const t = setup();
  const p = fixture('PostToolUse.delegation-foreground');
  t.attach(p.session_id);
  t.hook(p);
  const e = t.events('tool_result')[0];
  assert.match(e.summary, /^Agent done/);
  assert.equal(e.data.launched, false);
});

test('a delegation payload without a tool_response object is tolerated', () => {
  const t = setup();
  const p = copy(fixture('PostToolUse.delegation'));
  t.attach(p.session_id);
  for (const odd of [undefined, null, 'x', [], { status: 7, agentId: {} }]) {
    p.tool_response = odd;
    assert.doesNotThrow(() => t.hook(p));
  }
  assert.match(t.events('tool_result')[0].summary, /^Agent done/);
});

// ---- 3. exact pairing

/** Two same-type agents started together, under different parents (the orchestrator and builder b1). */
function twoParents(t) {
  const sid = fixture('SubagentStart').session_id;
  t.attach(sid);
  const pre = (parentId, toolUseId) => {
    const p = copy(parentId ? fixture('PreToolUse.delegation.subagent') : fixture('PreToolUse.delegation'));
    p.tool_input.subagent_type = 'critic';
    p.tool_use_id = toolUseId;
    if (parentId) p.agent_id = parentId;
    return p;
  };
  t.hook(pre(null, 'tu_orch'));
  t.hook(pre('b1', 'tu_b1'));
  const start = (id) => {
    const p = copy(fixture('SubagentStart'));
    p.agent_id = id;
    return p;
  };
  return { pre, start };
}

const launched = (toolUseId, agentId, parent) => {
  const p = copy(parent ? fixture('PostToolUse.delegation-foreground') : fixture('PostToolUse.delegation'));
  p.tool_use_id = toolUseId;
  p.tool_response.agentId = agentId;
  p.tool_input.subagent_type = 'critic';
  if (parent) p.agent_id = parent;
  return p;
};

test('pairing: the FIFO guess is repaired by the agent id in the delegation tool response', () => {
  const t = setup();
  const { start } = twoParents(t);
  // Real order of events: the agent of the BUILDER's call started first, so FIFO guesses wrong.
  t.hook(start('X1'));
  t.hook(start('X2'));
  assert.equal(t.stores.lineage.parentOf('X1'), null, 'FIFO guess: X1 under the orchestrator');
  assert.equal(t.stores.lineage.parentOf('X2'), 'b1');
  t.hook(launched('tu_b1', 'X1', 'b1'));
  assert.equal(t.stores.lineage.parentOf('X1'), 'b1');
  assert.equal(t.stores.lineage.parentOf('X2'), null);
  assert.equal(t.stores.lineage.toolUseOf('X1'), 'tu_b1');
  assert.equal(t.stores.lineage.toolUseOf('X2'), 'tu_orch');
  const fixes = t.events('delegation').filter((e) => e.data?.action === 'paired');
  assert.deepEqual(fixes.map((e) => [e.agent_id, e.parent_id ?? null]).sort(), [['X1', 'b1'], ['X2', null]]);
});

test('pairing: the task notification links the agent to the delegation (task-id, tool-use-id)', () => {
  const t = setup();
  const { start } = twoParents(t);
  t.hook(start('X1'));
  t.hook(start('X2'));
  const n = copy(fixture('UserPromptSubmit.task-notification'));
  n.prompt = n.prompt.replace('<AGENT_ID>', 'X1').replace('<TOOL_USE_ID>', 'tu_b1');
  t.hook(n);
  assert.equal(t.stores.lineage.parentOf('X1'), 'b1');
  assert.equal(t.stores.lineage.parentOf('X2'), null);
});

test('pairing: a link that arrives before the SubagentStart wins over FIFO', () => {
  const t = setup();
  const { start } = twoParents(t);
  t.hook(launched('tu_b1', 'X1', 'b1'));
  const r = t.hook(start('X1'));
  assert.equal(r.effects.find((e) => e.type === 'event').event.parent_id, 'b1');
  t.hook(start('X2'));
  assert.equal(t.stores.lineage.parentOf('X1'), 'b1');
  assert.equal(t.stores.lineage.parentOf('X2'), null);
});

test('pairing: a correct FIFO guess is confirmed without noise; the oldest-pending rule is the fallback', () => {
  const t = setup();
  const { start } = twoParents(t);
  t.hook(start('X1'));
  t.hook(start('X2'));
  t.hook(launched('tu_orch', 'X1'));
  t.hook(launched('tu_b1', 'X2', 'b1'));
  assert.equal(t.events('delegation').filter((e) => e.data?.action === 'paired').length, 0);
  assert.equal(t.stores.lineage.parentOf('X2'), 'b1');
  // No link has arrived for a third agent: oldest pending of its type.
  const later = setup();
  const k = twoParents(later);
  later.hook(k.start('Y1'));
  assert.equal(later.stores.lineage.parentOf('Y1'), null);
  assert.equal(later.stores.lineage.toolUseOf('Y1'), 'tu_orch');
});

// ---- 8. message delivery at stop time

test('a stop-time block tells the agent to act on the message and repeat its full final report', () => {
  const t = setup();
  const p = fixture('SubagentStop.after-block');
  const q = copy(p);
  q.stop_hook_active = false;
  t.attach(p.session_id);
  t.stores.inbox.add({ text: 'Also end your answer with the word KUMQUAT.', target: { kind: 'instance', agent_id: p.agent_id }, ts: T0 });
  const r = t.hook(q);
  assert.equal(r.response.decision, 'block');
  assert.match(r.response.reason, /^\[Message from the human via the Antfarm panel, \d\d:\d\d\] Also end your answer with the word KUMQUAT\./);
  assert.match(r.response.reason, /COMPLETE final report/);
  assert.match(r.response.reason, /## Result/);
  assert.match(r.response.reason, /agent that called you/);
  // The second stop (stop_hook_active: true, as recorded) is allowed.
  assert.deepEqual(t.hook(p).response, {});
});

// ---- 7. transcript path of a running agent

test('the transcript of a running agent is derived from the session transcript path', () => {
  const p = fixture('PreToolUse.subagent');
  const stop = fixture('SubagentStop');
  // Same result as the path Claude Code reports at SubagentStop.
  assert.equal(subagentTranscriptPath(p.transcript_path, 'A1'), stop.agent_transcript_path.replace('<AGENT_ID>', 'A1'));
  assert.equal(subagentTranscriptPath('/h/p/s1.jsonl', 'a1'), '/h/p/s1/subagents/agent-a1.jsonl');
  assert.equal(subagentTranscriptPath('/h/p/s1.json', 'a1'), null);
  assert.equal(subagentTranscriptPath(undefined, 'a1'), null);
  assert.equal(subagentTranscriptPath('/h/s1.jsonl', '../x'), null);
});

// ---- 5. hand-back framing

test('stripHandback removes the harness frame and the two-space indent', () => {
  const framed = [
    '[Subagent hand-back] The text below is the final report. The harness indents every line of the report.',
    '  ## Result',
    '  It adds numbers.',
    '',
    '  ## Open issues',
    '  none',
    'agentId: a1 (use SendMessage to continue)',
    '<usage>subagent_tokens: 10</usage>',
  ].join('\n');
  assert.equal(stripHandback(framed), '## Result\nIt adds numbers.\n\n## Open issues\nnone');
  assert.equal(stripHandback('plain text'), 'plain text');
  assert.equal(stripHandback('[Subagent hand-back] only a header'), '[Subagent hand-back] only a header');
  assert.equal(stripHandback(undefined), undefined);
});
