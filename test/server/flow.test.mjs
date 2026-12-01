import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateFlow, loadFlow, saveFlow, referencedAgents, linksOf, mayCall } from '../../src/server/flow.mjs';

// The example from spec 7.7.
const GOOD = {
  v: 1,
  phases: [
    { id: 'discovery', agents: ['product', 'interrogator', 'critic', 'keeper'], gate: false, skip_when: 'small' },
    { id: 'build', steps: [{ id: 'contracts', agent: 'backend' }, { id: 'ui', agents: ['frontend'], after: ['contracts'] }], gate: false },
    { id: 'review', agents: [{ id: 'security', when: 'trigger:security' }, { id: 'privacy', when: 'trigger:personal_data' }] },
  ],
};
const clone = (x) => JSON.parse(JSON.stringify(x));
const msgs = (errs) => errs.map((e) => `${e.path}: ${e.message}`);

test('the spec example is valid, with and without a known-agent list', () => {
  assert.deepEqual(validateFlow(GOOD), []);
  assert.deepEqual(validateFlow(GOOD, { knownAgents: ['product', 'interrogator', 'critic', 'keeper', 'backend', 'frontend', 'security', 'privacy'] }), []);
});

test('duplicate phase ids and duplicate step ids (per phase)', () => {
  const f = clone(GOOD);
  f.phases.push({ id: 'build', agents: ['critic'] });
  f.phases[1].steps.push({ id: 'ui', agent: 'backend' });
  const errs = validateFlow(f);
  assert.ok(errs.some((e) => e.path === '$.phases[3].id' && /duplicate phase id/.test(e.message)), msgs(errs).join('\n'));
  assert.ok(errs.some((e) => e.path === '$.phases[1].steps[2].id' && /duplicate step id/.test(e.message)));
  // The same step id in two different phases is fine.
  const g = clone(GOOD);
  g.phases.push({ id: 'extra', steps: [{ id: 'contracts', agent: 'backend' }] });
  assert.deepEqual(validateFlow(g), []);
});

test('dependency cycles are reported with the cycle', () => {
  const f = { v: 1, phases: [{ id: 'build', steps: [
    { id: 'a', agent: 'backend', after: ['c'] },
    { id: 'b', agent: 'backend', after: ['a'] },
    { id: 'c', agent: 'backend', after: ['b'] },
  ] }] };
  const errs = validateFlow(f);
  assert.equal(errs.length, 1);
  assert.match(errs[0].message, /cycle: .*a.*b.*c|cycle: .*->/);
  const self = { v: 1, phases: [{ id: 'p', steps: [{ id: 'a', agent: 'x', after: ['a'] }] }] };
  assert.match(validateFlow(self)[0].message, /cycle/);
  // A diamond is not a cycle.
  const diamond = { v: 1, phases: [{ id: 'p', steps: [
    { id: 'a', agent: 'x' }, { id: 'b', agent: 'x', after: ['a'] }, { id: 'c', agent: 'x', after: ['a'] }, { id: 'd', agent: 'x', after: ['b', 'c'] },
  ] }] };
  assert.deepEqual(validateFlow(diamond), []);
});

test('after must name steps of the same phase', () => {
  const f = clone(GOOD);
  f.phases[1].steps[1].after = ['nope'];
  const errs = validateFlow(f);
  assert.equal(errs[0].path, '$.phases[1].steps[1].after[0]');
  assert.match(errs[0].message, /unknown step/);
});

test('unknown agents are rejected only when a list is supplied, with a path', () => {
  const f = clone(GOOD);
  f.phases[2].agents[1] = { id: 'ghost', when: 'trigger:x' };
  f.phases[1].steps[0].agent = 'phantom';
  const errs = validateFlow(f, { knownAgents: ['product', 'interrogator', 'critic', 'keeper', 'backend', 'frontend', 'security', 'privacy'] });
  assert.deepEqual(msgs(errs).sort(), ['$.phases[1].steps[0].agent: unknown agent "phantom"', '$.phases[2].agents[1].id: unknown agent "ghost"']);
  assert.deepEqual(validateFlow(f), []);
});

test('a phase with both agents and steps, or neither; a step with both agent and agents, or neither', () => {
  const both = { v: 1, phases: [{ id: 'p', agents: ['a'], steps: [{ id: 's', agent: 'a' }] }] };
  assert.match(validateFlow(both)[0].message, /either agents or steps, not both/);
  const neither = { v: 1, phases: [{ id: 'p' }] };
  assert.match(validateFlow(neither)[0].message, /must have agents or steps/);
  const stepBoth = { v: 1, phases: [{ id: 'p', steps: [{ id: 's', agent: 'a', agents: ['b'] }] }] };
  assert.match(validateFlow(stepBoth)[0].message, /either agent or agents, not both/);
  const stepNone = { v: 1, phases: [{ id: 'p', steps: [{ id: 's' }] }] };
  assert.match(validateFlow(stepNone)[0].message, /must have agent or agents/);
});

test('id, condition and type rules', () => {
  const f = { v: 2, phases: [
    { id: 'Bad_Id', agents: ['ok'], gate: 'yes', skip_when: 'Not Valid' },
    { id: 'p2', agents: [{ id: 'x', when: 'a:b:c' }, 5, []] },
    { id: '1p', agents: [] },
  ] };
  const paths = validateFlow(f).map((e) => e.path);
  for (const want of ['$.v', '$.phases[0].id', '$.phases[0].gate', '$.phases[0].skip_when', '$.phases[1].agents[0].when', '$.phases[1].agents[1]', '$.phases[1].agents[2]', '$.phases[2].id', '$.phases[2].agents']) {
    assert.ok(paths.includes(want), `${want} missing in ${paths.join(', ')}`);
  }
  for (const bad of [null, 5, 'x', [], {}, { v: 1 }, { v: 1, phases: 'x' }]) assert.ok(validateFlow(bad).length > 0);
});

test('save never writes an invalid flow; load round-trips a valid one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-flow-'));
  const bad = clone(GOOD);
  bad.phases[0].id = 'BAD';
  const r = saveFlow(dir, bad);
  assert.equal(r.ok, false);
  assert.ok(r.errors.length > 0);
  assert.equal(fs.existsSync(path.join(dir, 'flow.json')), false);

  assert.equal(saveFlow(dir, GOOD).ok, true);
  assert.deepEqual(fs.readdirSync(dir), ['flow.json']); // no temp file left
  const loaded = loadFlow(dir);
  assert.deepEqual(loaded.errors, []);
  assert.deepEqual(loaded.flow, GOOD);

  // A later invalid save leaves the previous file intact.
  assert.equal(saveFlow(dir, bad).ok, false);
  assert.deepEqual(loadFlow(dir).flow, GOOD);
});

test('load reports missing files, bad JSON and invalid flows without throwing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-flow-'));
  assert.match(loadFlow(dir).errors[0].message, /cannot read/);
  fs.writeFileSync(path.join(dir, 'flow.json'), '{ nope');
  assert.match(loadFlow(dir).errors[0].message, /invalid JSON/);
  fs.writeFileSync(path.join(dir, 'flow.json'), '{"v":1,"phases":[{"id":"p"}]}');
  const l = loadFlow(dir);
  assert.equal(l.flow, null);
  assert.ok(l.errors.length > 0);
});

test('referencedAgents lists each agent once, in order', () => {
  assert.deepEqual(referencedAgents(GOOD), ['product', 'interrogator', 'critic', 'keeper', 'backend', 'frontend', 'security', 'privacy']);
});

test('the shipped template flow, when present, is valid', (t) => {
  const file = new URL('../../template/flow.json', import.meta.url);
  if (!fs.existsSync(file)) return t.skip('template/flow.json not present yet');
  const flow = JSON.parse(fs.readFileSync(file, 'utf8'));
  const knownAgents = fs.readdirSync(new URL('../../template/agents/', import.meta.url)).map((n) => n.replace(/\.md$/, ''));
  assert.deepEqual(msgs(validateFlow(flow, { knownAgents })), []);
  assert.deepEqual(flow.phases.map((p) => p.id), ['ideation', 'construction'], 'two modes');
});

// ---- links: which agent may call which, per mode
const withLinks = (links) => ({ v: 1, phases: [{ id: 'build', agents: ['a', 'b', 'c'], links }] });

test('links: a valid list passes, with and without known agents; a phase without links is valid', () => {
  const f = withLinks([['a', 'b'], ['b', 'c'], ['b', 'a']]);
  assert.deepEqual(validateFlow(f), []);
  assert.deepEqual(validateFlow(f, { knownAgents: ['a', 'b', 'c'] }), []);
  assert.deepEqual(validateFlow(withLinks([])), []);
  assert.deepEqual(validateFlow({ v: 1, phases: [{ id: 'build', agents: ['a'] }] }), []);
});

test('links: self-link, duplicate, bad shape and unknown agent are reported with a path', () => {
  assert.match(msgs(validateFlow(withLinks([['a', 'a']])))[0], /^\$\.phases\[0\]\.links\[0\]: .*itself/);
  const dup = validateFlow(withLinks([['a', 'b'], ['a', 'b']]));
  assert.equal(dup.length, 1);
  assert.equal(dup[0].path, '$.phases[0].links[1]');
  assert.match(dup[0].message, /duplicate link/);
  assert.deepEqual(validateFlow(withLinks([['b', 'a'], ['a', 'b']])), []); // direction matters
  assert.match(validateFlow(withLinks([['a']]))[0].message, /pair/);
  assert.match(validateFlow(withLinks('a>b'))[0].message, /list/);
  assert.match(validateFlow(withLinks([['A b', 'c']]))[0].message, /agent id/);
  const unknown = validateFlow(withLinks([['a', 'zzz']]), { knownAgents: ['a', 'b', 'c'] });
  assert.equal(unknown[0].path, '$.phases[0].links[0][1]');
  assert.match(unknown[0].message, /unknown agent "zzz"/);
  assert.deepEqual(validateFlow(withLinks([['a', 'zzz']])), []); // only checked when agents are known
});

test('links: the orchestrator is not allowed at either end', () => {
  for (const link of [['orchestrator', 'a'], ['a', 'orchestrator']]) {
    const errs = validateFlow(withLinks([link]), { knownAgents: ['a', 'b', 'c', 'orchestrator'] });
    assert.equal(errs.length, 1, msgs(errs).join('\n'));
    assert.match(errs[0].message, /orchestrator/);
  }
});

test('the shipped flow validates with the eight agents and carries the default links', () => {
  const flow = JSON.parse(fs.readFileSync(new URL('../../template/flow.json', import.meta.url), 'utf8'));
  const eight = ['interrogator', 'critic', 'architect', 'builder', 'reviewer', 'keeper', 'designer', 'prototyper'];
  assert.deepEqual(validateFlow(flow, { knownAgents: eight }), []);
  assert.deepEqual(linksOf(flow, 'ideation'), [['interrogator', 'critic'], ['architect', 'designer'], ['architect', 'prototyper']]);
  assert.deepEqual(linksOf(flow, 'construction'), [['builder', 'designer'], ['builder', 'reviewer'], ['builder', 'keeper']]);
  assert.equal(linksOf(flow, 'nope'), null);
  assert.equal(mayCall(flow, 'construction', 'builder', 'reviewer'), true);
  assert.equal(mayCall(flow, 'construction', 'reviewer', 'builder'), false);
  assert.equal(mayCall(flow, 'ideation', 'builder', 'reviewer'), false);
  assert.equal(mayCall(flow, 'construction', 'orchestrator', 'anyone'), true);
});
