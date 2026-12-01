// The demo source: the scripted flow of the two modes (ideation, then construction), played as
// the same events the server produces, so the real renderer draws it. Used when the panel has no
// server token (opened from disk, or ?demo). Needs model.js loaded first. No DOM here.

(function (root) {
  'use strict';
  const M = root.AntfarmModel;
  const { ORCH, END, RP, HW, HH, GAP, LEFT, RIGHT, LANE_X } = M;

  // The team and its script: id, row, column, default model, what it "thinks", does and answers.
  const TEAM = [
    { id: 'orchestrator', x: 0, row: 0, model: 'sua sessão' },
    { id: 'interrogator', x: 0, row: 1, model: 'sonnet',
      think: 'PRODUCT.md existe, mas o pedido muda quem usa o sistema. Falta saber o que acontece quando o e-mail não existe.', tool: 'antfarm ask "Conta inexistente: criar ou recusar?"', out: 'Proposta de escopo: login por e-mail para clientes. Fora: login social. A spec não tem mais ambiguidade.' },
    { id: 'critic', x: 0, row: 2, model: 'sonnet',
      think: 'Login social não resolve o problema de nenhum usuário do PRODUCT.md.', tool: 'Read docs/spec-login.md', out: 'Login por e-mail: manter. Login social: cortar.' },
    { id: 'architect', x: LEFT, row: 3, model: 'opus',
      think: 'Cabe no módulo de contas. Não justifica um serviço separado.', tool: 'Write docs/diagrams/login.mmd', out: 'Proposta de ADR: sessão dentro do monolito modular. Diagrama e migration reversível especificados.' },
    { id: 'prototyper', x: RIGHT, row: 3, model: 'haiku',
      think: 'Dúvida aberta: link mágico ou senha?', tool: 'Write prototypes/login-magic.html', out: 'Decisão proposta: link mágico.' },
    { id: 'designer', x: 0, row: 4, model: 'sonnet',
      think: 'Falta o estado de erro do campo de e-mail.', tool: 'Edit design-system/components/field.css', out: 'Campo com os estados vazio, erro e desabilitado.' },
    { id: 'builder', x: 0, row: 5, model: 'sonnet',
      think: 'Contrato primeiro, depois a rota e a tela, com o campo do design system.', tool: 'Edit docs/contracts.md', out: 'POST /sessions e a tela de login prontas. 10 testes passam.' },
    { id: 'reviewer', x: 0, row: 6, model: 'opus',
      think: 'Autenticação nova e e-mail como dado pessoal: confiro a matriz, a retenção e os logs.', tool: 'Read docs/contracts.md', out: '1 achado: falta limite de tentativas em POST /sessions. Logs sem e-mail em texto puro.' },
    { id: 'keeper', x: 0, row: 7, model: 'sonnet',
      think: 'Há um termo novo e uma decisão para registrar.', tool: 'Edit GLOSSARY.md', out: 'Glossário e ADR 0004 atualizados. Artefatos do modo listados.' },
  ];
  const LANES = [
    ['COORDENAÇÃO', 0, 0], ['IDEALIZAÇÃO', 1, 3], ['CONSTRUÇÃO', 4, 6], ['MEMÓRIA', 7, 7],
  ];
  // The two modes the human can run. Each stage: work moves from the `from` agents to the `to` agents.
  const IDEATION = [
    { phase: 'ideation', from: ['orchestrator'], to: ['interrogator'] },
    { phase: 'ideation', from: ['interrogator'], to: ['critic'] },
    { phase: 'ideation', from: ['critic'], to: ['architect', 'prototyper'] },
    { phase: 'ideation', from: ['architect', 'prototyper'], to: ['keeper'], lane: 'in' },
    { phase: 'ideation', from: ['keeper'], to: [END] },
  ];
  const CONSTRUCTION = [
    { phase: 'construction', from: ['orchestrator'], to: ['designer'], lane: 'in' },
    { phase: 'construction', from: ['designer'], to: ['builder'] },
    { phase: 'construction', from: ['builder'], to: ['reviewer'] },
    { phase: 'construction', from: ['reviewer'], to: ['keeper'] },
    { phase: 'construction', from: ['keeper'], to: [END] },
  ];

  function demoLayout() {
    const nodes = TEAM.map((a) => ({ id: a.id, row: a.row, x: a.x, y: a.row * RP, hw: HW, hh: HH, fixed: a.id === ORCH }));
    const endY = 7 * RP + HH + GAP + 18;
    nodes.push({ id: END, end: true, row: 8, x: 0, y: endY, hw: 44, hh: 18 });
    const edges = [], seen = new Set();
    for (const stage of [...IDEATION, ...CONSTRUCTION]) {
      for (const from of stage.from) for (const to of stage.to) {
        const key = from + '>' + to;
        if (seen.has(key)) continue;
        seen.add(key);
        edges.push({ from, to, lane: stage.lane || null });
      }
    }
    const lanes = LANES.map(([title, a, b]) => ({ title, y1: a * RP - HH, y2: b * RP + HH }));
    const note = { text: 'o guardião fecha cada modo', x: LANE_X + 14, y: 1.5 * RP };
    return M.finishLayout({ nodes, edges, lanes, note }, endY);
  }

  /** @param {{ reducedMotion?: boolean }} [opts] */
  function createDemoSource(opts) {
    opts = opts || {};
    const model = M.createModel({ mode: 'demo', layout: demoLayout() });
    const script = {};
    for (const a of TEAM) script[a.id] = a;
    model.setAgents(TEAM.filter((a) => a.id !== ORCH).map((a) => ({ id: a.id, model: a.model, tools: null, enabled: true, description: '' })));
    model.setSessions([{ id: 'demo', attached: true, phase: null }]);
    model.selectSession('demo');

    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const off = new Set(), paused = new Set(), inbox = new Map();
    let seq = 0, gen = 0, playing = !opts.reducedMotion;

    function emit(kind, fields, o) {
      seq += 1;
      model.push(Object.assign({ v: 1, id: 'ev_demo_' + String(seq).padStart(8, '0'), ts: new Date().toISOString(), session_id: 'demo', kind }, fields), o);
    }
    const target = (id) => (id === ORCH ? { kind: 'orchestrator' } : { kind: 'agent_type', agent_type: id });
    const actor = (id) => (id === ORCH ? {} : { agent_type: id });
    const pausedTargets = () => [...paused].map((id) => ({ target: target(id) }));

    function deliver(id, aid) {
      const msgs = inbox.get(id) || [];
      inbox.delete(id);
      if (!msgs.length) return false;
      emit('message_delivered', Object.assign({ data: { message_ids: msgs.map((m) => m.id) } }, actor(id), aid ? { agent_id: aid } : {}));
      emit('thinking', Object.assign({ data: { text: 'Mensagem do humano recebida. Ajusto o trabalho: "' + msgs.map((m) => m.text).join(' / ') + '"' } }, actor(id), aid ? { agent_id: aid } : {}));
      return true;
    }

    async function work(id, mine) {
      if (id === END) return;
      const a = script[id];
      while (paused.has(id) && gen === mine) await wait(150);
      if (gen !== mine) return;
      const aid = 'demo-' + id + '-' + (++seq);
      emit('agent_start', { agent_type: id, agent_id: aid, summary: id + ' started' });
      await wait(500);
      if (gen !== mine) return;
      emit('thinking', { agent_type: id, agent_id: aid, data: { text: a.think } });
      await wait(600);
      while (paused.has(id) && gen === mine) await wait(150);
      if (gen !== mine) return;
      const changed = deliver(id, aid);
      const tuid = 'tu-' + (++seq);
      emit('tool', { agent_type: id, agent_id: aid, summary: a.tool, data: { tool_name: a.tool.split(' ')[0], tool_use_id: tuid } });
      await wait(600);
      if (gen !== mine) return;
      emit('tool_result', { agent_type: id, agent_id: aid, summary: 'done', data: { tool_use_id: tuid, result: 'ok' } });
      const text = a.out + (changed ? ' Considerei a sua mensagem.' : '');
      emit('response', { agent_type: id, agent_id: aid, summary: text, data: { hook: 'Stop', text } });
    }

    const alive = (ids) => { const on = ids.filter((id) => !off.has(id)); return on.length ? on : ids; };

    async function run(mine) {
      let ideation = true;
      while (gen === mine) {
        const plan = ideation ? IDEATION : CONSTRUCTION;
        model.setTask(ideation ? 'Idealização' : 'Construção');
        emit('prompt', { summary: ideation ? '/antfarm ideate ...' : '/antfarm build ...', data: { origin: 'human' } });
        for (const stage of plan) {
          if (gen !== mine) return;
          while (paused.has(ORCH) && gen === mine) await wait(150);
          emit('phase', { data: { phase: stage.phase } });
          const from = alive(stage.from);
          const on = stage.to.filter((id) => !off.has(id)), to = on.length ? on : stage.to;
          const names = on.map((id) => model.displayName(id)).join(', ');
          deliver(ORCH);
          emit('tool', { summary: 'Modo ' + stage.phase + ': delegou para ' + (on.length ? names : 'ninguém, todos desligados') + '.', data: { tool_name: 'Modo' } });
          // One line of ants per target, and at least one from every source.
          const jobs = [];
          const n = Math.max(from.length, to.length);
          for (let i = 0; i < n; i++) {
            jobs.push(new Promise((resolve) => {
              emit('delegation', Object.assign({ data: { subagent_type: to[i % to.length] } }, actor(from[i % from.length])), { onArrive: resolve });
            }));
          }
          await Promise.all(jobs);
          await Promise.all(on.map((id) => work(id, mine)));
          if (!on.length) await wait(250);
        }
        if (gen !== mine) return;
        emit('phase', { data: { phase: 'Concluída' } });
        emit('response', { data: { hook: 'Stop', text: 'Tarefa concluída.' } });
        await wait(1800);
        ideation = !ideation;
      }
    }

    function setPlaying(v) {
      playing = v;
      gen += 1;
      if (v) run(gen);
      else model.clearActive();
    }

    return {
      mode: 'demo',
      model,
      view: () => model.view(),
      subscribe: (fn) => model.subscribe(fn),
      start() { setPlaying(playing); },
      get playing() { return playing; },
      setPlaying,
      async sendMessage(id, text) {
        const msg = { id: 'demo-msg-' + (++seq), text };
        inbox.set(id, (inbox.get(id) || []).concat(msg));
        emit('human_message', { data: { message_id: msg.id, target: target(id), text } });
      },
      async setPaused(id, p) {
        if (p) paused.add(id); else paused.delete(id);
        model.setPaused(pausedTargets());
        emit(p ? 'paused' : 'resumed', Object.assign({ data: { target: target(id), by: 'human' } }, actor(id)));
      },
      async setEnabled(id, enabled) {
        if (id === ORCH || id === END) return;
        if (enabled) off.delete(id); else off.add(id);
        model.patchAgent(id, { enabled });
        emit('power_changed', { agent_type: id, data: { changed: ['enabled'], enabled } });
      },
      async setModel(id, name) {
        model.patchAgent(id, { model: name });
        emit('power_changed', { agent_type: id, data: { changed: ['model'], model: name } });
      },
      async loadContext(id) { model.setContext(id, { available: false }); },
      async decide() {},
      async answer() {},
      async attach() {},
    };
  }

  root.AntfarmDemo = { createDemoSource, demoLayout, TEAM, IDEATION, CONSTRUCTION };
})(typeof globalThis !== 'undefined' ? globalThis : this);
