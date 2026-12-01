import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PowersCatalog, checkPowers, baseName } from '../../src/server/powers.mjs';

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'af-powers-'));
}

test('baseName strips a (...) suffix and maps Task to Agent', () => {
  assert.equal(baseName('Bash(npm test:*)'), 'Bash');
  assert.equal(baseName('Agent(foreman, critic)'), 'Agent');
  assert.equal(baseName('Task'), 'Agent');
});

test('checkPowers: tools allow-list, disallowedTools, MCP, unmanaged tools', () => {
  const p = { id: 'a', tools: ['Read', 'Grep', 'Agent(foo)', 'mcp__docs'], disallowedTools: ['Grep'] };
  assert.equal(checkPowers(p, 'Read').allowed, true);
  assert.equal(checkPowers(p, 'Grep').allowed, false); // disallowed wins
  assert.equal(checkPowers(p, 'Write').allowed, false);
  assert.equal(checkPowers(p, 'Agent').allowed, true);
  assert.equal(checkPowers(p, 'Task').allowed, true);
  assert.equal(checkPowers(p, 'mcp__docs__search').allowed, true);
  assert.equal(checkPowers(p, 'mcp__other__x').allowed, false);
  assert.equal(checkPowers(p, 'TodoWrite').allowed, true); // outside the managed catalogue
  assert.match(checkPowers(p, 'Write').reason, /removed by the human/);
  assert.equal(checkPowers({ id: 'a', tools: null, disallowedTools: [] }, 'Bash').allowed, true);
  assert.equal(checkPowers({ id: 'a', tools: null, disallowedTools: ['Bash(rm:*)'] }, 'Bash').allowed, false);
  assert.equal(checkPowers(undefined, 'Bash').allowed, true);
});

test('catalog: no tools field allows everything; edits apply when the mtime changes', () => {
  const dir = tmp();
  const file = path.join(dir, 'frontend.md');
  fs.writeFileSync(file, '---\nname: frontend\nmodel: sonnet\n---\nbody\n');
  const c = new PowersCatalog(dir);
  assert.equal(c.check('frontend', 'Bash').allowed, true);
  assert.equal(c.get('frontend').model, 'sonnet');

  fs.writeFileSync(file, '---\nname: frontend\ntools: Read, Edit\n---\nbody\n');
  fs.utimesSync(file, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
  assert.equal(c.check('frontend', 'Bash').allowed, false);
  assert.equal(c.check('frontend', 'Edit').allowed, true);

  fs.writeFileSync(file, '---\nname: frontend\ntools: [Read, Bash]\ndisallowedTools: Bash\n---\n');
  fs.utimesSync(file, new Date(Date.now() + 10000), new Date(Date.now() + 10000));
  assert.equal(c.check('frontend', 'Bash').allowed, false);
});

test('catalog re-reads only when the mtime changes', () => {
  const dir = tmp();
  const file = path.join(dir, 'critic.md');
  fs.writeFileSync(file, '---\ntools: Read\n---\n');
  const c = new PowersCatalog(dir);
  const first = c.get('critic');
  assert.equal(c.get('critic'), first); // same object: served from cache
  const t = new Date(Date.now() + 20000);
  fs.utimesSync(file, t, t);
  assert.notEqual(c.get('critic'), first);
});

test('catalog: unknown agent, invalid id and path tricks are allowed and never read', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'x.md'), '---\ntools: Read\n---\n');
  const c = new PowersCatalog(path.join(dir, 'sub'));
  assert.equal(c.get('../x'), undefined);
  assert.equal(c.get('missing'), undefined);
  assert.equal(c.check('missing', 'Bash').allowed, true);
  assert.equal(c.check('', 'Bash').allowed, true);
});

test('directives', () => {
  const c = new PowersCatalog(tmp());
  c.setDirective('frontend', 'be brief');
  assert.equal(c.directive('frontend'), 'be brief');
  c.setDirective('frontend', '');
  assert.equal(c.directive('frontend'), undefined);
});
