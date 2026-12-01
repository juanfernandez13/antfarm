import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { NAME } from '../../src/name.mjs';
import { boot, ROOT } from './_harness.mjs';

const template = () => JSON.parse(fs.readFileSync(path.join(ROOT, 'template', 'flow.json'), 'utf8'));
const nested = (t, from, to) =>
  t.hook('PreToolUse', t.payload({ hook_event_name: 'PreToolUse', agent_id: 'ag_1', agent_type: from, tool_name: 'Agent', tool_input: { subagent_type: to, description: 'x' }, tool_use_id: 'tu_9' }));
const verdict = (r) => r.json.hookSpecificOutput?.permissionDecision;

test('PUT /api/flow with links then a nested delegation through /hook/PreToolUse follows the links, with no restart', async () => {
  const t = await boot();
  try {
    await t.attach();
    assert.equal((await t.cli('phase', { id: 'construction', reason: 'x' })).status, 200);
    // No flow.json yet: the rule cannot tell, so it does not deny.
    assert.equal(verdict(await nested(t, 'builder', 'keeper')), undefined);

    const flow = template();
    flow.phases[1].links = [['builder', 'reviewer']];
    const put = await t.api('PUT', '/api/flow', flow);
    assert.equal(put.status, 200, put.text);
    assert.equal(verdict(await nested(t, 'builder', 'reviewer')), undefined);
    const no = await nested(t, 'builder', 'keeper');
    assert.equal(verdict(no), 'deny');
    assert.match(no.json.hookSpecificOutput.permissionDecisionReason, /^This agent is not linked to keeper in the current mode\./);
    // The orchestrator is never held to links.
    const orch = await t.hook('PreToolUse', t.payload({ hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { subagent_type: 'keeper' }, tool_use_id: 'tu_10' }));
    assert.deepEqual(orch.json, {});

    // Draw one more line: the next delegation is allowed.
    flow.phases[1].links.push(['builder', 'keeper']);
    assert.equal((await t.api('PUT', '/api/flow', flow)).status, 200);
    assert.equal(verdict(await nested(t, 'builder', 'keeper')), undefined);
    // Remove all of them: denied again.
    delete flow.phases[1].links;
    assert.equal((await t.api('PUT', '/api/flow', flow)).status, 200);
    assert.equal(verdict(await nested(t, 'builder', 'reviewer')), 'deny');
    assert.ok(t.events().some((e) => e.kind === 'denied' && e.data?.by === 'links'));
    assert.equal((await t.api('GET', '/api/flow')).json.flow.phases[1].links, undefined);
  } finally {
    await t.close();
  }
});

test('PUT /api/flow rejects bad links with 422 and changes nothing', async () => {
  const t = await boot();
  try {
    const flow = template();
    assert.equal((await t.api('PUT', '/api/flow', flow)).status, 200);
    for (const links of [[['builder', 'builder']], [['builder', 'reviewer'], ['builder', 'reviewer']], [['builder', 'nobody']], [['orchestrator', 'builder']], [['builder']]]) {
      const bad = template();
      bad.phases[1].links = links;
      const r = await t.api('PUT', '/api/flow', bad);
      assert.equal(r.status, 422, JSON.stringify(links));
      assert.ok(r.json.errors.some((e) => e.path.startsWith('$.phases[1].links')));
    }
    assert.deepEqual((await t.api('GET', '/api/flow')).json.flow, flow);
  } finally {
    await t.close();
  }
});

test('an unreadable flow.json does not deny a nested delegation', async () => {
  const t = await boot();
  try {
    await t.attach();
    await t.cli('phase', { id: 'construction' });
    fs.mkdirSync(t.runtimeDir, { recursive: true });
    fs.writeFileSync(path.join(t.runtimeDir, 'flow.json'), '{ not json');
    assert.equal(verdict(await nested(t, 'builder', 'keeper')), undefined);
  } finally {
    await t.close();
  }
});

test('approving a skill request adds the skill to the front matter; a refusal changes nothing', async () => {
  const t = await boot();
  try {
    await t.attach();
    const file = path.join(t.projectDir, '.claude', 'agents', NAME, 'critic.md');
    const before = fs.readFileSync(file, 'utf8');

    assert.equal((await t.cli('request-power', { agent: 'critic', power: 'skill:Bad Name', reason: 'x' })).status, 400);
    const a = await t.cli('request-power', { agent: 'critic', power: 'skill:grilling', reason: 'ask better' });
    const b = await t.cli('request-power', { agent: 'critic', power: 'skill:research', reason: 'check facts' });
    const c = await t.cli('request-power', { agent: 'critic', power: 'WebFetch', reason: 'docs' });

    const refused = await t.api('POST', `/api/suggestions/${a.json.id}/decision`, { decision: 'rejected' });
    assert.equal(refused.status, 200, refused.text);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.ok(!t.events().some((e) => e.kind === 'power_changed'));

    const ok = await t.api('POST', `/api/suggestions/${b.json.id}/decision`, { decision: 'approved' });
    assert.deepEqual(ok.json.applied, { ok: true, agent: 'critic', skill: 'research' });
    const after = fs.readFileSync(file, 'utf8');
    assert.match(after, /^skills: \[research\]$/m);
    assert.equal(after.replace(/^skills: \[research\]\r?\n/m, ''), before); // the rest of the file is untouched
    const changed = t.events().filter((e) => e.kind === 'power_changed');
    assert.equal(changed.length, 1);
    assert.deepEqual(changed[0].data.changed, ['skills']);
    assert.equal((await t.api('GET', '/api/agents')).json.agents.find((x) => x.id === 'critic').skills[0], 'research');

    // A second approval of the same skill is a no-op; a tool power is never applied automatically.
    const again = await t.cli('request-power', { agent: 'critic', power: 'skill:research' });
    assert.equal((await t.api('POST', `/api/suggestions/${again.json.id}/decision`, { decision: 'approved' })).json.applied.unchanged, true);
    assert.equal((await t.api('POST', `/api/suggestions/${c.json.id}/decision`, { decision: 'approved' })).json.applied, null);
    assert.equal(fs.readFileSync(file, 'utf8'), after);
    assert.equal(t.events().filter((e) => e.kind === 'power_changed').length, 1);
  } finally {
    await t.close();
  }
});

test('PUT /api/agents/:id skills still works and validates skill names', async () => {
  const t = await boot();
  try {
    const ok = await t.api('PUT', '/api/agents/critic', { skills: ['tdd', 'plugin:skill_1'] });
    assert.deepEqual(ok.json.skills, ['tdd', 'plugin:skill_1']);
    assert.equal((await t.api('PUT', '/api/agents/critic', { skills: ['Not Valid'] })).status, 400);
    assert.deepEqual((await t.api('PUT', '/api/agents/critic', { skills: [] })).json.skills, []);
  } finally {
    await t.close();
  }
});
