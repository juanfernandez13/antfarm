import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { STATE_DIR } from '../../src/name.mjs';
import { boot, makeProject, ROOT, runNode, SID, tmpDir } from './_harness.mjs';

const HOOK = path.join(ROOT, 'src', 'hook.mjs');
const editSettings = (dir, extra = {}) =>
  JSON.stringify({ session_id: SID, cwd: dir, hook_event_name: 'PreToolUse', agent_id: 'a1', agent_type: 'frontend', tool_name: 'Edit', tool_input: { file_path: '.claude/settings.json' }, tool_use_id: 'tu_1', ...extra });

test('hook.mjs with the server off: exit 0, empty stdout and stderr, fast, no files created', async () => {
  const dir = tmpDir();
  try {
    const r = await runNode([HOOK, 'PreToolUse'], { env: { CLAUDE_PROJECT_DIR: dir }, input: editSettings(dir) });
    assert.equal(r.code, 0);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, '');
    assert.ok(r.ms < 2000, `took ${r.ms} ms`);
    assert.deepEqual(fs.readdirSync(dir), []);

    // A server.json whose process is gone counts as off.
    fs.mkdirSync(path.join(dir, STATE_DIR));
    fs.writeFileSync(path.join(dir, STATE_DIR, 'server.json'), JSON.stringify({ port: 1, pid: 2 ** 22 + 12345, started: 'x' }));
    const stale = await runNode([HOOK, 'PreToolUse'], { env: { CLAUDE_PROJECT_DIR: dir }, input: editSettings(dir) });
    assert.equal(stale.code, 0);
    assert.equal(stale.stdout, '');
    assert.equal(stale.stderr, '');
    assert.equal(fs.existsSync(path.join(dir, STATE_DIR, 'hook-errors.log')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hook.mjs with the server on prints a deny for a protected file, and nothing for a harmless call', async () => {
  const t = await boot();
  try {
    await t.attach();
    await t.startAgent('a1', 'frontend');
    const env = { CLAUDE_PROJECT_DIR: t.projectDir };
    const denied = await runNode([HOOK, 'PreToolUse'], { env, input: editSettings(t.projectDir) });
    assert.equal(denied.code, 0);
    assert.equal(denied.stderr, '');
    assert.equal(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision, 'deny');

    const fine = await runNode([HOOK, 'PreToolUse'], { env, input: editSettings(t.projectDir, { tool_input: { file_path: 'src/a.js' } }) });
    assert.equal(fine.code, 0);
    assert.equal(fine.stdout, '');
    assert.ok(t.events().some((e) => e.kind === 'tool' && e.summary === 'Edit src/a.js'));

    // Without CLAUDE_PROJECT_DIR the payload's cwd finds the project.
    const viaCwd = await runNode([HOOK, 'PreToolUse'], { env: { CLAUDE_PROJECT_DIR: undefined }, cwd: tmpDir(), input: editSettings(t.projectDir) });
    assert.equal(JSON.parse(viaCwd.stdout).hookSpecificOutput.permissionDecision, 'deny');

    // Garbage on stdin and an unknown event are harmless.
    const garbage = await runNode([HOOK, 'PreToolUse'], { env, input: '\u0000not json' });
    assert.deepEqual([garbage.code, garbage.stdout, garbage.stderr], [0, '', '']);
    const odd = await runNode([HOOK, '../../x'], { env, input: '{}' });
    assert.deepEqual([odd.code, odd.stdout, odd.stderr], [0, '', '']);
  } finally {
    await t.close();
  }
});

test('hook.mjs logs a failure to hook-errors.log and stays silent', async () => {
  const t = await boot();
  try {
    await t.attach();
    fs.writeFileSync(path.join(t.runtimeDir, 'secret'), 'wrong-secret');
    const r = await runNode([HOOK, 'PreToolUse'], { env: { CLAUDE_PROJECT_DIR: t.projectDir }, input: editSettings(t.projectDir) });
    assert.deepEqual([r.code, r.stdout, r.stderr], [0, '', '']);
    const log = fs.readFileSync(path.join(t.runtimeDir, 'hook-errors.log'), 'utf8');
    assert.match(log, /PreToolUse server answered 401/);
    assert.ok(!log.includes('wrong-secret') && !log.includes(t.server.secret));

    // Size rotation.
    fs.writeFileSync(path.join(t.runtimeDir, 'hook-errors.log'), 'x'.repeat(200 * 1024));
    await runNode([HOOK, 'PreToolUse'], { env: { CLAUDE_PROJECT_DIR: t.projectDir }, input: editSettings(t.projectDir) });
    assert.ok(fs.existsSync(path.join(t.runtimeDir, 'hook-errors.log.1')));
    assert.ok(fs.statSync(path.join(t.runtimeDir, 'hook-errors.log')).size < 1000);
  } finally {
    await t.close();
  }
});

test('hook.mjs with a live pid but nothing listening exits 0 silently', async () => {
  const dir = makeProject({ agents: false });
  try {
    fs.mkdirSync(path.join(dir, STATE_DIR), { recursive: true });
    fs.writeFileSync(path.join(dir, STATE_DIR, 'server.json'), JSON.stringify({ port: 9, pid: process.pid, started: 'x' }));
    fs.writeFileSync(path.join(dir, STATE_DIR, 'secret'), 's');
    const r = await runNode([HOOK, 'Stop'], { env: { CLAUDE_PROJECT_DIR: dir }, input: '{}' });
    assert.deepEqual([r.code, r.stdout, r.stderr], [0, '', '']);
    assert.match(fs.readFileSync(path.join(dir, STATE_DIR, 'hook-errors.log'), 'utf8'), /Stop/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
