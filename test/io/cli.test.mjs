import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { STATE_DIR } from '../../src/name.mjs';
import { boot, makeProject, ROOT, runNode, spawnNode, until } from './_harness.mjs';

const CLI = path.join(ROOT, 'src', 'cli.mjs');
const STATUSLINE = path.join(ROOT, 'src', 'statusline.mjs');
const cli = (dir, args, env = {}) => runNode([CLI, ...args], { env: { CLAUDE_PROJECT_DIR: dir, CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: undefined, ...env } });

test('--help lists the commands and the exit codes', async () => {
  const dir = makeProject({ agents: false });
  try {
    const r = await cli(dir, ['--help']);
    assert.equal(r.code, 0);
    for (const word of ['status', 'start', 'stop', 'phase', 'gate', 'ask', 'suggest-agent', 'suggest-skill', 'request-power', '10', '20', '30']) assert.ok(r.stdout.includes(word), word);
    const none = await cli(dir, []);
    assert.equal(none.code, 1);
    const bad = await cli(dir, ['frobnicate']);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /unknown command/);
    assert.equal((await cli(dir, ['gate'])).code, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('status with the server off and on; warns about the agent-teams variable', async () => {
  const t = await boot();
  try {
    const on = await cli(t.projectDir, ['status']);
    assert.equal(on.code, 0);
    assert.ok(on.stdout.includes(`on, http://127.0.0.1:${t.port}/`));
    assert.ok(!on.stdout.includes('warning'));
    const warned = await cli(t.projectDir, ['status'], { CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1' });
    assert.match(warned.stdout, /warning: CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1/);
    await t.server.stop();
    const off = await cli(t.projectDir, ['status']);
    assert.equal(off.code, 0);
    assert.match(off.stdout, /panel: off/);
  } finally {
    await t.close();
  }
});

test('every waiting command exits 30 at once when the server is off', async () => {
  const dir = makeProject({ agents: false });
  try {
    for (const args of [['ask', 'Which database?'], ['gate', 'spec', '--title', 'T', '--file', 'f.md'], ['phase', 'build', '--reason', 'x'], ['request-power', 'critic', 'Bash', '--reason', 'r']]) {
      const r = await cli(dir, args);
      assert.equal(r.code, 30, args.join(' '));
      assert.ok(r.ms < 3000);
      assert.match(r.stderr, /panel is off/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ask and gate through the CLI: exit 0 answered/approved, 10 changes requested, 20 timed out', async () => {
  const t = await boot();
  try {
    const env = { CLAUDE_PROJECT_DIR: t.projectDir };
    const item = (kind) => until(async () => (await t.api('GET', '/api/state')).json.items.find((i) => i.kind === kind && i.status === 'open'));

    const ask = spawnNode([CLI, 'ask', 'Which', 'database?', '--wait-ms', '8000'], { env });
    const q = await item('question');
    assert.equal(q.text, 'Which database?');
    await t.api('POST', `/api/questions/${q.id}/answer`, { text: 'SQLite' });
    const a = await ask.done;
    assert.deepEqual([a.code, a.stdout.trim()], [0, 'SQLite']);

    const approve = spawnNode([CLI, 'gate', 'spec', '--title', 'Spec', '--file', 'docs/spec-x.md', '--wait-ms', '8000'], { env });
    const g1 = await item('gate');
    assert.equal(g1.file, 'docs/spec-x.md');
    await t.api('POST', `/api/gates/${g1.id}/decision`, { decision: 'approved' });
    assert.equal((await approve.done).code, 0);

    const changes = spawnNode([CLI, 'gate', 'design', '--title', 'Design', '--wait-ms', '8000'], { env });
    const g2 = await item('gate');
    await t.api('POST', `/api/gates/${g2.id}/decision`, { decision: 'changes_requested', comment: 'bolder colours' });
    const c = await changes.done;
    assert.equal(c.code, 10);
    assert.match(c.stdout, /bolder colours/);

    const late = await cli(t.projectDir, ['ask', 'Anyone?', '--wait-ms', '50']);
    assert.equal(late.code, 20);
    assert.match(late.stdout, /run the same command again/);
  } finally {
    await t.close();
  }
});

test('phase, suggest-agent, suggest-skill and request-power through the CLI', async () => {
  const t = await boot();
  try {
    await t.attach();
    assert.equal((await cli(t.projectDir, ['phase', 'build', '--reason', 'tickets ready', '--step', '2/5'])).code, 0);
    assert.equal(t.state().sessions['sess-1'].phase, 'build');
    const file = path.join(t.projectDir, 'new-agent.md');
    fs.writeFileSync(file, '---\nname: tester\ndescription: Tests.\ntools: Read\n---\nBody\n');
    assert.equal((await cli(t.projectDir, ['suggest-agent', '--file', file])).code, 0);
    assert.equal((await cli(t.projectDir, ['suggest-agent', '--file', path.join(t.projectDir, 'missing.md')])).code, 1);
    assert.equal((await cli(t.projectDir, ['suggest-skill', 'owner/skill', '--reason', 'helps'])).code, 0);
    assert.equal((await cli(t.projectDir, ['request-power', 'builder', 'WebFetch', '--reason', 'docs'])).code, 0);
    assert.equal((await t.api('GET', '/api/state')).json.items.filter((i) => i.kind === 'suggestion').length, 3);
  } finally {
    await t.close();
  }
});

test('start launches a detached server, status sees it, stop shuts it down and removes server.json', async () => {
  const dir = makeProject({ agents: false });
  try {
    const started = await cli(dir, ['start', '--port', '0']);
    assert.equal(started.code, 0, started.stderr);
    const info = JSON.parse(fs.readFileSync(path.join(dir, STATE_DIR, 'server.json'), 'utf8'));
    assert.ok(started.stdout.includes(`http://127.0.0.1:${info.port}/`));
    assert.match((await cli(dir, ['status'])).stdout, /panel: on/);
    assert.match((await cli(dir, ['start'])).stdout, /already running/);
    const stopped = await cli(dir, ['stop']);
    assert.equal(stopped.code, 0);
    await until(() => !fs.existsSync(path.join(dir, STATE_DIR, 'server.json')), 5000);
    assert.match((await cli(dir, ['status'])).stdout, /panel: off/);
  } finally {
    await cli(dir, ['stop']);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('statusline: attached, unattached and garbage input', async () => {
  const dir = makeProject({ agents: false });
  try {
    fs.mkdirSync(path.join(dir, STATE_DIR), { recursive: true });
    fs.writeFileSync(
      path.join(dir, STATE_DIR, 'state.json'),
      JSON.stringify({
        v: 1,
        sessions: {
          on: { attached: true, phase: 'construction', step: '3/5', active: [{ agent_id: 'a', agent_type: 'builder', status: 'tool' }, { agent_id: 'b', agent_type: 'reviewer', status: 'running' }, { agent_id: 'c', agent_type: 'builder', status: 'running' }], pending_gates: 1, pending_questions: 0, pending_messages: 2 },
          bare: { attached: true, phase: null, step: null, active: [], pending_gates: 0, pending_questions: 0, pending_messages: 0 },
          off: { attached: false, phase: 'construction', step: null, active: [], pending_gates: 0, pending_questions: 0, pending_messages: 0 },
        },
      }),
    );
    const run = (input) => runNode([STATUSLINE], { input: typeof input === 'string' ? input : JSON.stringify(input) });
    const base = { workspace: { project_dir: dir }, model: { display_name: 'Opus' }, context_window: { used_percentage: 41.6 } };

    const on = await run({ ...base, session_id: 'on' });
    assert.equal(on.stdout, 'construction · 3/5 · builder, reviewer · 1 approval · 2 messages waiting · ctx 42%\n');
    assert.equal((await run({ ...base, session_id: 'bare' })).stdout, 'ctx 42%\n');
    assert.equal((await run({ ...base, session_id: 'off' })).stdout, 'Opus · ctx 42%\n');
    assert.equal((await run({ ...base, session_id: 'unknown' })).stdout, 'Opus · ctx 42%\n');
    assert.equal((await run({ ...base })).stdout, 'Opus · ctx 42%\n');
    assert.equal((await run({ model: { display_name: 'Opus' } })).stdout, 'Opus\n');
    for (const junk of ['', 'not json', '[1,2]', 'null', '{"session_id":5,"workspace":7,"model":[]}']) {
      const r = await run(junk);
      assert.equal(r.code, 0, junk);
      assert.equal(r.stderr, '');
      assert.equal(r.stdout, '\n');
    }
    // A corrupt state.json falls back to the model line.
    fs.writeFileSync(path.join(dir, STATE_DIR, 'state.json'), '{broken');
    assert.equal((await run({ ...base, session_id: 'on' })).stdout, 'Opus · ctx 42%\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
