import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { NAME, STATE_DIR } from '../../src/name.mjs';
import { PAUSE_DENY_REASON } from '../../src/server/pause.mjs';
import { boot, raw, SECRET_HEADER, SID, sleep, until } from './_harness.mjs';

const ctx = (r) => r.json?.hookSpecificOutput?.additionalContext;
const denyReason = (r) => r.json?.hookSpecificOutput?.permissionDecisionReason;
const pre = (t, agent, tool, input) => t.hook('PreToolUse', t.payload({ hook_event_name: 'PreToolUse', agent_id: agent?.[0], agent_type: agent?.[1], tool_name: tool, tool_input: input, tool_use_id: 'tu_1' }));
const post = (t, agent, tool = 'Read') => t.hook('PostToolUse', t.payload({ hook_event_name: 'PostToolUse', agent_id: agent[0], agent_type: agent[1], tool_name: tool, tool_input: {}, tool_response: 'ok', tool_use_id: 'tu_1' }));

test('hook route rejects a missing secret, a wrong secret, an Origin header and a non-JSON content type', async () => {
  const t = await boot();
  try {
    const body = t.payload({ prompt: 'hi' });
    const json = { 'content-type': 'application/json' };
    assert.equal((await raw(t.port, { method: 'POST', path: '/hook/UserPromptSubmit', headers: json, body })).status, 401);
    assert.equal((await raw(t.port, { method: 'POST', path: '/hook/UserPromptSubmit', headers: { ...json, [SECRET_HEADER]: 'nope' }, body })).status, 401);
    assert.equal((await t.hook('UserPromptSubmit', body, { origin: 'http://evil.example' })).status, 403);
    assert.equal((await t.hook('UserPromptSubmit', body, { 'content-type': 'text/plain' })).status, 415);
    assert.equal((await raw(t.port, { method: 'GET', path: '/hook/Stop', headers: { [SECRET_HEADER]: t.server.secret } })).status, 405);
    const cliOrigin = await raw(t.port, { method: 'POST', path: '/cli/status', headers: { ...json, [SECRET_HEADER]: t.server.secret, origin: 'http://localhost' }, body: {} });
    assert.equal(cliOrigin.status, 403);
    assert.equal(t.events().length, 0);
  } finally {
    await t.close();
  }
});

test('an unattached session gets {} and writes no event', async () => {
  const t = await boot();
  try {
    for (const [ev, extra] of [
      ['SessionStart', { source: 'startup' }],
      ['UserPromptSubmit', { prompt: 'hello' }],
      ['UserPromptSubmit', { prompt: `/${NAME}:init` }],
      ['PreToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' } }],
    ]) {
      const r = await t.hook(ev, t.payload({ hook_event_name: ev, ...extra }));
      assert.equal(r.status, 200);
      assert.deepEqual(r.json, {});
    }
    assert.equal(t.events().length, 0);
    assert.equal(fs.existsSync(path.join(t.runtimeDir, 'events.jsonl')), false);
  } finally {
    await t.close();
  }
});

test('malformed input never blocks: invalid JSON and internal errors answer {} with 200', async () => {
  const t = await boot();
  try {
    const bad = await raw(t.port, { method: 'POST', path: '/hook/PreToolUse', headers: { 'content-type': 'application/json', [SECRET_HEADER]: t.server.secret }, body: '{not json' });
    assert.equal(bad.status, 200);
    assert.deepEqual(bad.json, {});
    const weird = await t.hook('Bogus-Event!', {});
    assert.deepEqual(weird.json, {});
  } finally {
    await t.close();
  }
});

test('a prompt starting with the product command attaches; later events reach events.jsonl and state.json', async () => {
  const t = await boot();
  try {
    assert.deepEqual((await t.attach()).json, {});
    const start = await t.startAgent('a1', 'builder');
    assert.match(ctx(start), /Current phase/);
    await pre(t, ['a1', 'builder'], 'Read', { file_path: 'src/x.js' });
    const kinds = t.events().map((e) => e.kind);
    assert.deepEqual(kinds.slice(0, 4), ['session', 'prompt', 'agent_start', 'tool']);
    const s = t.state().sessions[SID];
    assert.equal(s.attached, true);
    assert.deepEqual(s.active, [{ agent_id: 'a1', agent_type: 'builder', status: 'tool' }]);
    // The API sees the same.
    const st = await t.api('GET', '/api/state');
    assert.equal(st.json.state.sessions[SID].attached, true);
  } finally {
    await t.close();
  }
});

test('a message posted through the API is delivered exactly once to the next PostToolUse of that instance', async () => {
  const t = await boot();
  try {
    await t.attach();
    await t.startAgent('a1', 'builder');
    await t.startAgent('a2', 'builder');
    const sent = await t.api('POST', '/api/messages', { text: 'use tabs', target: { kind: 'instance', agent_id: 'a1' } });
    assert.equal(sent.status, 200);
    assert.equal(t.state().sessions[SID].pending_messages, 1);
    assert.deepEqual((await post(t, ['a2', 'builder'])).json, {}); // someone else
    const first = await post(t, ['a1', 'builder']);
    assert.match(ctx(first), /^\[Message from the human via the \w+ panel, \d\d:\d\d\] use tabs$/);
    assert.deepEqual((await post(t, ['a1', 'builder'])).json, {});
    const stop = await t.hook('SubagentStop', t.payload({ hook_event_name: 'SubagentStop', agent_id: 'a1', agent_type: 'builder', last_assistant_message: 'done' }));
    assert.deepEqual(stop.json, {});
    assert.equal(t.state().sessions[SID].pending_messages, 0);
    assert.equal(t.events().filter((e) => e.kind === 'message_delivered').length, 1);
    // Validation
    assert.equal((await t.api('POST', '/api/messages', { text: '', target: { kind: 'all' } })).status, 400);
    assert.equal((await t.api('POST', '/api/messages', { text: 'x', target: { kind: 'instance', agent_id: '../x' } })).status, 400);
  } finally {
    await t.close();
  }
});

test('pause holds a PreToolUse request and resume releases it with {}', async () => {
  const t = await boot();
  try {
    await t.attach();
    await t.startAgent('a1', 'builder');
    assert.equal((await t.api('POST', '/api/pause', { target: { kind: 'instance', agent_id: 'a1' }, action: 'pause' })).status, 200);
    let settled = false;
    const held = pre(t, ['a1', 'builder'], 'Read', { file_path: 'a.txt' }).then((r) => {
      settled = true;
      return r;
    });
    await until(() => t.events().some((e) => e.kind === 'paused' && e.summary?.startsWith('Held')));
    await sleep(80);
    assert.equal(settled, false);
    assert.equal(t.state().sessions[SID].active[0].status, 'paused');
    await t.api('POST', '/api/pause', { target: { kind: 'instance', agent_id: 'a1' }, action: 'resume' });
    const r = await held;
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, {});
    assert.ok(t.events().some((e) => e.kind === 'resumed'));
  } finally {
    await t.close();
  }
});

test('a held PreToolUse is denied with the pause reason when the hold runs out', async () => {
  const t = await boot({ holdCapMs: 60 });
  try {
    await t.attach();
    await t.startAgent('a1', 'builder');
    await t.api('POST', '/api/pause', { target: { kind: 'agent_type', agent_type: 'builder' }, action: 'pause' });
    const r = await pre(t, ['a1', 'builder'], 'Read', { file_path: 'a.txt' });
    assert.equal(denyReason(r), PAUSE_DENY_REASON);
  } finally {
    await t.close();
  }
});

test('a tool removed on the panel is denied on the next call', async () => {
  const t = await boot();
  try {
    await t.attach();
    await t.startAgent('a1', 'builder');
    assert.deepEqual((await pre(t, ['a1', 'builder'], 'Bash', { command: 'ls' })).json, {});
    const put = await t.api('PUT', '/api/agents/builder', { tools: ['Read', 'Grep'] });
    assert.equal(put.status, 200);
    const r = await pre(t, ['a1', 'builder'], 'Bash', { command: 'ls' });
    assert.equal(r.json.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(denyReason(r), /removed by the human/);
    assert.deepEqual((await pre(t, ['a1', 'builder'], 'Read', { file_path: 'x' })).json, {});
  } finally {
    await t.close();
  }
});

test('an edit to a protected file is denied', async () => {
  const t = await boot();
  try {
    await t.attach();
    await t.startAgent('a1', 'builder');
    for (const file of ['.claude/settings.json', '.claude/agents/antfarm/builder.md', path.join(t.projectDir, STATE_DIR, 'flow.json')]) {
      const r = await pre(t, ['a1', 'builder'], 'Edit', { file_path: file });
      assert.equal(r.json.hookSpecificOutput.permissionDecision, 'deny', file);
    }
    assert.deepEqual((await pre(t, ['a1', 'builder'], 'Edit', { file_path: 'src/app.js' })).json, {});
    assert.ok(t.events().some((e) => e.kind === 'denied'));
  } finally {
    await t.close();
  }
});

test('SessionStart after a compaction re-injects the state; the instance transcript summary is tolerant', async () => {
  const t = await boot();
  try {
    await t.attach();
    const restored = await t.hook('SessionStart', t.payload({ hook_event_name: 'SessionStart', source: 'compact' }));
    assert.match(ctx(restored), /state restored after compact/);

    await t.startAgent('a7', 'critic');
    const transcript = path.join(t.projectDir, 'agent-a7.jsonl');
    fs.writeFileSync(
      transcript,
      [
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'review this' } }),
        'not json at all',
        JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'verdict: keep' }], usage: { input_tokens: 10, output_tokens: 4 } } }),
        JSON.stringify([1, 2]),
        '{"half":',
      ].join('\n'),
    );
    await t.hook('SubagentStop', t.payload({ hook_event_name: 'SubagentStop', agent_id: 'a7', agent_type: 'critic', last_assistant_message: 'ok', agent_transcript_path: transcript }));
    for (const id of ['a7', 'critic']) {
      const r = await t.api('GET', `/api/agents/${id}/context`);
      assert.equal(r.status, 200);
      assert.equal(r.json.available, true);
      assert.equal(r.json.message_count, 2);
      assert.equal(r.json.messages[1].text, 'verdict: keep');
      assert.equal(r.json.usage.input_tokens, 10);
      assert.equal(r.json.skipped, 3);
    }
    const none = await t.api('GET', '/api/agents/security/context');
    assert.equal(none.status, 200);
    assert.equal(none.json.available, false);
  } finally {
    await t.close();
  }
});
