import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFrontmatter, serialiseFrontmatter, setField, removeField, asList } from '../src/frontmatter.mjs';

const SAMPLE = `---
name: frontend
description: Builds the interface, using only the design system
tools: Read, Grep, Glob, Edit
model: sonnet
skills:
  - tdd
  - "design: system"
disallowedTools: [Bash, WebFetch]
x-custom:   keep   this   spacing # and comment
# a comment line

color: "#ff8800"
---
# Body

Text with --- inside and a trailing line.
`;

test('round trip of an unmodified document is exact (LF and CRLF)', () => {
  assert.equal(serialiseFrontmatter(parseFrontmatter(SAMPLE)), SAMPLE);
  const crlf = SAMPLE.replace(/\n/g, '\r\n');
  assert.equal(serialiseFrontmatter(parseFrontmatter(crlf)), crlf);
});

test('parses scalars, comma strings, inline lists and block lists', () => {
  const { data } = parseFrontmatter(SAMPLE);
  assert.equal(data.name, 'frontend');
  assert.equal(data.tools, 'Read, Grep, Glob, Edit');
  assert.deepEqual(asList(data.tools), ['Read', 'Grep', 'Glob', 'Edit']);
  assert.deepEqual(data.disallowedTools, ['Bash', 'WebFetch']);
  assert.deepEqual(data.skills, ['tdd', 'design: system']);
  assert.equal(data.color, '#ff8800');
  assert.equal(data.model, 'sonnet');
});

test('setField changes one key and leaves every other line and the body byte-identical', () => {
  const doc = parseFrontmatter(SAMPLE);
  const out = serialiseFrontmatter(setField(doc, 'model', 'haiku'));
  assert.equal(out, SAMPLE.replace('model: sonnet', 'model: haiku'));
  assert.ok(out.includes('x-custom:   keep   this   spacing # and comment\n'));
  assert.ok(out.endsWith(doc.body));
});

test('setField keeps the list style of the existing key', () => {
  const doc = parseFrontmatter(SAMPLE);
  assert.ok(serialiseFrontmatter(setField(doc, 'tools', ['Read', 'Write'])).includes('\ntools: Read, Write\n'));
  assert.ok(serialiseFrontmatter(setField(doc, 'disallowedTools', ['Bash'])).includes('\ndisallowedTools: [Bash]\n'));
  const skills = serialiseFrontmatter(setField(doc, 'skills', ['a', 'b']));
  assert.ok(skills.includes('skills:\n  - a\n  - b\ndisallowedTools'));
});

test('setField appends new keys, keeps CRLF, and the result re-parses', () => {
  const crlf = SAMPLE.replace(/\n/g, '\r\n');
  const out = serialiseFrontmatter(setField(parseFrontmatter(crlf), 'effort', 'high'));
  assert.ok(out.includes('effort: high\r\n---\r\n'));
  assert.equal(parseFrontmatter(out).data.effort, 'high');
  const rm = serialiseFrontmatter(removeField(parseFrontmatter(SAMPLE), 'skills'));
  assert.equal(parseFrontmatter(rm).data.skills, undefined);
  assert.ok(!rm.includes('tdd'));
});

test('values that need quoting survive a round trip', () => {
  const doc = setField(parseFrontmatter('---\nname: a\n---\n'), 'description', 'Uses: colons and # hashes');
  const again = parseFrontmatter(serialiseFrontmatter(doc));
  assert.equal(again.data.description, 'Uses: colons and # hashes');
});

test('documents without front matter, or with an unclosed fence, pass through untouched', () => {
  for (const t of ['just text\n', '', '---\nname: a\nno closing fence\n']) {
    const d = parseFrontmatter(t);
    assert.equal(d.hasFrontmatter, false);
    assert.equal(serialiseFrontmatter(d), t);
  }
  assert.throws(() => setField(parseFrontmatter('x'), 'a', 'b'));
});

test('folded and literal scalars; non-string input', () => {
  const d = parseFrontmatter('---\ndescription: >\n  one\n  two\nnote: |\n  a\n  b\n---\n');
  assert.equal(d.data.description, 'one two');
  assert.equal(d.data.note, 'a\nb');
  assert.equal(parseFrontmatter(undefined).body, '');
  assert.deepEqual(asList(undefined), []);
});
