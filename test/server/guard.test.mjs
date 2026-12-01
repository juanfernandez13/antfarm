import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NAME, STATE_DIR } from '../../src/name.mjs';
import { checkTool, checkPath, normalizeProjectPath, classifyPath, checkBash } from '../../src/server/guard.mjs';

const WIN = 'C:\\Users\\dev\\proj';
const POSIX = '/home/dev/proj';
const other = { agent_type: 'frontend' };
const keeper = { agent_type: 'keeper' };

test('normalizeProjectPath: Windows backslashes, drive letters, case, dot segments', () => {
  assert.equal(normalizeProjectPath('C:\\Users\\dev\\proj\\.claude\\agents\\x.md', WIN), '.claude/agents/x.md');
  assert.equal(normalizeProjectPath('c:/users/DEV/proj/src/a.ts', WIN), 'src/a.ts');
  assert.equal(normalizeProjectPath('/c/Users/dev/proj/src/a.ts', WIN), 'src/a.ts');
  assert.equal(normalizeProjectPath('.\\src\\..\\.claude\\skills\\s', WIN), '.claude/skills/s');
  assert.equal(normalizeProjectPath('D:\\elsewhere\\x', WIN), null);
  assert.equal(normalizeProjectPath('../outside', WIN), null);
  assert.equal(normalizeProjectPath('/home/dev/proj/docs/adr/0001.md', POSIX), 'docs/adr/0001.md');
  assert.equal(normalizeProjectPath('/home/dev/project2/x', POSIX), null);
});

test('classifyPath covers the protected and keeper-only lists', () => {
  for (const p of ['.claude/agents/a.md', `.claude/agents/${NAME}/a.md`, '.claude/skills/x/SKILL.md', '.claude/settings.json', '.claude/settings.local.json', STATE_DIR + '/flow.json', STATE_DIR + '/secret']) {
    assert.equal(classifyPath(p), 'protected', p);
  }
  for (const p of ['glossary.md', 'product.md', 'docs/adr/0001-x.md', 'docs/spec.md', 'docs/spec-login.md']) assert.equal(classifyPath(p), 'keeper', p);
  for (const p of ['src/glossary.md', '.claude/other.json', STATE_DIR + '/events.jsonl', 'docs/contracts.md', 'docs/reports/r.md']) assert.equal(classifyPath(p), null, p);
});

test('protected paths are denied on Windows-style and POSIX paths, for every tool', () => {
  const cases = [
    ['Edit', { file_path: 'C:\\Users\\dev\\proj\\.claude\\agents\\' + NAME + '\\frontend.md' }, WIN],
    ['Write', { file_path: '.claude\\settings.local.json' }, WIN],
    ['NotebookEdit', { notebook_path: '/home/dev/proj/' + STATE_DIR + '/flow.json' }, POSIX],
    ['Write', { file_path: '/home/dev/proj/' + STATE_DIR + '/secret' }, POSIX],
    ['Edit', { file_path: `./src/../.claude/skills/${NAME}/SKILL.md` }, POSIX],
  ];
  for (const [tool, input, cwd] of cases) assert.match(checkTool(tool, input, { cwd, ...other }), /Only the human changes/, `${tool} ${JSON.stringify(input)}`);
  assert.equal(checkTool('Write', { file_path: 'src/app.ts' }, { cwd: POSIX, ...other }), null);
  assert.equal(checkTool('Read', { file_path: '.claude/settings.json' }, { cwd: POSIX, ...other }), null);
  assert.equal(checkTool('Edit', { file_path: '/elsewhere/.claude/settings.json' }, { cwd: POSIX, ...other }), null);
});

test('without cwd, absolute protected paths are still caught', () => {
  assert.match(checkPath('C:\\x\\proj\\.claude\\agents\\a.md', {}), /Only the human/);
  assert.equal(checkPath('C:\\x\\proj\\src\\a.ts', {}), null);
});

test('keeper-only files: denied for everyone but the keeper', () => {
  for (const cwd of [WIN, POSIX]) {
    const input = { file_path: 'GLOSSARY.md' };
    assert.match(checkTool('Edit', input, { cwd, ...other }), /Only the keeper/);
    assert.match(checkTool('Edit', input, { cwd }), /Only the keeper/); // orchestrator
    assert.equal(checkTool('Edit', input, { cwd, ...keeper }), null);
  }
  assert.match(checkTool('Write', { file_path: 'docs\\adr\\0002.md' }, { cwd: WIN, ...other }), /Only the keeper/);
  assert.equal(checkTool('Write', { file_path: 'docs\\adr\\0002.md' }, { cwd: WIN, ...keeper }), null);
  // The keeper has no exception for protected files.
  assert.match(checkTool('Write', { file_path: '.claude/agents/x.md' }, { cwd: POSIX, ...keeper }), /Only the human/);
});

test('Bash best effort: obvious writes to protected paths', () => {
  const deny = [
    'echo hi > .claude/settings.json',
    'echo hi >> .claude/agents/x.md',
    `echo hi>${STATE_DIR}/secret`,
    `cat x | tee ${STATE_DIR}/flow.json`,
    'tee -a .claude/skills/x/SKILL.md < in',
    'rm -rf .claude/agents',
    'rm .claude/settings.local.json',
    'mv .claude/agents/a.md /tmp/a.md',
    'mv /tmp/a.md .claude/agents/a.md',
    'cp /tmp/x .claude/agents/a.md',
    "sed -i 's/a/b/' .claude/settings.json",
    'sed -i.bak -e "s/a/b/" .claude/settings.json',
    'cd src && echo x > "C:\\Users\\dev\\proj\\.claude\\settings.json"',
    'echo hi > .claude/settings.json; ls',
  ];
  for (const c of deny) assert.ok(checkBash(c, { cwd: WIN, ...other }), c);
  const allow = [
    'ls .claude/agents',
    'cat .claude/settings.json',
    'echo hi > out.txt',
    'npm test 2>&1 | tee build.log',
    'cp .claude/settings.json backup.json',
    'rm -rf node_modules',
    'sed -n 1,5p .claude/settings.json',
    'grep -r foo . > /dev/null',
    'echo "a > .claude/settings.json"',
    'git status',
  ];
  for (const c of allow) assert.equal(checkBash(c, { cwd: WIN, ...other }), null, c);
  assert.equal(checkBash('echo x > GLOSSARY.md', { cwd: POSIX, ...keeper }), null);
  assert.match(checkBash('echo x > GLOSSARY.md', { cwd: POSIX, ...other }), /keeper/);
});

test('garbage tool input never throws and allows', () => {
  for (const input of [undefined, null, 'x', 5, [], { file_path: 5 }, { command: {} }]) {
    for (const tool of ['Edit', 'Write', 'NotebookEdit', 'Bash', 'Read']) assert.equal(checkTool(tool, input, {}), null);
  }
});

test('the mode prompts and the installed runtime are protected for every agent, the keeper included', () => {
  const paths = [`${STATE_DIR}/modes/ideation.md`, `${STATE_DIR}/modes`, `.claude/${NAME}/hook.mjs`, `.claude/${NAME}/server/guard.mjs`, `.claude/${NAME}/install.json`];
  for (const p of paths) {
    assert.equal(classifyPath(p), 'protected', p);
    for (const actor of [other, keeper]) {
      assert.match(checkTool('Edit', { file_path: p }, { cwd: POSIX, ...actor }), /Only the human/, p);
      assert.match(checkTool('Write', { file_path: `${POSIX}/${p}` }, { cwd: POSIX, ...actor }), /Only the human/, p);
    }
  }
  assert.match(checkBash(`echo hi > ${STATE_DIR}/modes/construction.md`, other), /Only the human/);
  assert.match(checkBash(`rm .claude/${NAME}/hook.mjs`, other), /Only the human/);
  // Neighbours stay writable: the state folder's other files and a different folder under .claude.
  for (const p of [`${STATE_DIR}/plan.md`, `${STATE_DIR}/modesx/a.md`, `.claude/${NAME}x/a.js`, '.claude/other/a.js']) assert.equal(classifyPath(p), null, p);
});
