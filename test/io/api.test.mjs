import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { NAME } from '../../src/name.mjs';
import { boot, makeProject, raw, ROOT, sleep, tmpDir, until } from './_harness.mjs';

test('/api rejects a missing token, a wrong token, a wrong Host and a foreign Origin', async () => {
  const t = await boot();
  try {
    const host = `127.0.0.1:${t.port}`;
    const auth = `Bearer ${t.server.token}`;
    assert.equal((await raw(t.port, { path: '/api/state', headers: { host } })).status, 401);
    assert.equal((await raw(t.port, { path: '/api/state', headers: { host, authorization: 'Bearer wrong' } })).status, 401);
    assert.equal((await raw(t.port, { path: `/api/state?token=${t.server.token}`, headers: { host } })).status, 401); // query token is for the stream only
    assert.equal((await raw(t.port, { path: '/api/state', headers: { host: 'evil.example', authorization: auth } })).status, 403);
    assert.equal((await raw(t.port, { path: '/api/state', headers: { host: `evil.example:${t.port}`, authorization: auth } })).status, 403);
    assert.equal((await raw(t.port, { path: '/api/state', headers: { host, authorization: auth, origin: 'http://evil.example' } })).status, 403);
    assert.equal((await raw(t.port, { path: '/api/state', headers: { host, authorization: auth, origin: `http://localhost:${t.port + 1}` } })).status, 403);
    assert.equal((await raw(t.port, { path: '/api/state', headers: { host, authorization: auth } })).status, 200);
    assert.equal((await raw(t.port, { path: '/api/state', headers: { host: `localhost:${t.port}`, authorization: auth, origin: `http://localhost:${t.port}` } })).status, 200);
    // A write needs JSON as well.
    const form = await t.api('POST', '/api/messages', 'text=hi', { 'content-type': 'text/plain' });
    assert.equal(form.status, 415);
    assert.equal((await t.api('GET', '/api/nope')).status, 404);
  } finally {
    await t.close();
  }
});

test('start writes server.json (nothing secret), a private secret file, and stop removes server.json; a busy port fails clearly', async () => {
  const t = await boot();
  try {
    const info = JSON.parse(fs.readFileSync(path.join(t.runtimeDir, 'server.json'), 'utf8'));
    assert.deepEqual(Object.keys(info).sort(), ['pid', 'port', 'started']);
    assert.equal(info.port, t.port);
    assert.equal(info.pid, process.pid);
    const secret = fs.readFileSync(path.join(t.runtimeDir, 'secret'), 'utf8');
    assert.equal(secret, t.server.secret);
    assert.ok(!JSON.stringify(info).includes(t.server.token));
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(t.runtimeDir, 'secret')).mode & 0o777, 0o600);

    const { createServer } = await import('../../src/server/http.mjs');
    const other = tmpDir();
    const clash = createServer({ projectDir: other, port: t.port });
    await assert.rejects(() => clash.start(), /already in use/);
    fs.rmSync(other, { recursive: true, force: true });

    await t.server.stop();
    assert.equal(fs.existsSync(path.join(t.runtimeDir, 'server.json')), false);
  } finally {
    await t.close();
  }
});

test('idle shutdown stops the server after idleMs without session activity', async () => {
  let idled = false;
  const t = await boot({ idleMs: 120, onIdle: () => (idled = true) });
  try {
    await t.attach(); // activity resets the timer
    await until(() => idled, 3000);
    assert.equal(fs.existsSync(path.join(t.runtimeDir, 'server.json')), false);
    await assert.rejects(() => raw(t.port, { path: '/' }));
  } finally {
    await t.close();
  }
});

test('gate opened through /cli/gate resolves when decided through the API, with the right status', async () => {
  const t = await boot();
  try {
    await t.attach();
    const pending = t.cli('gate', { id: 'spec', title: 'Approve the spec', file: 'docs/spec-x.md', wait_ms: 5000 });
    const gate = await until(async () => (await t.api('GET', '/api/state')).json.items.find((i) => i.kind === 'gate'));
    assert.equal(gate.status, 'open');
    assert.equal(t.state().sessions['sess-1'].pending_gates, 1);
    // A retry of the same gate joins the open one instead of opening another.
    const retry = t.cli('gate', { id: 'spec', title: 'Approve the spec', wait_ms: 5000 });
    await sleep(40);
    assert.equal((await t.api('GET', '/api/state')).json.items.filter((i) => i.kind === 'gate').length, 1);
    assert.equal((await t.api('POST', `/api/gates/${gate.id}/decision`, { decision: 'maybe' })).status, 400);
    const dec = await t.api('POST', `/api/gates/${gate.id}/decision`, { decision: 'changes_requested', comment: 'rename x' });
    assert.equal(dec.status, 200);
    const [a, b] = await Promise.all([pending, retry]);
    assert.deepEqual([a.json.status, a.json.comment], ['changes_requested', 'rename x']);
    assert.equal(b.json.status, 'changes_requested');
    assert.equal((await t.api('POST', `/api/gates/${gate.id}/decision`, { decision: 'approved' })).status, 409);
    assert.equal(t.state().sessions['sess-1'].pending_gates, 0);

    // Decided while nobody waits: the retry collects the decision.
    const first = t.cli('gate', { id: 'delivery', title: 'Deliver', wait_ms: 30 });
    assert.equal((await first).json.status, 'timeout');
    const open = (await t.api('GET', '/api/state')).json.items.find((i) => i.title === 'Deliver');
    await t.api('POST', `/api/gates/${open.id}/decision`, { decision: 'approved' });
    const collected = await t.cli('gate', { id: 'delivery', title: 'Deliver', wait_ms: 1000 });
    assert.equal(collected.json.status, 'approved');
  } finally {
    await t.close();
  }
});

test('ask resolves with the answer; a short wait times out', async () => {
  const t = await boot();
  try {
    const pending = t.cli('ask', { question: 'Which database?', wait_ms: 5000 });
    const q = await until(async () => (await t.api('GET', '/api/state')).json.items.find((i) => i.kind === 'question'));
    assert.equal((await t.api('POST', `/api/questions/${q.id}/answer`, { text: '' })).status, 400);
    assert.equal((await t.api('POST', `/api/questions/${q.id}/answer`, { text: 'SQLite' })).status, 200);
    const r = await pending;
    assert.deepEqual([r.json.status, r.json.answer], ['answered', 'SQLite']);
    const slow = await t.cli('ask', { question: 'Anyone there?', wait_ms: 30 });
    assert.equal(slow.json.status, 'timeout');
    assert.equal((await t.cli('ask', { question: '  ' })).status, 400);
  } finally {
    await t.close();
  }
});

test('phase, suggestions and power requests through /cli; an approved agent suggestion creates the agent', async () => {
  const t = await boot();
  try {
    assert.equal((await t.cli('phase', { id: 'build', reason: 'x' })).status, 409); // nothing attached yet
    await t.attach();
    assert.equal((await t.cli('phase', { id: 'Bad Id' })).status, 400);
    assert.equal((await t.cli('phase', { id: 'construction', reason: 'tickets ready', step: '3/5' })).status, 200);
    assert.equal(t.state().sessions['sess-1'].phase, 'construction');
    assert.equal(t.state().sessions['sess-1'].step, '3/5');

    const content = '---\nname: tester\ndescription: Writes tests.\ntools: Read, Grep\nhooks: evil\n---\nYou test things.\n';
    const sug = await t.cli('suggest-agent', { content });
    assert.equal(sug.json.status, 'ok');
    assert.equal((await t.cli('suggest-agent', { content: 'no front matter' })).status, 400);
    assert.equal((await t.cli('suggest-skill', { source: 'owner/skill', reason: 'useful' })).status, 200);
    assert.equal((await t.cli('request-power', { agent: 'builder', power: 'WebFetch', reason: 'docs' })).status, 200);
    assert.equal((await t.cli('request-power', { agent: 'Bad', power: 'x' })).status, 400);
    assert.equal((await t.cli('nope')).status, 404);

    const agentFile = path.join(t.projectDir, '.claude', 'agents', NAME, 'tester.md');
    assert.equal(fs.existsSync(agentFile), false); // nothing is applied before the human decides
    const dec = await t.api('POST', `/api/suggestions/${sug.json.id}/decision`, { decision: 'approved' });
    assert.equal(dec.json.applied.ok, true);
    const written = fs.readFileSync(agentFile, 'utf8');
    assert.match(written, /^name: tester$/m);
    assert.ok(!written.includes('hooks')); // only whitelisted fields survive
    assert.equal((await t.api('POST', `/api/suggestions/${sug.json.id}/decision`, { decision: 'approved' })).status, 409);
  } finally {
    await t.close();
  }
});

test('flow PUT rejects an invalid flow with the error list and writes nothing; a valid one round-trips', async () => {
  const t = await boot();
  try {
    const flowFile = path.join(t.runtimeDir, 'flow.json');
    const bad = await t.api('PUT', '/api/flow', { v: 1, phases: [{ id: 'Bad Id', agents: [] }] });
    assert.equal(bad.status, 422);
    assert.equal(bad.json.ok, false);
    assert.ok(bad.json.errors.length >= 1 && bad.json.errors[0].path.startsWith('$.phases[0]'));
    assert.equal(fs.existsSync(flowFile), false);
    const unknown = await t.api('PUT', '/api/flow', { v: 1, phases: [{ id: 'build', agents: ['no-such-agent'] }] });
    assert.equal(unknown.status, 422);

    const flow = JSON.parse(fs.readFileSync(path.join(ROOT, 'template', 'flow.json'), 'utf8'));
    const ok = await t.api('PUT', '/api/flow', flow);
    assert.equal(ok.status, 200);
    assert.deepEqual((await t.api('GET', '/api/flow')).json.flow, flow);
    assert.ok(t.events().some((e) => e.kind === 'flow_changed'));
  } finally {
    await t.close();
  }
});

test('agent PUT round-trips and preserves the rest of the file; bad ids and path traversal are refused', async () => {
  const t = await boot();
  try {
    const file = path.join(t.projectDir, '.claude', 'agents', NAME, 'critic.md');
    const before = fs.readFileSync(file, 'utf8');
    const list = await t.api('GET', '/api/agents');
    assert.equal(list.json.agents.length, 8);
    const critic = list.json.agents.find((a) => a.id === 'critic');
    assert.deepEqual(critic.tools, ['Read', 'Grep', 'Glob']);

    const put = await t.api('PUT', '/api/agents/critic', { tools: ['Read', 'Grep'], disallowedTools: ['Bash'], model: 'haiku', skills: ['tdd'], directive: 'Be brief.', prompt: 'New body.' });
    assert.equal(put.status, 200);
    const after = fs.readFileSync(file, 'utf8');
    assert.match(after, /^name: critic$/m);
    assert.ok(after.split('\n').find((l) => l.startsWith('description:')) === before.split('\n').find((l) => l.startsWith('description:')));
    assert.match(after, /^model: haiku$/m);
    assert.ok(after.endsWith('---\nNew body.\n'));
    const back = (await t.api('GET', '/api/agents')).json.agents.find((a) => a.id === 'critic');
    assert.deepEqual([back.tools, back.disallowedTools, back.model, back.skills, back.directive, back.prompt], [['Read', 'Grep'], ['Bash'], 'haiku', ['tdd'], 'Be brief.', 'New body.\n']);
    assert.ok(t.events().some((e) => e.kind === 'power_changed'));

    // The directive is injected into the next SubagentStart.
    await t.attach();
    const start = await t.startAgent('c1', 'critic');
    assert.match(start.json.hookSpecificOutput.additionalContext, /Directive from the human for you: Be brief\./);

    assert.equal((await t.api('PUT', '/api/agents/critic', { tools: [] })).status, 400); // empty tools would mean "everything"
    assert.equal((await t.api('PUT', '/api/agents/critic', { tools: ['Read\nBash'] })).status, 400);
    assert.equal((await t.api('PUT', '/api/agents/critic', { model: 'a b' })).status, 400);
    assert.equal((await t.api('PUT', '/api/agents/nobody', { model: 'haiku' })).status, 404);
    for (const bad of ['Critic', '..', '..%2F..%2Fsecret', '%2e%2e%2fsecret', 'a%00b', 'x.md', '-x']) {
      const r = await t.api('PUT', `/api/agents/${bad}`, { model: 'haiku' });
      assert.ok([400, 404].includes(r.status), `${bad} -> ${r.status}`);
    }
    assert.equal((await t.api('GET', '/api/agents/..%2F..%2Fsecret/context')).status, 400);
    assert.equal(fs.existsSync(path.join(t.projectDir, 'secret')), false);
  } finally {
    await t.close();
  }
});

test('POST /api/agents creates an agent file and refuses to overwrite', async () => {
  const t = await boot({ projectDir: makeProject({ agents: false }) });
  try {
    const spec = { id: 'janitor', description: 'Cleans up.', tools: ['Read', 'Glob'], model: 'haiku', prompt: 'You clean.' };
    const r = await t.api('POST', '/api/agents', spec);
    assert.equal(r.status, 201);
    const file = path.join(t.projectDir, '.claude', 'agents', NAME, 'janitor.md');
    assert.equal(fs.readFileSync(file, 'utf8'), '---\nname: janitor\ndescription: Cleans up.\ntools: Read, Glob\nmodel: haiku\n---\nYou clean.\n');
    const again = await t.api('POST', '/api/agents', { ...spec, description: 'Other.' });
    assert.equal(again.status, 409);
    assert.match(fs.readFileSync(file, 'utf8'), /Cleans up\./);
    assert.equal((await t.api('POST', '/api/agents', { ...spec, id: '../evil' })).status, 400);
    assert.equal((await t.api('POST', '/api/agents', { ...spec, id: 'ok-id', tools: [] })).status, 400);
    assert.equal((await t.api('POST', '/api/agents', { ...spec, id: 'ok-id', description: 'two\nlines' })).status, 400);
    assert.ok(t.events().some((e) => e.kind === 'agent_created'));
  } finally {
    await t.close();
  }
});

test('GET /api/skills lists the project skill folders only', async () => {
  const t = await boot();
  try {
    assert.deepEqual((await t.api('GET', '/api/skills')).json.skills, []);
    const dir = path.join(t.projectDir, '.claude', 'skills');
    fs.mkdirSync(path.join(dir, 'tdd'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'tdd', 'SKILL.md'), '---\nname: tdd\ndescription: Test first.\n---\nBody\n');
    fs.mkdirSync(path.join(dir, 'bare'));
    fs.writeFileSync(path.join(dir, 'loose-file.md'), 'x');
    assert.deepEqual((await t.api('GET', '/api/skills')).json.skills, [
      { id: 'bare', description: '' },
      { id: 'tdd', description: 'Test first.' },
    ]);
  } finally {
    await t.close();
  }
});

test('sessions: a seen session can be attached and detached on the panel', async () => {
  const t = await boot();
  try {
    await t.hook('SessionStart', t.payload({ hook_event_name: 'SessionStart', source: 'startup' }));
    const list = (await t.api('GET', '/api/sessions')).json.sessions;
    assert.deepEqual(list.map((s) => [s.id, s.attached]), [['sess-1', false]]);
    assert.equal((await t.api('POST', '/api/sessions/unknown-one/attach', {})).status, 404);
    assert.equal((await t.api('POST', '/api/sessions/sess-1/attach', {})).status, 200);
    await t.startAgent('a1', 'builder');
    assert.equal(t.state().sessions['sess-1'].attached, true);
    assert.equal(t.state().sessions['sess-1'].active.length, 1);
    await t.api('POST', '/api/sessions/sess-1/attach', { attached: false });
    assert.equal(t.state().sessions['sess-1'].attached, false);
  } finally {
    await t.close();
  }
});

test('static files: placeholder, token injection, headers, content types, no traversal', async () => {
  const panel = tmpDir('af-panel-');
  const outside = path.join(path.dirname(panel), `af-outside-${path.basename(panel)}.txt`);
  fs.writeFileSync(outside, 'TOP SECRET');
  const t = await boot({ panelDir: panel });
  try {
    const host = `127.0.0.1:${t.port}`;
    const get = (p, h = {}) => raw(t.port, { path: p, headers: { host, ...h } });
    const ph = await get('/');
    assert.equal(ph.status, 200);
    assert.match(ph.text, /not built yet/);
    assert.equal(ph.headers['x-content-type-options'], 'nosniff');
    assert.match(ph.headers['content-security-policy'], /script-src 'self'/);
    assert.match(ph.headers['content-security-policy'], /connect-src 'self'/);

    fs.mkdirSync(path.join(panel, 'js'));
    fs.writeFileSync(path.join(panel, 'index.html'), '<meta name="panel-token" content="__PANEL_TOKEN__"><script src="/js/app.js"></script>');
    fs.writeFileSync(path.join(panel, 'js', 'app.js'), 'console.log(1)');
    fs.writeFileSync(path.join(panel, 'style.css'), 'a{}');
    const idx = await get('/');
    assert.ok(idx.text.includes(`content="${t.server.token}"`));
    assert.ok(!idx.text.includes('__PANEL_TOKEN__'));
    assert.equal((await get('/index.html')).text, idx.text);
    assert.equal((await get('/js/app.js')).headers['content-type'], 'text/javascript; charset=utf-8');
    assert.equal((await get('/style.css')).headers['content-type'], 'text/css; charset=utf-8');
    assert.equal((await get('/missing.js')).status, 404);

    const evil = `af-outside-${path.basename(panel)}.txt`;
    for (const p of [`/../${evil}`, `/..%2f${evil}`, `/%2e%2e/${evil}`, `/js/../../${evil}`, `/..%5c${evil}`, '/%00', '/%E0%A4%A']) {
      const r = await get(p);
      assert.ok(!r.text.includes('TOP SECRET'), p);
      assert.notEqual(r.status, 200, p);
    }
    // The page that carries the token is not served to a foreign Host or Origin (DNS rebinding).
    assert.equal((await get('/', { host: 'evil.example' })).status, 403);
    assert.equal((await get('/', { origin: 'http://evil.example' })).status, 403);
    assert.equal((await raw(t.port, { method: 'POST', path: '/', headers: { host } })).status, 405);
  } finally {
    await t.close();
    fs.rmSync(panel, { recursive: true, force: true });
    fs.rmSync(outside, { force: true });
  }
});

/** Open an SSE stream; returns { frames(), close() }. */
function openStream(t, query = `?token=${t.server.token}`, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: t.port, path: `/api/stream${query}`, headers: { host: `127.0.0.1:${t.port}`, ...headers } }, (res) => {
      let buf = '';
      const frames = [];
      res.setEncoding('utf8');
      res.on('data', (c) => {
        buf += c;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          frames.push(buf.slice(0, i));
          buf = buf.slice(i + 2);
        }
      });
      resolve({ status: res.statusCode, headers: res.headers, frames: () => frames, close: () => req.destroy() });
    });
    req.on('error', reject);
    req.end();
  });
}

test('SSE: snapshot first, then events, agent updates and heartbeats; the token is required', async () => {
  const t = await boot({ heartbeatMs: 40 });
  try {
    const denied = await openStream(t, '');
    assert.equal(denied.status, 401);
    denied.close();
    const bearer = await openStream(t, '', { authorization: `Bearer ${t.server.token}` });
    assert.equal(bearer.status, 200);
    bearer.close();

    const s = await openStream(t);
    assert.equal(s.status, 200);
    assert.match(s.headers['content-type'], /text\/event-stream/);
    await until(() => s.frames().length >= 1);
    assert.match(s.frames().find((f) => f.includes('event: snapshot')), /data: \{"v":1/);
    assert.ok(s.frames().findIndex((f) => f.includes('event: snapshot')) <= 1);

    await t.attach();
    await t.startAgent('a1', 'builder');
    await t.cli('phase', { id: 'build', reason: 'go' });
    await until(() => ['event: event', 'event: agent', 'event: phase'].every((k) => s.frames().some((f) => f.includes(k))));
    await until(() => s.frames().some((f) => f.startsWith(': heartbeat')));
    const q = t.cli('ask', { question: 'ok?', wait_ms: 200 });
    await until(() => s.frames().some((f) => f.includes('event: question')));
    await q;
    s.close();
  } finally {
    await t.close();
  }
});
