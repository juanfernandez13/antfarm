import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateName, deriveForms, replaceText, runRename, readCurrentName } from '../scripts/rename.mjs';

test('validateName accepts good names', () => {
  for (const n of ['ab', 'foo', 'my-app', 'a1-b2', 'a'.repeat(40)]) assert.equal(validateName(n), null, n);
});

test('validateName rejects bad names', () => {
  for (const n of ['a', '1abc', '-abc', 'Abc', 'ab_c', 'ab c', '', 'a'.repeat(41), undefined]) {
    assert.notEqual(validateName(n), null, String(n));
  }
});

test('deriveForms', () => {
  assert.deepEqual(deriveForms('foo'), { lower: 'foo', display: 'Foo', upper: 'FOO' });
  assert.deepEqual(deriveForms('my-cool-app'), { lower: 'my-cool-app', display: 'MyCoolApp', upper: 'MY_COOL_APP' });
});

test('replaceText replaces the three forms and counts them', () => {
  const r = replaceText('oldname Oldname OLDNAME .oldname/', 'oldname', 'new-one');
  assert.equal(r.text, 'new-one NewOne NEW_ONE .new-one/');
  assert.equal(r.count, 4);
});

test('replaceText does not re-replace when the new name contains the old one', () => {
  assert.equal(replaceText('foo', 'foo', 'foo-bar').text, 'foo-bar');
});

test('replaceText leaves unrelated text alone', () => {
  const r = replaceText('nothing here', 'foo', 'bar');
  assert.equal(r.text, 'nothing here');
  assert.equal(r.count, 0);
});

function buildFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rename-test-'));
  const write = (rel, content) => {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  };
  write('src/name.mjs', "export const NAME = 'oldname';\nexport const DISPLAY_NAME = 'Oldname';\nexport const ENV_PREFIX = 'OLDNAME';\n");
  write('docs-x/oldname-guide.md', 'Use oldname, Oldname and OLDNAME_HOME.\n');
  write('oldname-dir/nested/file.txt', 'inside oldname\n');
  write('CHANGELOG.md', 'oldname history\n');
  write('examples/demo.md', 'oldname example\n');
  write('node_modules/pkg/index.js', 'oldname\n');
  fs.writeFileSync(path.join(root, 'blob.bin'), Buffer.from([0x6f, 0x6c, 0x64, 0x00, 0x6f, 0x6c, 0x64, 0x6e, 0x61, 0x6d, 0x65]));
  return { root, read: (rel) => fs.readFileSync(path.join(root, rel), 'utf8'), exists: (rel) => fs.existsSync(path.join(root, rel)) };
}

test('dry run changes nothing', () => {
  const { root, read, exists } = buildFixture();
  try {
    const s = runRename({ root, newName: 'new-one', dryRun: true });
    assert.ok(s.filesChanged >= 3);
    assert.ok(s.pathsRenamed >= 2);
    assert.match(read('src/name.mjs'), /'oldname'/);
    assert.ok(exists('oldname-dir/nested/file.txt'));
    assert.ok(exists('docs-x/oldname-guide.md'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rename updates contents and paths, skips excluded files, and can run twice', () => {
  const { root, read, exists } = buildFixture();
  try {
    const s = runRename({ root, newName: 'new-one' });
    assert.equal(s.oldName, 'oldname');
    assert.match(read('src/name.mjs'), /NAME = 'new-one'/);
    assert.match(read('src/name.mjs'), /DISPLAY_NAME = 'NewOne'/);
    assert.match(read('src/name.mjs'), /ENV_PREFIX = 'NEW_ONE'/);
    assert.equal(read('docs-x/new-one-guide.md'), 'Use new-one, NewOne and NEW_ONE_HOME.\n');
    assert.equal(read('new-one-dir/nested/file.txt'), 'inside new-one\n');
    assert.ok(!exists('oldname-dir'));
    assert.equal(read('CHANGELOG.md'), 'oldname history\n');
    assert.equal(read('examples/demo.md'), 'oldname example\n');
    assert.equal(read('node_modules/pkg/index.js'), 'oldname\n');
    assert.equal(fs.readFileSync(path.join(root, 'blob.bin')).length, 11);

    assert.equal(readCurrentName(root), 'new-one');
    runRename({ root, newName: 'third' });
    assert.equal(read('third-dir/nested/file.txt'), 'inside third\n');
    assert.match(read('src/name.mjs'), /DISPLAY_NAME = 'Third'/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runRename rejects an invalid or identical name', () => {
  const { root } = buildFixture();
  try {
    assert.throws(() => runRename({ root, newName: 'Bad Name' }));
    assert.throws(() => runRename({ root, newName: 'oldname' }));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
