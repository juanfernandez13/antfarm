import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createServer } from '../../src/server/http.mjs';
import { boot, makeProject, raw, ROOT, SID } from './_harness.mjs';

const PANEL = path.join(ROOT, 'src', 'panel');

test('GET / with the right Host serves the panel with the token injected and no inline script or style', async () => {
  const t = await boot({ panelDir: PANEL });
  try {
    const host = `127.0.0.1:${t.port}`;
    const r = await raw(t.port, { path: '/', headers: { host } });
    assert.equal(r.status, 200);
    assert.match(r.headers['content-type'], /text\/html/);
    assert.ok(r.text.includes(`name="antfarm-token" content="${t.server.token}"`));
    assert.ok(!r.text.includes('__PANEL_TOKEN__'));
    assert.ok(!/<script(?![^>]*\ssrc=)[^>]*>/i.test(r.text), 'no inline script');
    assert.ok(!/<style/i.test(r.text) && !/\sstyle=/i.test(r.text), 'no inline style');
    assert.ok(!/https?:\/\//i.test(r.text), 'no external URL');
    assert.match(r.headers['content-security-policy'], /script-src 'self'/);
    for (const f of ['model.js', 'demo.js', 'live.js', 'panel.js']) {
      const s = await raw(t.port, { path: `/${f}`, headers: { host } });
      assert.equal(s.status, 200, f);
      assert.match(s.headers['content-type'], /javascript/);
      assert.ok(!s.text.includes(t.server.token));
    }
    assert.equal((await raw(t.port, { path: '/panel.css', headers: { host } })).status, 200);
    assert.equal((await raw(t.port, { path: '/', headers: { host: 'evil.example' } })).status, 403);
  } finally {
    await t.close();
  }
});

test('the panel source has no personal path, e-mail address or external host', () => {
  for (const f of fs.readdirSync(PANEL)) {
    const text = fs.readFileSync(path.join(PANEL, f), 'utf8');
    assert.ok(!/[A-Za-z]:\\Users|\/home\/|\/Users\//.test(text), `${f}: personal path`);
    assert.ok(!/[\w.+-]+@[\w-]+\.[\w.]+/.test(text), `${f}: e-mail address`);
    assert.ok(!/fonts\.googleapis|fonts\.gstatic|cdn\./i.test(text), `${f}: external host`);
  }
});

test('GET /api/agents lists enabled; PUT enabled switches an agent off and on and is persisted', async () => {
  const projectDir = makeProject();
  let t = await boot({ projectDir });
  try {
    const list = (await t.api('GET', '/api/agents')).json.agents;
    assert.ok(list.every((a) => a.enabled === true));
    const off = await t.api('PUT', '/api/agents/critic', { enabled: false });
    assert.equal(off.status, 200);
    assert.equal(off.json.enabled, false);
    const after = (await t.api('GET', '/api/agents')).json.agents;
    assert.equal(after.find((a) => a.id === 'critic').enabled, false);
    assert.equal(after.find((a) => a.id === 'keeper').enabled, true);
    // The agent file is untouched.
    assert.ok(!/enabled/.test(fs.readFileSync(path.join(projectDir, '.claude', 'agents', 'antfarm', 'critic.md'), 'utf8')));
    const ev = t.events().find((e) => e.kind === 'power_changed');
    assert.deepEqual(ev.data.changed, ['enabled']);
    assert.equal(ev.data.enabled, false);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(t.runtimeDir, 'disabled.json'), 'utf8')), ['critic']);

    // Survives a restart of the server.
    await t.server.stop();
    const again = createServer({ projectDir, port: 0, panelDir: path.join(projectDir, 'none'), idleMs: 3_600_000 });
    await again.start();
    const r = await raw(again.port, { path: '/api/agents', headers: { host: `127.0.0.1:${again.port}`, authorization: `Bearer ${again.token}` } });
    assert.equal(r.json.agents.find((a) => a.id === 'critic').enabled, false);
    await again.stop();

    t = await boot({ projectDir });
    assert.equal((await t.api('PUT', '/api/agents/critic', { enabled: true })).json.enabled, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(t.runtimeDir, 'disabled.json'), 'utf8')), []);
  } finally {
    await t.close();
  }
});

test('PUT enabled validates: boolean only, the orchestrator cannot be switched off, unknown agents are 404', async () => {
  const t = await boot();
  try {
    assert.equal((await t.api('PUT', '/api/agents/critic', { enabled: 'no' })).status, 400);
    assert.equal((await t.api('PUT', '/api/agents/orchestrator', { enabled: false })).status, 400);
    assert.equal((await t.api('PUT', '/api/agents/no-such-agent', { enabled: false })).status, 404);
    assert.equal((await t.api('PUT', '/api/agents/critic', { enabled: true })).status, 200); // already on: fine, no event
    assert.equal(t.events().filter((e) => e.kind === 'power_changed').length, 0);
  } finally {
    await t.close();
  }
});

test('end to end: a delegation to an agent switched off on the panel is denied through /hook, and allowed again after', async () => {
  const t = await boot();
  try {
    await t.attach();
    await t.api('PUT', '/api/agents/critic', { enabled: false });
    const call = (id) => t.hook('PreToolUse', t.payload({ hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_use_id: id, tool_input: { subagent_type: 'critic', description: 'Challenge', prompt: 'p' } }));
    const denied = await call('tu_a');
    assert.equal(denied.json.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(denied.json.hookSpecificOutput.permissionDecisionReason, /switched off by the human on the Antfarm panel/);
    const ev = t.events().filter((e) => e.kind === 'denied');
    assert.equal(ev.length, 1);
    assert.equal(ev[0].data.by, 'disabled');
    assert.equal(t.events().filter((e) => e.kind === 'delegation').length, 0);
    await t.api('PUT', '/api/agents/critic', { enabled: true });
    assert.deepEqual((await call('tu_b')).json, {});
    assert.equal(t.events().filter((e) => e.kind === 'delegation').length, 1);
  } finally {
    await t.close();
  }
});

test('GET /api/events filters by session and agent type, caps the limit and validates', async () => {
  const t = await boot();
  try {
    await t.attach();
    await t.startAgent('a1', 'critic');
    await t.startAgent('a2', 'keeper');
    const all = (await t.api('GET', '/api/events')).json.events;
    assert.ok(all.length >= 3);
    const critic = (await t.api('GET', '/api/events?agent_type=critic')).json.events;
    assert.ok(critic.length === 1 && critic[0].agent_type === 'critic');
    assert.equal((await t.api('GET', `/api/events?session_id=${SID}&limit=2`)).json.events.length, 2);
    assert.equal((await t.api('GET', '/api/events?session_id=other')).json.events.filter((e) => e.session_id).length, 0);
    assert.equal((await t.api('GET', '/api/events?agent_type=..%2Fx')).status, 400);
    assert.equal((await t.api('GET', '/api/events?limit=-3')).json.events.length, all.length);
    const noToken = await raw(t.port, { path: '/api/events', headers: { host: `127.0.0.1:${t.port}` } });
    assert.equal(noToken.status, 401);
  } finally {
    await t.close();
  }
});

test('the context summary exposes thinking only when the transcript has it', async () => {
  const t = await boot();
  try {
    await t.attach();
    const file = path.join(t.projectDir, 'tr.jsonl');
    fs.writeFileSync(file, JSON.stringify({ message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'Vou conferir o escopo.' }, { type: 'text', text: 'pronto' }], usage: { input_tokens: 5, output_tokens: 2 } } }));
    const plain = path.join(t.projectDir, 'plain.jsonl');
    fs.writeFileSync(plain, JSON.stringify({ message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }));
    await t.hook('SubagentStop', t.payload({ hook_event_name: 'SubagentStop', agent_id: 'k1', agent_type: 'critic', last_assistant_message: 'x', agent_transcript_path: file }));
    await t.hook('SubagentStop', t.payload({ hook_event_name: 'SubagentStop', agent_id: 'k2', agent_type: 'keeper', last_assistant_message: 'x', agent_transcript_path: plain }));
    assert.deepEqual((await t.api('GET', '/api/agents/critic/context')).json.thinking, ['Vou conferir o escopo.']);
    assert.deepEqual((await t.api('GET', '/api/agents/keeper/context')).json.thinking, []);
    assert.deepEqual((await t.api('GET', '/api/agents/security/context')).json.thinking, []);
  } finally {
    await t.close();
  }
});
