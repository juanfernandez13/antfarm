import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { boot, ROOT, runNode } from './_harness.mjs';
import { simulate } from '../../scripts/simulate.mjs';

const PANEL = path.join(ROOT, 'src', 'panel');
const SPEED = 400;

test('simulate.mjs plays the story against a running server and leaves a coherent events.jsonl and state.json', async () => {
  const t = await boot({ panelDir: PANEL });
  try {
    const r = await simulate({ project: t.projectDir, speed: SPEED, quiet: true });
    assert.equal(r.message_sent, true);
    assert.equal(r.skipped.length, 0);
    const events = t.events();

    // Modes seen: one ideation task, then one construction task; nothing moves from one to the other by itself.
    const phases = events.filter((e) => e.kind === 'phase').map((e) => e.data.phase);
    assert.deepEqual(phases, ['ideation', 'construction']);

    // Two prompts, the first one attaches the session.
    assert.equal(events.filter((e) => e.kind === 'prompt').length, 2);
    assert.ok(events.some((e) => e.kind === 'session' && e.data.action === 'attach'));

    // Every delegation is paired with a start of the same type; the orchestrator invokes them all.
    const delegations = events.filter((e) => e.kind === 'delegation');
    const starts = events.filter((e) => e.kind === 'agent_start');
    assert.equal(delegations.length, r.delegations);
    assert.equal(starts.length, delegations.length);
    const pending = [...delegations];
    for (const s of starts) {
      const i = pending.findIndex((d) => d.data.subagent_type === s.agent_type);
      assert.ok(i >= 0, `no delegation for ${s.agent_type}`);
      const d = pending.splice(i, 1)[0];
      assert.equal(s.parent_id, d.agent_id, `${s.agent_type}: parent`);
    }
    assert.ok(starts.every((s) => s.parent_id === undefined), 'agents do not delegate: the orchestrator invokes each one');
    assert.deepEqual([...new Set(starts.map((s) => s.agent_type))].sort(), ['architect', 'builder', 'critic', 'designer', 'interrogator', 'keeper', 'prototyper', 'reviewer']);

    // Every started agent has its tool, a result and a final response; nothing was denied.
    for (const s of starts) {
      const mine = events.filter((e) => e.agent_id === s.agent_id);
      for (const kind of ['tool', 'tool_result', 'response']) assert.ok(mine.some((e) => e.kind === kind), `${s.agent_type}: ${kind}`);
    }
    assert.equal(events.filter((e) => e.kind === 'denied').length, 0);
    assert.ok(events.some((e) => e.kind === 'permission_wait'));

    // At least one message from the human was delivered, to the agent it was meant for.
    const sent = events.find((e) => e.kind === 'human_message');
    const delivered = events.filter((e) => e.kind === 'message_delivered');
    assert.ok(sent && delivered.length >= 1);
    assert.ok(delivered.some((e) => e.agent_type === 'interrogator' && e.data.message_ids.includes(sent.data.message_id)));

    // state.json: the session is attached, finished, nothing active or pending.
    const state = t.state().sessions[r.session_id];
    assert.equal(state.attached, true);
    assert.equal(state.phase, 'construction');
    assert.deepEqual(state.active, []);
    assert.equal(state.pending_messages, 0);
    assert.equal(state.pending_gates + state.pending_questions, 0);

    // The thinking in the simulated transcripts reaches the context view.
    const ctx = (await t.api('GET', '/api/agents/architect/context')).json;
    assert.equal(ctx.available, true);
    assert.ok(ctx.thinking.length === 1 && ctx.usage.input_tokens > 0);
  } finally {
    await t.close();
  }
});

test('simulate.mjs honours a delegation refused because the agent was switched off', async () => {
  const t = await boot({ panelDir: PANEL });
  try {
    await t.api('PUT', '/api/agents/critic', { enabled: false });
    const r = await simulate({ project: t.projectDir, speed: SPEED, quiet: true, message: false });
    assert.deepEqual(r.skipped, ['critic']);
    assert.equal(r.message_sent, false);
    const events = t.events();
    assert.equal(events.filter((e) => e.kind === 'denied' && e.data.by === 'disabled').length, 1);
    assert.ok(!events.some((e) => e.kind === 'agent_start' && e.agent_type === 'critic'));
  } finally {
    await t.close();
  }
});

test('the command line: no server gives a clear error, a running one is played', async () => {
  const t = await boot({ panelDir: PANEL });
  try {
    const script = path.join(ROOT, 'scripts', 'simulate.mjs');
    const ok = await runNode([script, '--project', t.projectDir, '--speed', String(SPEED), '--quiet']);
    assert.equal(ok.code, 0, ok.stderr);
    assert.match(ok.stdout, /Simulated \d+ hook calls/);
    const empty = path.join(t.projectDir, 'nowhere');
    const bad = await runNode([script, '--project', empty]);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /No Antfarm server is running/);
    assert.equal((await runNode([script, '--bogus'])).code, 1);
  } finally {
    await t.close();
  }
});
