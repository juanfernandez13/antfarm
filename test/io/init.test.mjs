import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { NAME, STATE_DIR } from '../../src/name.mjs';
import { HOOK_EVENTS, THIRD_PARTY_SKILLS, install, upgrade, uninstall, main, parseCli } from '../../src/init.mjs';
import { ROOT, runNode, spawnNode, tmpDir, until } from './_harness.mjs';

const INIT = path.join(ROOT, 'src', 'init.mjs');
const RT = `.claude/${NAME}`;
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const read = (dir, rel) => fs.readFileSync(path.join(dir, ...rel.split('/')), 'utf8');
const exists = (dir, rel) => fs.existsSync(path.join(dir, ...rel.split('/')));
const write = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, ...rel.split('/'))), { recursive: true });
  fs.writeFileSync(path.join(dir, ...rel.split('/')), text);
};
const cleanup = (...dirs) => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }));

/** Every file under dir -> content hash (posix relative paths). */
function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        out[`${path.relative(dir, full).split(path.sep).join('/')}/`] = '';
        walk(full);
      } else out[path.relative(dir, full).split(path.sep).join('/')] = sha(fs.readFileSync(full));
    }
  };
  walk(dir);
  return out;
}

function opts(projectDir, extra = {}) {
  const lines = [];
  return { projectDir, sourceDir: ROOT, env: {}, log: (s) => lines.push(s), lines, ...extra };
}

const templateAgents = () => fs.readdirSync(path.join(ROOT, 'template', 'agents')).filter((f) => f.endsWith('.md'));

test('fresh install: files, settings with twelve events, manifest, gitignore', async () => {
  const dir = tmpDir('af-init-');
  try {
    const o = opts(dir);
    await install(o);
    for (const f of templateAgents()) assert.equal(read(dir, `.claude/agents/${NAME}/${f}`), read(ROOT, `template/agents/${f}`), f);
    assert.equal(read(dir, `.claude/skills/${NAME}/SKILL.md`), read(ROOT, `template/skills/${NAME}/SKILL.md`));
    for (const f of ['name.mjs', 'frontmatter.mjs', 'hook.mjs', 'cli.mjs', 'statusline.mjs', 'init.mjs', 'server/main.mjs', 'server/guard.mjs', 'panel/index.html']) {
      assert.equal(read(dir, `${RT}/${f}`), read(ROOT, `src/${f}`), f);
    }
    for (const bad of ['test', 'docs', 'prototypes', 'spike', 'scripts', 'template']) assert.equal(exists(dir, `${RT}/${bad}`), false, bad);
    assert.equal(read(dir, `${STATE_DIR}/flow.json`), read(ROOT, 'template/flow.json'));
    for (const f of fs.readdirSync(path.join(ROOT, 'template', 'modes'))) assert.equal(read(dir, `${STATE_DIR}/modes/${f}`), read(ROOT, `template/modes/${f}`));

    const settings = JSON.parse(read(dir, '.claude/settings.json'));
    assert.deepEqual(Object.keys(settings.hooks), HOOK_EVENTS.map(([e]) => e));
    assert.equal(Object.keys(settings.hooks).length, 12);
    for (const [event, timeout] of HOOK_EVENTS) {
      assert.deepEqual(settings.hooks[event], [{ hooks: [{ type: 'command', command: 'node', args: [`\${CLAUDE_PROJECT_DIR}/${RT}/hook.mjs`, event], timeout }] }]);
    }
    assert.equal(settings.hooks.PreToolUse[0].hooks[0].timeout, 600);
    assert.equal(settings.hooks.Stop[0].hooks[0].timeout, 10);
    assert.equal(settings.hooks.SubagentStop[0].hooks[0].timeout, 10);
    assert.equal(settings.hooks.SessionStart[0].hooks[0].timeout, 5);
    assert.equal(settings.statusLine.refreshInterval, 2);
    assert.match(settings.statusLine.command, /statusline\.mjs/);

    const manifest = JSON.parse(read(dir, `${RT}/install.json`));
    assert.equal(manifest.name, NAME);
    assert.equal(manifest.version, JSON.parse(read(ROOT, 'package.json')).version);
    assert.ok(manifest.files.length > 30);
    for (const f of manifest.files) assert.equal(sha(fs.readFileSync(path.join(dir, ...f.path.split('/')))), f.sha256, f.path);
    assert.equal(manifest.hooks.length, 12);
    assert.equal(manifest.statusLine.added, true);

    const gi = read(dir, '.gitignore');
    for (const line of [`${STATE_DIR}/*`, `!${STATE_DIR}/flow.json`, `!${STATE_DIR}/modes/`]) assert.ok(gi.split('\n').includes(line), line);

    const text = o.lines.join('\n');
    assert.match(text, /restarted/);
    assert.match(text, /trusts this folder/);
    assert.match(text, /\/antfarm ideate <task>/);
    assert.match(text, /\/antfarm build <task>/);
    assert.match(text, /cli\.mjs start/);
  } finally {
    cleanup(dir);
  }
});

test('a second install changes no file and adds no duplicate hook', async () => {
  const dir = tmpDir('af-init-');
  try {
    await install(opts(dir));
    const before = snapshot(dir);
    const o = opts(dir);
    await install(o);
    assert.deepEqual(snapshot(dir), before);
    assert.match(o.lines.join('\n'), /nothing to change/);
    assert.ok(!/restarted/.test(o.lines.join('\n')), 'agents folder existed the second time');
    const settings = JSON.parse(read(dir, '.claude/settings.json'));
    for (const [event] of HOOK_EVENTS) assert.equal(settings.hooks[event].length, 1, event);
  } finally {
    cleanup(dir);
  }
});

test('existing hooks, statusline and settings survive install and uninstall; uninstall restores the bytes', async () => {
  const dir = tmpDir('af-init-');
  try {
    const original =
      JSON.stringify(
        {
          permissions: { allow: ['Bash(ls:*)'] },
          unknownKey: { nested: [1, 2, 3] },
          hooks: {
            PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine' }] }],
            Stop: [{ hooks: [{ type: 'command', command: 'echo stop' }] }],
            CustomEvent: [{ hooks: [{ type: 'command', command: 'echo x' }] }],
          },
          statusLine: { type: 'command', command: 'echo status' },
          env: { A: '1' },
        },
        null,
        2,
      ) + '\n';
    write(dir, '.claude/settings.json', original);
    write(dir, '.gitignore', 'node_modules/\n');
    const o = opts(dir);
    await install(o);

    const s = JSON.parse(read(dir, '.claude/settings.json'));
    assert.deepEqual(Object.keys(s).slice(0, 5), ['permissions', 'unknownKey', 'hooks', 'statusLine', 'env']);
    assert.deepEqual(s.statusLine, { type: 'command', command: 'echo status' });
    assert.deepEqual(s.hooks.PreToolUse[0], { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine' }] });
    assert.equal(s.hooks.PreToolUse.length, 2);
    assert.equal(s.hooks.Stop.length, 2);
    assert.deepEqual(s.hooks.CustomEvent, [{ hooks: [{ type: 'command', command: 'echo x' }] }]);
    assert.deepEqual(s.permissions, { allow: ['Bash(ls:*)'] });
    assert.match(o.lines.join('\n'), /statusLine already exists/);
    assert.ok(read(dir, '.gitignore').startsWith('node_modules/\n'));

    await install(opts(dir));
    assert.equal(JSON.parse(read(dir, '.claude/settings.json')).hooks.Stop.length, 2);

    await uninstall(opts(dir));
    assert.equal(read(dir, '.claude/settings.json'), original);
  } finally {
    cleanup(dir);
  }
});

test('non-canonical formatting of settings.json is restored byte for byte', async () => {
  const dir = tmpDir('af-init-');
  try {
    const original = '{\r\n\t"a": [1,2],\r\n\t"env": {"X":"1"}\r\n}';
    write(dir, '.claude/settings.json', original);
    await install(opts(dir));
    assert.notEqual(read(dir, '.claude/settings.json'), original);
    await uninstall(opts(dir));
    assert.equal(read(dir, '.claude/settings.json'), original);
  } finally {
    cleanup(dir);
  }
});

test('invalid settings.json aborts with nothing written', async () => {
  const dir = tmpDir('af-init-');
  try {
    write(dir, '.claude/settings.json', '{ "hooks": ');
    const before = snapshot(dir);
    await assert.rejects(install(opts(dir)), /not valid JSON/);
    assert.deepEqual(snapshot(dir), before);
    write(dir, '.claude/settings.json', '[]');
    await assert.rejects(install(opts(dir)), /JSON object/);
    write(dir, '.claude/settings.json', '{"hooks": []}');
    await assert.rejects(install(opts(dir)), /not an object/);
    // And through the command line: exit code 1, a clear message, nothing written.
    write(dir, '.claude/settings.json', 'nope');
    const r = await runNode([INIT, '--project', dir, '--skills', 'skip']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /not valid JSON/);
    assert.equal(exists(dir, `${RT}`), false);
    assert.equal(exists(dir, '.gitignore'), false);
  } finally {
    cleanup(dir);
  }
});

test('uninstall removes what init wrote, keeps an edited agent, the state folder and the gitignore rules', async () => {
  const dir = tmpDir('af-init-');
  try {
    write(dir, 'README.md', 'hello\n');
    await install(opts(dir));
    const edited = `.claude/agents/${NAME}/builder.md`;
    write(dir, edited, `${read(dir, edited)}\nmy change\n`);
    write(dir, `${STATE_DIR}/events.jsonl`, '{}\n');
    const o = opts(dir);
    await uninstall(o);
    const left = Object.keys(snapshot(dir)).filter((k) => !k.endsWith('/'));
    assert.deepEqual(left.sort(), ['.gitignore', edited, `${STATE_DIR}/events.jsonl`, `${STATE_DIR}/flow.json`, ...fs.readdirSync(path.join(ROOT, 'template', 'modes')).map((f) => `${STATE_DIR}/modes/${f}`), 'README.md'].sort());
    assert.equal(exists(dir, '.claude/settings.json'), false, 'settings.json was created by init and is now empty');
    assert.equal(exists(dir, RT), false);
    assert.equal(exists(dir, '.claude/skills'), false);
    assert.match(o.lines.join('\n'), /not deleted/);
    assert.match(o.lines.join('\n'), /builder\.md.*changed since install/);
    assert.ok(read(dir, '.gitignore').includes(`${STATE_DIR}/*`));
    await assert.rejects(uninstall(opts(dir)), /not installed/);
  } finally {
    cleanup(dir);
  }
});

test('uninstall leaves a settings entry the human changed', async () => {
  const dir = tmpDir('af-init-');
  try {
    await install(opts(dir));
    const s = JSON.parse(read(dir, '.claude/settings.json'));
    s.statusLine.command = 'echo mine';
    s.permissions = { deny: ['Read(.env)'] };
    write(dir, '.claude/settings.json', JSON.stringify(s, null, 2) + '\n');
    await uninstall(opts(dir));
    assert.deepEqual(JSON.parse(read(dir, '.claude/settings.json')), { statusLine: { type: 'command', command: 'echo mine', refreshInterval: 2 }, permissions: { deny: ['Read(.env)'] } });
  } finally {
    cleanup(dir);
  }
});

/** A copy of the source tree that a test can change (new template agent, changed prompts). */
function sourceCopy() {
  const src = tmpDir('af-src-');
  for (const d of ['src', 'template']) fs.cpSync(path.join(ROOT, d), path.join(src, d), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(src, 'package.json'));
  return src;
}

test('upgrade: overwrites an untouched agent, keeps an edited one and a human-created one, adds a new template agent, refreshes the runtime', async () => {
  const dir = tmpDir('af-init-');
  const src = sourceCopy();
  try {
    await install(opts(dir, { sourceDir: src }));
    const agents = `.claude/agents/${NAME}`;
    write(dir, `${agents}/mine.md`, '---\nname: mine\n---\nhuman made\n');
    write(dir, `${agents}/critic.md`, `${read(dir, `${agents}/critic.md`)}\nhuman edit\n`);
    write(dir, `${STATE_DIR}/flow.json`, '{"edited":true}\n');
    write(dir, `${STATE_DIR}/modes/ideation.md`, 'my mode prompt\n');

    // New template content.
    write(src, 'template/agents/builder.md', `${read(src, 'template/agents/builder.md')}\nnew builder text\n`);
    write(src, 'template/agents/critic.md', `${read(src, 'template/agents/critic.md')}\nnew critic text\n`);
    write(src, 'template/agents/newcomer.md', '---\nname: newcomer\n---\nnew\n');
    write(src, 'template/flow.json', '{"changed":true}\n');
    write(src, 'src/hook.mjs', `${read(src, 'src/hook.mjs')}\n// newer\n`);
    write(src, 'package.json', JSON.stringify({ ...JSON.parse(read(src, 'package.json')), version: '9.9.9' }));

    const o = opts(dir, { sourceDir: src });
    await upgrade(o);
    assert.match(read(dir, `${agents}/builder.md`), /new builder text/);
    assert.ok(!read(dir, `${agents}/critic.md`).includes('new critic text'));
    assert.ok(read(dir, `${agents}/critic.md`).includes('human edit'));
    assert.equal(read(dir, `${agents}/newcomer.md`), '---\nname: newcomer\n---\nnew\n');
    assert.equal(read(dir, `${agents}/mine.md`), '---\nname: mine\n---\nhuman made\n');
    assert.match(read(dir, `${RT}/hook.mjs`), /\/\/ newer/);
    assert.equal(read(dir, `${STATE_DIR}/flow.json`), '{"edited":true}\n');
    assert.equal(read(dir, `${STATE_DIR}/modes/ideation.md`), 'my mode prompt\n');
    assert.match(o.lines.join('\n'), /critic\.md.*edited, kept/);
    const manifest = JSON.parse(read(dir, `${RT}/install.json`));
    assert.equal(manifest.version, '9.9.9');
    assert.ok(manifest.files.some((f) => f.path === `${agents}/newcomer.md`));
    assert.ok(!manifest.files.some((f) => f.path === `${agents}/mine.md`));

    // Uninstall afterwards still removes exactly what is listed: the untouched agents go, the human's stay.
    await uninstall(opts(dir));
    assert.equal(exists(dir, `${agents}/builder.md`), false);
    assert.equal(exists(dir, `${agents}/newcomer.md`), false);
    assert.equal(exists(dir, `${agents}/mine.md`), true);
    assert.equal(exists(dir, `${agents}/critic.md`), true);
    await assert.rejects(upgrade(opts(dir, { sourceDir: src })), /not installed/);
  } finally {
    cleanup(dir, src);
  }
});

test('a source without template/ is refused with a hint', async () => {
  const dir = tmpDir('af-init-');
  try {
    await install(opts(dir));
    await assert.rejects(upgrade(opts(dir, { sourceDir: path.join(dir, '.claude', NAME) })), /no template/);
  } finally {
    cleanup(dir);
  }
});

test('--dry-run writes nothing, in every mode', async () => {
  const dir = tmpDir('af-init-');
  try {
    const empty = snapshot(dir);
    const o = opts(dir, { dryRun: true });
    await install(o);
    assert.deepEqual(snapshot(dir), empty);
    assert.match(o.lines.join('\n'), /would create/);
    assert.match(o.lines.join('\n'), /dry run, nothing written/);

    await install(opts(dir));
    const before = snapshot(dir);
    await upgrade(opts(dir, { dryRun: true }));
    await uninstall(opts(dir, { dryRun: true }));
    assert.deepEqual(snapshot(dir), before);
  } finally {
    cleanup(dir);
  }
});

test('--skills list prints the table and runs nothing; skip prints nothing', async () => {
  const dir = tmpDir('af-init-');
  try {
    const ran = [];
    const asked = [];
    const o = opts(dir, { skills: 'list', run: async (c) => ran.push(c), ask: async (q) => asked.push(q) });
    await install(o);
    const text = o.lines.join('\n');
    for (const s of THIRD_PARTY_SKILLS) {
      for (const field of [s.id, s.licence, s.command, s.runs, ...s.usedBy]) assert.ok(text.includes(field), field);
    }
    assert.equal(THIRD_PARTY_SKILLS.length, 4);
    assert.deepEqual([ran, asked], [[], []]);

    const quiet = opts(tmpDir('af-init-'), { skills: 'skip' });
    await install(quiet);
    assert.ok(!quiet.lines.join('\n').includes(THIRD_PARTY_SKILLS[0].id));
    cleanup(quiet.projectDir);
  } finally {
    cleanup(dir);
  }
});

test('--skills ask: "n" (and an empty answer) runs nothing; "y" runs only that skill, in the project, and a failure does not abort', async () => {
  const dir = tmpDir('af-init-');
  const dir2 = tmpDir('af-init-');
  try {
    const ran = [];
    const questions = [];
    const no = opts(dir, { skills: 'ask', ask: async (q) => (questions.push(q), questions.length === 2 ? '' : 'n'), run: async (c) => ran.push(c) });
    await install(no);
    assert.deepEqual(ran, []);
    assert.deepEqual(questions, THIRD_PARTY_SKILLS.map((s) => `Install ${s.id}? [y/N] `));

    const calls = [];
    const yes = opts(dir2, {
      skills: 'ask',
      ask: async (q) => (q.includes(THIRD_PARTY_SKILLS[2].id) || q.includes(THIRD_PARTY_SKILLS[3].id) ? 'y' : 'n'),
      run: async (command, { cwd }) => {
        calls.push({ command, cwd });
        if (command === THIRD_PARTY_SKILLS[2].command) return 3;
        return 0;
      },
    });
    await install(yes);
    assert.deepEqual(
      calls,
      [THIRD_PARTY_SKILLS[2], THIRD_PARTY_SKILLS[3]].map((s) => ({ command: s.command, cwd: path.resolve(dir2) })),
    );
    const text = yes.lines.join('\n');
    assert.match(text, /exited with code 3/);
    assert.match(text, /exited with code 0/);
    assert.ok(exists(dir2, `${RT}/install.json`), 'install completed');

    // A runner that throws is a failure too, not a crash.
    const boom = opts(tmpDir('af-init-'), { skills: 'ask', ask: async () => 'yes', run: async () => { throw new Error('no npx'); } });
    await install(boom);
    assert.match(boom.lines.join('\n'), /exited with code 1/);
    cleanup(boom.projectDir);
  } finally {
    cleanup(dir, dir2);
  }
});

test('checks: Node older than 18 is refused, agent teams variable warns', async () => {
  const dir = tmpDir('af-init-');
  try {
    await assert.rejects(install(opts(dir, { nodeVersion: '16.20.0' })), /Node\.js 18/);
    assert.deepEqual(fs.readdirSync(dir), []);
    const o = opts(dir, { env: { CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1' } });
    await install(o);
    assert.match(o.lines.join('\n'), /warning: CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1/);
    const quiet = opts(dir);
    await install(quiet);
    assert.ok(!quiet.lines.join('\n').includes('warning'));
  } finally {
    cleanup(dir);
  }
});

test('.gitignore: created when missing, appended once, no duplicate lines, CRLF kept', async () => {
  const dir = tmpDir('af-init-');
  const dir2 = tmpDir('af-init-');
  try {
    await install(opts(dir));
    await install(opts(dir));
    const lines = read(dir, '.gitignore').split('\n').filter(Boolean);
    assert.equal(lines.filter((l) => l === `${STATE_DIR}/*`).length, 1);
    write(dir2, '.gitignore', `a\r\n${STATE_DIR}/*`);
    await install(opts(dir2));
    const gi = read(dir2, '.gitignore');
    assert.ok(gi.startsWith(`a\r\n${STATE_DIR}/*\r\n`));
    assert.equal(gi.split(`${STATE_DIR}/*`).length, 2);
    assert.ok(gi.includes(`!${STATE_DIR}/flow.json\r\n`));
  } finally {
    cleanup(dir, dir2);
  }
});

test('command line: parseCli, and --skills skip then --uninstall leaves only the state folder and the gitignore', async () => {
  assert.throws(() => parseCli(['--skills', 'maybe']), /ask, list or skip/);
  assert.throws(() => parseCli(['--upgrade', '--uninstall']), /cannot be combined/);
  assert.throws(() => parseCli(['--wat']), /unknown argument/);
  assert.throws(() => parseCli(['--project']), /needs a value/);
  assert.equal(await main(['--help']), 0);

  const dir = tmpDir('af-init-');
  try {
    write(dir, 'src/app.js', 'x\n');
    const a = await runNode([INIT, '--project', dir, '--skills', 'skip']);
    assert.equal(a.code, 0, a.stderr);
    assert.ok(!/\u001b\[/.test(a.stdout), 'no colour codes');
    assert.ok(!a.stdout.includes(THIRD_PARTY_SKILLS[0].id));
    // Uninstall with the copy init installed in the project, as the spec promises.
    const b = await runNode([path.join(dir, '.claude', NAME, 'init.mjs'), '--project', dir, '--uninstall']);
    assert.equal(b.code, 0, b.stderr);
    assert.deepEqual(
      Object.keys(snapshot(dir)).filter((k) => !k.endsWith('/')).sort(),
      ['.gitignore', 'src/app.js', `${STATE_DIR}/flow.json`, ...fs.readdirSync(path.join(ROOT, 'template', 'modes')).map((f) => `${STATE_DIR}/modes/${f}`)].sort(),
    );
    // Not a TTY here, so the default is the list.
    const c = await runNode([INIT, '--project', dir]);
    assert.equal(c.code, 0, c.stderr);
    assert.ok(c.stdout.includes(THIRD_PARTY_SKILLS[0].command));
    const d = await runNode([INIT, '--project', dir, '--dry-run', '--skills', 'skip']);
    assert.match(d.stdout, /nothing to change/);
  } finally {
    cleanup(dir);
  }
});

test('end to end: the installed hook and the installed server work together', async () => {
  const dir = tmpDir('af-init-');
  let server;
  try {
    await install(opts(dir));
    const hook = path.join(dir, '.claude', NAME, 'hook.mjs');
    const env = { CLAUDE_PROJECT_DIR: dir };
    const payload = (event, extra = {}) => JSON.stringify({ session_id: 'e2e', cwd: dir, hook_event_name: event, ...extra });
    const editAgent = payload('PreToolUse', { agent_id: 'a1', agent_type: 'frontend', tool_name: 'Edit', tool_input: { file_path: `.claude/agents/${NAME}/builder.md` }, tool_use_id: 'tu1' });

    // No server: silent, exit 0.
    const off = await runNode([hook, 'PreToolUse'], { env, input: editAgent });
    assert.deepEqual([off.code, off.stdout, off.stderr], [0, '', '']);

    server = spawnNode([path.join(dir, '.claude', NAME, 'server', 'main.mjs'), '--project', dir, '--port', '0']);
    await until(() => exists(dir, `${STATE_DIR}/server.json`) && exists(dir, `${STATE_DIR}/secret`), 8000);

    const attach = await runNode([hook, 'UserPromptSubmit'], { env, input: payload('UserPromptSubmit', { prompt: `/${NAME} build x` }) });
    assert.equal(attach.code, 0);
    assert.equal(attach.stderr, '');
    await runNode([hook, 'SubagentStart'], { env, input: payload('SubagentStart', { agent_id: 'a1', agent_type: 'frontend' }) });

    const denied = await runNode([hook, 'PreToolUse'], { env, input: editAgent });
    assert.equal(denied.code, 0);
    assert.equal(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision, 'deny');

    // The mode prompts and the installed runtime are protected too.
    for (const p of [`${STATE_DIR}/modes/ideation.md`, `.claude/${NAME}/hook.mjs`]) {
      const r = await runNode([hook, 'PreToolUse'], { env, input: payload('PreToolUse', { agent_id: 'a1', agent_type: 'frontend', tool_name: 'Write', tool_input: { file_path: p }, tool_use_id: 'tu2' }) });
      assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny', p);
    }
    const fine = await runNode([hook, 'PreToolUse'], { env, input: payload('PreToolUse', { agent_id: 'a1', agent_type: 'frontend', tool_name: 'Edit', tool_input: { file_path: 'src/a.js' }, tool_use_id: 'tu3' }) });
    assert.equal(fine.stdout, '');
  } finally {
    if (server) {
      server.kill();
      await Promise.race([server.done, new Promise((r) => setTimeout(r, 3000))]);
    }
    cleanup(dir);
  }
});
