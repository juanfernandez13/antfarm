import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateAgents, validateAgentSource, parseFrontMatter } from '../scripts/validate-agents.mjs';

const valid = '---\nname: scout\ndescription: Finds things\ntools: Read, Grep\nmodel: sonnet\n---\nYou are a scout.\n';

function withDir(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-test-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('valid file passes', () => {
  assert.deepEqual(validateAgentSource(valid).problems, []);
  withDir({ 'a/scout.md': valid }, (dir) => {
    assert.deepEqual(validateAgents(dir), { found: 1, problems: [] });
  });
});

test('parser handles inline lists, block lists, CRLF and quotes', () => {
  const src = '---\r\nname: "x"\r\nskills: [a, b]\r\ndisallowedTools:\r\n  - Bash\r\n  - Write\r\n---\r\nbody';
  const { data } = parseFrontMatter(src);
  assert.equal(data.name, 'x');
  assert.deepEqual(data.skills, ['a', 'b']);
  assert.deepEqual(data.disallowedTools, ['Bash', 'Write']);
});

test('missing front matter', () => {
  assert.match(validateAgentSource('no front matter').problems[0], /front matter/);
});

test('missing name', () => {
  const r = validateAgentSource('---\ndescription: d\n---\nbody');
  assert.ok(r.problems.some((p) => p.includes('"name"')));
});

test('invalid name format', () => {
  const r = validateAgentSource('---\nname: Bad_Name\ndescription: d\n---\nbody');
  assert.ok(r.problems.some((p) => p.includes('^[a-z]')));
});

test('unknown key', () => {
  const r = validateAgentSource('---\nname: a\ndescription: d\ncolour: red\n---\nbody');
  assert.ok(r.problems.some((p) => p.includes('unknown key "colour"')));
});

test('bad model, and accepted model forms', () => {
  assert.ok(validateAgentSource('---\nname: a\ndescription: d\nmodel: gpt\n---\nbody').problems.some((p) => p.includes('"model"')));
  for (const m of ['opus', 'inherit', 'claude-sonnet-4-5']) {
    assert.deepEqual(validateAgentSource(`---\nname: a\ndescription: d\nmodel: ${m}\n---\nbody`).problems, [], m);
  }
});

test('empty body', () => {
  const r = validateAgentSource('---\nname: a\ndescription: d\n---\n  \n');
  assert.ok(r.problems.some((p) => p.includes('body')));
});

test('duplicate names across files', () => {
  withDir({ 'one.md': valid, 'sub/two.md': valid }, (dir) => {
    const { problems } = validateAgents(dir);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /duplicate agent name "scout"/);
  });
});

test('missing directory is not an error', () => {
  const missing = path.join(os.tmpdir(), 'agents-test-does-not-exist-xyz');
  assert.deepEqual(validateAgents(missing), { found: 0, problems: [] });
});
