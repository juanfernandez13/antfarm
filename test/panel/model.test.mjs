// The panel's data layer (src/panel/model.js, demo.js) has no DOM, so it is loaded here into a vm context,
// the way the browser loads it (plain scripts that attach to globalThis).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { boot, ROOT } from '../io/_harness.mjs';
import { simulate } from '../../scripts/simulate.mjs';

const PANEL = path.join(ROOT, 'src', 'panel');
function load(...files) {
  const ctx = vm.createContext({ console });
  ctx.globalThis = ctx;
  for (const f of files) vm.runInContext(fs.readFileSync(path.join(PANEL, f), 'utf8'), ctx, { filename: f });
  return ctx;
}
// Objects made inside the vm have their own prototypes; compare them as plain JSON.
const plain = (x) => JSON.parse(JSON.stringify(x));
const same = (a, b) => assert.deepEqual(plain(a), plain(b));
const { AntfarmModel: M } = load('model.js');
const { AntfarmDemo: D } = load('model.js', 'demo.js');

const flow = JSON.parse(fs.readFileSync(path.join(ROOT, 'template', 'flow.json'), 'utf8'));
const teamIds = fs.readdirSync(path.join(ROOT, 'template', 'agents')).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3));
const agents = teamIds.map((id) => ({ id, model: 'sonnet', enabled: true, tools: ['Read'], description: `The ${id}. More text.` }));
const ids = (lay) => lay.nodes.map((n) => n.id);

let n = 0;
const ev = (kind, f = {}) => ({ v: 1, id: `ev_${String(++n).padStart(9, '0')}`, ts: new Date(Date.UTC(2026, 10, 30, 12, 0, n)).toISOString(), session_id: 's1', kind, ...f });
const fresh = (extra = {}) => {
  const m = M.createModel();
  m.setSessions([{ id: 's1', attached: true, phase: null }]);
  m.setAgents(extra.agents ?? agents);
  m.setFlow(extra.flow ?? flow);
  return m;
};

test('layout: one row per mode step group, two cards a row, an agent drawn once, orchestrator first, entrega last', () => {
  const lay = M.layoutFlow(agents, flow);
  const order = ids(lay);
  assert.equal(order[0], 'orchestrator');
  assert.equal(order.at(-1), M.END);
  assert.equal(new Set(order).size, order.length, 'every card once');
  assert.equal(order.length, teamIds.length + 2);
  const at = (id) => lay.nodes.find((x) => x.id === id);
  assert.equal(at('interrogator').row, 1, 'the first agent of the ideation mode comes right after the orchestrator');
  assert.equal(at('interrogator').row, at('critic').row);
  assert.equal(at('interrogator').x, M.LEFT);
  assert.equal(at('critic').x, M.RIGHT);
  assert.ok(at('architect').row > at('critic').row);
  assert.equal(at('architect').row, at('prototyper').row);
  // The keeper and the critic are in both modes: each is drawn once, in the first (ideation).
  assert.ok(at('keeper').row > at('prototyper').row);
  assert.ok(at('designer').row > at('keeper').row, 'construction agents come after the ideation ones');
  assert.equal(at('designer').row, at('builder').row);
  assert.ok(at('reviewer').row > at('builder').row);
  // Single cards sit in the middle.
  assert.equal(at('keeper').x, 0);
  assert.equal(at('reviewer').x, 0);
  // One lane per mode, plus the coordination lane.
  same(lay.lanes.map((l) => l.title), ['COORDENAÇÃO', 'IDEALIZAÇÃO', 'CONSTRUÇÃO']);
  // Connectors: each card to every card of the next row; the last row to entrega.
  const has = (a, b) => lay.edges.some((e) => e.from === a && e.to === b);
  assert.ok(has('orchestrator', 'interrogator') && has('interrogator', 'architect') && has('critic', 'prototyper'));
  assert.ok(lay.edges.filter((e) => e.to === M.END).length >= 1);
  assert.ok(lay.edges.every((e) => at(e.from).y < at(e.to).y));
});

test('layout: three agents in a phase wrap after two; unknown and orchestrator ids in a flow are ignored; no agents still draws', () => {
  const three = { v: 1, phases: [{ id: 'build', agents: ['a', 'b', 'c', 'ghost', 'orchestrator'] }] };
  const lay = M.layoutFlow([{ id: 'a' }, { id: 'b' }, { id: 'c' }], three);
  same(ids(lay), ['orchestrator', 'a', 'b', 'c', M.END]);
  const row = (id) => lay.nodes.find((x) => x.id === id).row;
  same([row('a'), row('b'), row('c')], [1, 1, 2]);
  assert.equal(lay.nodes.find((x) => x.id === 'c').x, 0);
  const empty = M.layoutFlow([], null);
  same(ids(empty), ['orchestrator', M.END]);
  assert.equal(empty.edges.length, 1);
});

test('routes: the fixed path when one is short, none when it is long; elbows and rounded paths are well formed', () => {
  const lay = M.layoutFlow(agents, flow);
  assert.equal(M.findPath(lay, 'orchestrator', 'interrogator', 3).length, 1);
  assert.equal(M.findPath(lay, 'orchestrator', 'architect', 3).length, 2);
  same(M.findPath(lay, 'orchestrator', 'reviewer', 3), []);
  same(M.findPath(lay, 'interrogator', 'orchestrator', 3), [], 'arrows only go down');
  const A = lay.nodes.find((x) => x.id === 'orchestrator'), B = lay.nodes.find((x) => x.id === 'builder');
  const up = M.elbowPoints(B, A);
  assert.equal(up[0][1], B.y - B.hh);
  assert.equal(up.at(-1)[1], A.y + A.hh);
  const side = M.elbowPoints(lay.nodes.find((x) => x.id === 'interrogator'), lay.nodes.find((x) => x.id === 'critic'));
  assert.equal(side.length, 2);
  assert.match(M.roundedPath(M.routePoints(lay, A, B, null), 10), /^M[\d.-]+ [\d.-]+(L|Q)/);
});

test('events become trail entries, ants and card states, in order', () => {
  const m = fresh();
  const seen = [];
  m.subscribe((fx) => seen.push(...fx));
  m.push(ev('prompt', { summary: '/antfarm faça algo', data: { origin: 'human' } }));
  m.push(ev('delegation', { data: { subagent_type: 'critic', description: 'Challenge', prompt: 'Questione o escopo', tool_use_id: 'tu1' } }));
  m.push(ev('tool', { summary: 'Agent critic', data: { tool_name: 'Agent', tool_use_id: 'tu1', tool_input: { subagent_type: 'critic' } } }));
  same(seen.filter((x) => x.type === 'walk').map((x) => [x.from, x.to, x.dir]), [['orchestrator', 'critic', 'down']]);
  assert.equal(m.view().byId.orchestrator.status, 'working');
  assert.equal(m.view().byId.critic.status, 'idle');

  m.push(ev('agent_start', { agent_id: 'c1', agent_type: 'critic', data: { tool_use_id: 'tu1' } }));
  assert.equal(m.view().byId.critic.status, 'working');
  m.push(ev('tool', { agent_id: 'c1', agent_type: 'critic', summary: 'Read docs/spec.md', data: { tool_name: 'Read', tool_use_id: 'tu2', tool_input: { file_path: '/p/docs/spec.md' } } }));
  m.push(ev('permission_wait', { agent_id: 'c1', agent_type: 'critic', summary: 'Waiting for the human: permission for Read' }));
  assert.equal(m.view().byId.critic.status, 'waiting');
  assert.equal(m.view().byId.critic.tag, 'aguardando você');
  m.push(ev('tool_result', { agent_id: 'c1', agent_type: 'critic', summary: 'Read done (3 ms)', data: { tool_name: 'Read', tool_use_id: 'tu2', result: 'conteúdo' } }));
  assert.equal(m.view().byId.critic.status, 'working');
  m.push(ev('denied', { agent_id: 'c1', agent_type: 'critic', summary: 'Denied Write x.md', data: { reason: 'Only the human changes the team.' } }));
  m.push(ev('response', { agent_id: 'c1', agent_type: 'critic', summary: 'ok', data: { hook: 'SubagentStop', text: 'Resposta final' } }));
  assert.equal(m.view().byId.critic.status, 'idle');
  same(seen.filter((x) => x.dir === 'back').map((x) => [x.from, x.to]), [['critic', 'orchestrator']]);

  const trail = m.trail('critic').entries;
  same(trail.map((e) => e.kind), ['in', 'tool', 'wait', 'result', 'deny', 'out']);
  assert.equal(trail[0].text, 'Recebeu o trabalho de orquestrador.');
  assert.match(trail[0].detail, /Questione o escopo/);
  assert.equal(trail[1].text, 'Read docs/spec.md');
  assert.match(trail[1].detail, /"file_path": "\/p\/docs\/spec.md"/);
  assert.equal(trail[4].status, 'Only the human changes the team.');
  assert.equal(trail[5].text, 'Resposta final');
  const orch = m.trail('orchestrator').entries;
  same(orch.map((e) => e.kind), ['you', 'tool']);
  assert.equal(orch[1].text, 'Delegou para crítico: Challenge');
  assert.ok(!orch.some((e) => e.text === 'Agent critic'), 'the Agent tool call is not listed twice');
});

test('messages: queued, then delivered at HH:MM; pause, off and thinking come from their own sources', () => {
  const m = fresh();
  m.push(ev('human_message', { data: { message_id: 'm1', target: { kind: 'agent_type', agent_type: 'interrogator' }, text: 'Foque no e-mail' } }));
  let entry = m.trail('interrogator').entries[0];
  assert.equal(entry.kind, 'you');
  assert.equal(entry.status, M.QUEUED);
  const rev = m.trail('interrogator').rev;
  m.push(ev('message_delivered', { agent_id: 'p1', agent_type: 'interrogator', data: { message_ids: ['m1'] } }));
  assert.match(entry.status, /^entregue às \d\d:\d\d$/);
  assert.ok(m.trail('interrogator').rev > rev);

  m.setPaused([{ target: { kind: 'agent_type', agent_type: 'interrogator' }, since: 1 }]);
  assert.equal(m.view().byId.interrogator.status, 'paused');
  assert.equal(m.view().byId.interrogator.paused, true);
  m.setPaused([{ target: { kind: 'all' }, since: 1 }]);
  assert.equal(m.view().byId.reviewer.status, 'paused');
  m.setPaused([]);
  assert.equal(m.view().byId.interrogator.status, 'idle');

  m.setAgents(agents.map((a) => (a.id === 'interrogator' ? { ...a, enabled: false } : a)));
  assert.equal(m.view().byId.interrogator.status, 'off');
  assert.equal(m.view().byId.interrogator.tag, 'desligado');
  assert.equal(m.view().byId.orchestrator.enabled, true);
  m.push(ev('power_changed', { agent_type: 'interrogator', session_id: undefined, data: { changed: ['enabled', 'model'], enabled: false, model: 'opus' } }));
  same(m.trail('interrogator').entries.slice(-2).map((e) => e.text), ['Desligado por você. O fluxo passa direto por este agente.', 'Modelo trocado para opus. Vale na próxima delegação.']);

  // Thinking comes only from the transcript summary.
  assert.equal(m.context('critic'), null);
  m.setContext('critic', { available: true, thinking: ['Penso.'], usage: { input_tokens: 4, output_tokens: 2 } });
  same(m.context('critic').thinking, ['Penso.']);
  m.setContext('reviewer', { available: false });
  same(m.context('reviewer').thinking, []);
});

test('text from the server is kept as plain data; duplicates are ignored; an older event is slotted in order', () => {
  const m = fresh();
  const evil = '<img src=x onerror=alert(1)>';
  const a = ev('human_message', { data: { message_id: 'm9', target: { kind: 'orchestrator' }, text: evil } });
  m.push(a);
  m.push(a);
  assert.equal(m.trail('orchestrator').entries.length, 1);
  assert.equal(m.trail('orchestrator').entries[0].text, evil);
  const late = ev('tool', { summary: 'Read a', data: { tool_name: 'Read', tool_use_id: 'x' } });
  const early = { ...ev('prompt', { summary: 'primeiro', data: { origin: 'human' } }), id: 'ev_000000001' };
  m.push(late);
  m.push(early);
  same(m.events.map((e) => e.id), [early.id, a.id, late.id].sort());
  same(m.trail('orchestrator').entries.map((e) => e.kind), ['you', 'you', 'tool']);
});

test('sessions: the attached one is followed, a choice rebuilds the view, none attached lists the recent', () => {
  const m = M.createModel();
  m.setAgents(agents);
  m.setFlow(flow);
  m.setSessions([{ id: 'a', attached: false }, { id: 'b', attached: false }]);
  assert.equal(m.view().sessions.selected, null);
  assert.equal(m.view().sessions.recent.length, 2);
  m.setSessions([{ id: 'b', attached: true, phase: 'construction' }, { id: 'a', attached: true, phase: 'ideation' }]);
  assert.equal(m.view().sessions.selected, 'b');
  assert.equal(m.view().phase, 'Construção');
  m.load([ev('tool', { session_id: 'a', summary: 'Read a', data: { tool_name: 'Read' } }), ev('tool', { session_id: 'b', summary: 'Read b', data: { tool_name: 'Read' } })]);
  same(m.trail('orchestrator').entries.map((e) => e.text), ['Read b']);
  m.selectSession('a');
  same(m.trail('orchestrator').entries.map((e) => e.text), ['Read a']);
  assert.equal(m.view().phase, 'Idealização');
  m.push(ev('phase', { session_id: 'a', data: { phase: 'construction' } }));
  assert.equal(m.view().phase, 'Construção');
});

test('gates and questions: the oldest open one is the banner; deciding removes it', () => {
  const m = fresh();
  assert.equal(m.view().banner, null);
  m.setItems([{ id: 'gate_1', kind: 'gate', status: 'open', title: 'Spec', file: 'docs/spec.md' }, { id: 'q_2', kind: 'question', status: 'open', title: 'Conta?', text: 'Criar ou recusar?' }, { id: 's_3', kind: 'suggestion', status: 'open' }]);
  assert.equal(m.view().banner.id, 'gate_1');
  assert.equal(m.view().bannerTotal, 2);
  m.upsertItem({ id: 'gate_1', kind: 'gate', status: 'decided' });
  assert.equal(m.view().banner.id, 'q_2');
  m.upsertItem({ id: 'q_2', kind: 'question', status: 'decided' });
  assert.equal(m.view().banner, null);
});

test('the demo has a layout and a script that agree with each other', () => {
  const lay = D.demoLayout();
  const have = new Set(ids(lay));
  assert.equal(lay.nodes.length, 10);
  for (const e of lay.edges) assert.ok(have.has(e.from) && have.has(e.to), `${e.from}>${e.to}`);
  for (const stage of [...D.IDEATION, ...D.CONSTRUCTION]) for (const id of [...stage.from, ...stage.to]) assert.ok(have.has(id), id);
  same(lay.edges.filter((e) => e.lane).map((e) => [e.from, e.to, e.lane]), [['architect', 'keeper', 'in'], ['prototyper', 'keeper', 'in'], ['orchestrator', 'designer', 'in']]);
  assert.ok(lay.note && lay.bounds.y1 > lay.bounds.y0);
  // And it plays: the model reduces the demo's own events.
  const src = D.createDemoSource({});
  assert.equal(src.view().badge, undefined);
  assert.equal(src.view().mode, 'demo');
  assert.equal(src.view().nodes.filter((x) => x.status === 'idle').length, 10);
  assert.equal(src.view().byId.prototyper.model, 'haiku');
});

test('replay of the simulator: every event reduces, nothing is left running, messages end delivered', async () => {
  const t = await boot({ panelDir: PANEL });
  try {
    const r = await simulate({ project: t.projectDir, speed: 400, quiet: true });
    const events = t.events();
    const agentList = (await t.api('GET', '/api/agents')).json.agents;
    const flowDoc = (await t.api('GET', '/api/flow')).json.flow;

    // One by one, as the stream delivers them: ants and pings are produced.
    const live = M.createModel();
    live.setSessions([{ id: r.session_id, attached: true, phase: null }]);
    live.setAgents(agentList);
    live.setFlow(flowDoc);
    const fx = [];
    live.subscribe((x) => fx.push(...x));
    for (const e of events) live.push(e, { live: true });
    const walks = fx.filter((x) => x.type === 'walk');
    assert.equal(walks.filter((x) => x.dir === 'down').length, r.delegations);
    assert.equal(walks.filter((x) => x.dir === 'back').length, r.delegations);
    assert.ok(walks.some((x) => x.dir === 'down' && x.from === 'orchestrator' && x.to === 'builder'));
    assert.ok(walks.some((x) => x.dir === 'back' && x.from === 'builder' && x.to === 'orchestrator'));
    assert.ok(walks.some((x) => x.dir === 'back' && x.from === 'interrogator' && x.to === 'orchestrator'));

    // The same events loaded at once (opening the panel mid-session) give the same picture, without ants.
    const batch = M.createModel();
    batch.setSessions([{ id: r.session_id, attached: true, phase: null }]);
    batch.setAgents(agentList);
    batch.setFlow(flowDoc);
    const none = [];
    batch.subscribe((x) => none.push(...x));
    batch.load(events);
    assert.equal(none.length, 0);

    for (const m of [live, batch]) {
      const v = m.view();
      assert.equal(v.phase, 'Construção');
      assert.ok(v.nodes.filter((x) => !x.end).every((x) => x.status === 'idle'), 'everyone is idle at the end');
      assert.equal(v.nodes.length, 10);
      const product = m.trail('interrogator').entries;
      const msg = product.find((e) => e.kind === 'you');
      assert.match(msg.status, /^entregue às /);
      assert.equal(msg.text, 'Foque no login por e-mail e deixe o login social de fora.');
      const front = m.trail('builder').entries;
      assert.equal(front[0].kind, 'in');
      assert.equal(front[0].text, 'Recebeu o trabalho de orquestrador.');
      const tool = front.find((e) => e.kind === 'tool');
      assert.match(tool.text, /^Edit docs\/contracts\.md$/);
      assert.match(tool.detail, /"old_string"/);
      assert.equal(front.at(-1).kind, 'out');
      assert.ok(m.trail('designer').entries.some((e) => e.kind === 'wait'));
      assert.equal(m.trail('orchestrator').entries.filter((e) => e.kind === 'you' && e.label === 'Pedido').length, 2);
    }
  } finally {
    await t.close();
  }
});
