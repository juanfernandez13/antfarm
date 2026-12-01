// The panel's data layer: events in, view model out. No DOM, no network, no timers, so it can be
// unit-tested with node:test (the test loads this file into a vm context). In the browser it is a plain
// script (not a module) so the panel also opens from disk, without a server, and plays the demo.
//
// Two things feed it: the server (snapshot + SSE events + REST lists) and the demo (the same event
// shapes, scripted). Everything the cards and the sheet show is derived here.

(function (root) {
  'use strict';

  const ORCH = 'orchestrator';
  const END = '__end';

  // Geometry of the flowchart (same grid as the approved prototype).
  const RP = 128, HW = 118, HH = 38, GAP = RP - HH * 2, LEFT = -132, RIGHT = 132;
  const LANE_X = RIGHT + HW + 36, LABEL_X = LEFT - HW - 30;

  // Display names, roles and colour slots of the shipped team. Unknown agents fall back to their file.
  const META = {
    orchestrator: { name: 'orquestrador', role: 'conduz o modo', c: 1 },
    interrogator: { name: 'interrogador', role: 'esclarece o quê', c: 6 },
    critic: { name: 'crítico', role: 'questiona o porquê', c: 8 },
    architect: { name: 'arquiteto', role: 'estrutura e dados', c: 9 },
    builder: { name: 'construtor', role: 'contrato, testes e código', c: 4 },
    reviewer: { name: 'revisor', role: 'segurança e LGPD', c: 15 },
    keeper: { name: 'guardião', role: 'dono da verdade', c: 5 },
    designer: { name: 'designer', role: 'design system', c: 12 },
    prototyper: { name: 'prototipista', role: 'testa ideias', c: 11 },
  };

  // Mode id -> label for the status bar and title for the lane. (The wire field is still called phase.)
  const PHASES = {
    ideation: { label: 'Idealização', lane: 'IDEALIZAÇÃO' },
    construction: { label: 'Construção', lane: 'CONSTRUÇÃO' },
  };

  const QUEUED = 'na fila: chega na próxima ferramenta que ele usar';
  const MAX_EVENTS = 5000;
  const MAX_TRAIL = 300;

  const pad = (n) => String(n).padStart(2, '0');
  const phaseLabel = (id) => (id == null || id === '' ? '' : PHASES[id] ? PHASES[id].label : String(id));
  const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

  /** Local HH:MM:SS (or HH:MM) of an ISO timestamp. */
  function clockOf(iso, withSeconds) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return `${pad(d.getHours())}:${pad(d.getMinutes())}${withSeconds ? ':' + pad(d.getSeconds()) : ''}`;
  }

  function hashSlot(id) {
    let h = 0;
    for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
    return (h % 16) + 1;
  }

  // ---------------------------------------------------------------- layout

  function phaseAgentIds(ph) {
    const out = [];
    const add = (r) => {
      const id = typeof r === 'string' ? r : r && r.id;
      if (id && !out.includes(id)) out.push(id);
    };
    (ph.agents || []).forEach(add);
    for (const st of ph.steps || []) {
      if (st.agent !== undefined) add(st.agent);
      (st.agents || []).forEach(add);
    }
    return out;
  }

  /**
   * One row per phase (two cards per visual row, wrapping), the orchestrator first, agents that are in no
   * phase right after it, a closing "entrega" node. An agent in several phases is drawn once, in the first.
   * @param {{id: string}[]} agents  @param {{phases?: object[]} | null} flow
   */
  function layoutFlow(agents, flow) {
    const known = new Set(agents.map((a) => a.id));
    const placed = new Set([ORCH]);
    const phases = flow && Array.isArray(flow.phases) ? flow.phases : [];
    const listed = new Set();
    for (const ph of phases) phaseAgentIds(ph).forEach((id) => listed.add(id));
    const groups = [{ title: 'COORDENAÇÃO', ids: [ORCH] }];
    const unlisted = agents.map((a) => a.id).filter((id) => id !== ORCH && !listed.has(id)).sort((a, b) => (a === 'triage' ? -1 : b === 'triage' ? 1 : a.localeCompare(b)));
    if (unlisted.length) {
      groups.push({ title: unlisted.every((id) => id === 'triage') ? 'TRIAGEM' : 'OUTROS', ids: unlisted });
      unlisted.forEach((id) => placed.add(id));
    }
    for (const ph of phases) {
      const ids = phaseAgentIds(ph).filter((id) => known.has(id) && !placed.has(id));
      if (!ids.length) continue;
      ids.forEach((id) => placed.add(id));
      groups.push({ title: PHASES[ph.id] ? PHASES[ph.id].lane : String(ph.title || ph.id).toUpperCase(), ids });
    }
    const rows = [], lanes = [], nodes = [], edges = [];
    for (const g of groups) {
      const first = rows.length;
      for (let i = 0; i < g.ids.length; i += 2) rows.push(g.ids.slice(i, i + 2));
      lanes.push({ title: g.title, y1: first * RP - HH, y2: (rows.length - 1) * RP + HH });
    }
    rows.forEach((chunk, r) => chunk.forEach((id, j) => nodes.push({ id, row: r, x: chunk.length === 1 ? 0 : j === 0 ? LEFT : RIGHT, y: r * RP, hw: HW, hh: HH })));
    const endY = (rows.length - 1) * RP + HH + GAP + 18;
    nodes.push({ id: END, end: true, row: rows.length, x: 0, y: endY, hw: 44, hh: 18 });
    for (let r = 0; r < rows.length; r++) {
      const next = r + 1 < rows.length ? rows[r + 1] : [END];
      for (const from of rows[r]) for (const to of next) edges.push({ from, to, lane: null });
    }
    return finishLayout({ nodes, edges, lanes, note: null }, endY);
  }

  function finishLayout(lay, endY) {
    lay.laneX = LANE_X;
    lay.labelX = LABEL_X;
    lay.gap = GAP;
    lay.bounds = { x0: LABEL_X - 150, x1: LANE_X + 30, y0: -HH - 12, y1: endY + 30 };
    lay.key = JSON.stringify([lay.nodes.map((n) => [n.id, n.x, n.y]), lay.edges.map((e) => [e.from, e.to, e.lane]), lay.lanes.map((l) => l.title)]);
    return lay;
  }

  /** Connector points between two cards (prototype geometry). lane: null, 'in' or 'out'. */
  function routePoints(lay, A, B, lane) {
    if (lane === 'in') {
      const m = A.y + A.hh + lay.gap / 2, ty = B.y - 14;
      return [[A.x, A.y + A.hh], [A.x, m], [lay.laneX, m], [lay.laneX, ty], [B.x + B.hw, ty]];
    }
    if (lane === 'out') {
      const sy = A.y + 14, m = B.y - B.hh - lay.gap / 2;
      return [[A.x + A.hw, sy], [lay.laneX, sy], [lay.laneX, m], [B.x, m], [B.x, B.y - B.hh]];
    }
    return elbowPoints(A, B);
  }

  /** A direct elbow connector between any two cards, drawn for the occasion when no fixed path fits. */
  function elbowPoints(A, B) {
    if (Math.abs(A.y - B.y) < 4) {
      const s = B.x > A.x ? 1 : -1;
      return [[A.x + s * A.hw, A.y], [B.x - s * B.hw, B.y]];
    }
    const down = B.y > A.y;
    const sy = A.y + (down ? A.hh : -A.hh), ty = B.y - (down ? B.hh : -B.hh), m = (sy + ty) / 2;
    return [[A.x, sy], [A.x, m], [B.x, m], [B.x, ty]];
  }

  /** SVG path with rounded corners. */
  function roundedPath(points, r) {
    const pts = points.filter((p, i) => i === 0 || p[0] !== points[i - 1][0] || p[1] !== points[i - 1][1]);
    let d = `M${pts[0][0]} ${pts[0][1]}`;
    for (let i = 1; i < pts.length - 1; i++) {
      const [x0, y0] = pts[i - 1], [x1, y1] = pts[i], [x2, y2] = pts[i + 1];
      const d1 = Math.hypot(x1 - x0, y1 - y0), d2 = Math.hypot(x2 - x1, y2 - y1), rr = Math.min(r, d1 / 2, d2 / 2);
      if (rr < 0.5) { d += `L${x1} ${y1}`; continue; }
      d += `L${(x1 - (x1 - x0) / d1 * rr).toFixed(1)} ${(y1 - (y1 - y0) / d1 * rr).toFixed(1)}`
        + `Q${x1} ${y1} ${(x1 + (x2 - x1) / d2 * rr).toFixed(1)} ${(y1 + (y2 - y1) / d2 * rr).toFixed(1)}`;
    }
    const last = pts[pts.length - 1];
    return d + `L${last[0]} ${last[1]}`;
  }

  /**
   * Fixed connectors that lead from one card to another, following the arrows (breadth first).
   * Returns [] when there is no path or it is longer than maxHops.
   */
  function findPath(lay, from, to, maxHops) {
    if (from === to) return [];
    const prev = new Map([[from, null]]);
    const queue = [from];
    while (queue.length) {
      const cur = queue.shift();
      for (const e of lay.edges) {
        if (e.from !== cur || prev.has(e.to)) continue;
        prev.set(e.to, e);
        if (e.to === to) {
          const path = [];
          for (let x = to; prev.get(x); x = prev.get(x).from) path.unshift(prev.get(x));
          return path.length <= (maxHops || 3) ? path : [];
        }
        queue.push(e.to);
      }
    }
    return [];
  }

  // ---------------------------------------------------------------- the model

  /**
   * @param {{ mode?: 'live'|'demo', layout?: object }} [opts]  layout: a fixed layout (demo); otherwise it comes from agents + flow.
   */
  function createModel(opts) {
    opts = opts || {};
    const listeners = new Set();
    const st = {
      mode: opts.mode || 'live',
      connection: opts.mode === 'demo' ? 'demo' : 'connecting',
      fixedLayout: opts.layout || null,
      agents: [], flow: null, agentsVer: 0, layoutCache: null,
      sessions: [], selected: null,
      items: [], paused: [], contexts: {}, task: '',
      events: [], seen: new Set(),
    };
    let d;

    function resetDerived() {
      d = { instances: new Map(), pending: [], trails: new Map(), msgIndex: new Map(), stamps: new Map(), phase: null };
    }
    resetDerived();

    // ---- naming
    const agentOf = (id) => st.agents.find((a) => a.id === id);
    function metaOf(id) {
      const m = META[id], a = agentOf(id);
      const desc = a && typeof a.description === 'string' ? a.description : '';
      const sentence = desc.split(/(?<=[.!?])\s/)[0] || '';
      return {
        name: m ? m.name : a && a.name ? a.name : id,
        role: m ? m.role : sentence.length > 44 ? sentence.slice(0, 43) + '…' : sentence,
        c: m ? m.c : hashSlot(id),
      };
    }
    const displayName = (id) => (id === END ? 'entrega' : metaOf(id).name);
    const nodeOf = (ev) => ev.agent_type || ORCH;
    const instKey = (ev) => ev.agent_id || '__orch';

    // ---- trails
    function trailOf(id) {
      let t = d.trails.get(id);
      if (!t) { t = { entries: [], rev: 0 }; d.trails.set(id, t); }
      return t;
    }
    function add(id, entry) {
      const t = trailOf(id);
      t.entries.push(entry);
      if (t.entries.length > MAX_TRAIL) t.entries.shift();
      t.rev++;
      return entry;
    }
    function prettyInput(input) {
      if (!isObj(input) || !Object.keys(input).length) return '';
      try { return JSON.stringify(input, null, 2); } catch (e) { return ''; }
    }
    function instanceFor(ev) {
      const key = instKey(ev);
      let inst = d.instances.get(key);
      if (!inst) {
        inst = { key, node: nodeOf(ev), status: 'running', running: new Set(), parent: ev.agent_id ? ORCH : null };
        d.instances.set(key, inst);
      }
      return inst;
    }
    function targetNode(t) {
      if (!isObj(t)) return null;
      if (t.kind === 'orchestrator' || t.kind === 'all') return ORCH;
      if (t.kind === 'agent_type') return t.agent_type;
      if (t.kind === 'instance') { const i = d.instances.get(t.agent_id); return i ? i.node : null; }
      return null;
    }
    function sys(node, ev, text) {
      const t = trailOf(node);
      const last = t.entries[t.entries.length - 1];
      if (last && last.kind === 'sys' && last.text === text && Math.abs(Date.parse(ev.ts) - Date.parse(last.time)) < 2000) return;
      add(node, { key: ev.id, kind: 'sys', text, time: ev.ts });
    }

    // ---- the reducer: one event in, state updated, effects (ants, pings) out
    function apply(ev, live, o) {
      const fx = [];
      const data = isObj(ev.data) ? ev.data : {};
      const node = nodeOf(ev);
      const ping = (id) => { if (live) fx.push({ type: 'ping', node: id }); };
      const walk = (from, to, dir) => { if (live) fx.push({ type: 'walk', from, to, dir, arrived: o && o.onArrive }); };
      switch (ev.kind) {
        case 'prompt': {
          if (ev.agent_id) break;
          if (data.origin === 'human' || data.origin === undefined) {
            for (const [k, i] of d.instances) if (k !== '__orch' && i.node !== ORCH) d.instances.delete(k);
            d.pending = [];
          }
          const inst = instanceFor(ev);
          inst.status = 'running';
          if (data.origin === 'human' || data.origin === undefined) add(ORCH, { key: ev.id, kind: 'you', text: ev.summary || '', time: ev.ts, label: 'Pedido' });
          ping(ORCH);
          break;
        }
        case 'delegation': {
          const to = data.subagent_type;
          if (!to) break;
          d.pending.push({ from: node, to, tool_use_id: data.tool_use_id, description: data.description, prompt: data.prompt });
          add(node, { key: ev.id, kind: 'tool', text: 'Delegou para ' + displayName(to) + (data.description ? ': ' + data.description : '.'), detail: data.prompt || '', time: ev.ts });
          ping(node);
          walk(node, to, 'down');
          break;
        }
        case 'agent_start': {
          let idx = d.pending.findIndex((p) => data.tool_use_id && p.tool_use_id === data.tool_use_id);
          if (idx < 0) idx = d.pending.findIndex((p) => p.to === node);
          const del = idx >= 0 ? d.pending.splice(idx, 1)[0] : null;
          const parentInst = ev.parent_id ? d.instances.get(ev.parent_id) : null;
          const inst = { key: instKey(ev), node, status: 'running', running: new Set(), parent: del ? del.from : parentInst ? parentInst.node : ORCH };
          d.instances.set(inst.key, inst);
          add(node, { key: ev.id, kind: 'in', text: 'Recebeu o trabalho de ' + displayName(inst.parent) + '.', detail: del ? [del.description, del.prompt].filter(Boolean).join('\n\n') : '', time: ev.ts });
          ping(node);
          break;
        }
        case 'tool': {
          const inst = instanceFor(ev);
          inst.status = 'tool';
          inst.running.add(data.tool_use_id || ev.id);
          if (data.tool_name !== 'Agent' && data.tool_name !== 'Task') {
            add(node, { key: ev.id, kind: 'tool', text: ev.summary || data.tool_name || 'ferramenta', detail: prettyInput(data.tool_input), time: ev.ts });
          }
          ping(node);
          break;
        }
        case 'tool_result': {
          const inst = d.instances.get(instKey(ev));
          if (inst) {
            inst.running.delete(data.tool_use_id || '');
            inst.status = inst.running.size ? 'tool' : 'running';
          }
          add(node, { key: ev.id, kind: 'result', text: data.result || ev.summary || '', time: ev.ts });
          break;
        }
        case 'permission_wait': {
          const inst = instanceFor(ev);
          inst.status = 'waiting';
          add(node, { key: ev.id, kind: 'wait', text: 'Esperando você: ' + String(ev.summary || '').replace(/^Waiting for the human: /, ''), time: ev.ts });
          ping(node);
          break;
        }
        case 'paused':
        case 'resumed': {
          const paused = ev.kind === 'paused';
          if (data.by === 'human') {
            const n = targetNode(data.target) || (ev.agent_type || (ev.agent_id ? null : ORCH));
            if (n) sys(n, ev, paused ? 'Pausado por você. Ele espera antes da próxima ferramenta.' : 'Retomado por você.');
          } else if (paused) {
            add(node, { key: ev.id, kind: 'sys', text: 'Parado antes de: ' + String(ev.summary || '').replace(/^Held /, ''), time: ev.ts });
          } else {
            const inst = d.instances.get(instKey(ev));
            if (inst && inst.status !== 'waiting') inst.status = inst.running.size ? 'tool' : 'running';
          }
          break;
        }
        case 'denied':
          add(node, { key: ev.id, kind: 'deny', text: 'Negado: ' + String(ev.summary || '').replace(/^Denied /, ''), status: data.reason || '', time: ev.ts });
          break;
        case 'response': {
          const inst = d.instances.get(instKey(ev));
          d.instances.delete(instKey(ev));
          d.stamps.set(node, (d.stamps.get(node) || 0) + 1);
          const text = data.text || ev.summary || '';
          add(node, { key: ev.id, kind: 'out', text: text.length > 500 ? text.slice(0, 499) + '…' : text, detail: text.length > 500 ? text : '', time: ev.ts });
          if (data.hook === 'SubagentStop' && inst && inst.parent && inst.parent !== node) walk(node, inst.parent, 'back');
          ping(node);
          break;
        }
        case 'human_message': {
          const t = isObj(data.target) ? data.target : { kind: 'orchestrator' };
          const n = targetNode(t) || null;
          if (!n) break;
          const entry = add(n, { key: ev.id, kind: 'you', text: data.text || ev.summary || '', time: ev.ts, status: QUEUED });
          d.msgIndex.set(data.message_id || ev.id, [{ node: n, entry }]);
          break;
        }
        case 'message_delivered': {
          const ids = [data.message_id].concat(Array.isArray(data.message_ids) ? data.message_ids : []);
          for (const id of ids) {
            for (const ref of d.msgIndex.get(id) || []) {
              ref.entry.status = 'entregue às ' + clockOf(ev.ts);
              trailOf(ref.node).rev++;
            }
          }
          break;
        }
        case 'thinking':
          add(node, { key: ev.id, kind: 'think', text: data.text || ev.summary || '', time: ev.ts });
          break;
        case 'phase':
          d.phase = data.phase || ev.phase || d.phase;
          break;
        case 'power_changed': {
          const n = ev.agent_type;
          if (!n) break;
          const changed = Array.isArray(data.changed) ? data.changed : [];
          if (changed.includes('enabled')) sys(n, ev, data.enabled === false ? 'Desligado por você. O fluxo passa direto por este agente.' : 'Ligado por você.');
          if (changed.includes('model') && data.model) sys(n, ev, 'Modelo trocado para ' + data.model + '. Vale na próxima delegação.');
          break;
        }
        default:
      }
      return fx;
    }

    const inSession = (ev) => !ev.session_id || ev.session_id === st.selected;
    const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

    function rebuild() {
      resetDerived();
      for (const ev of st.events) if (inSession(ev)) apply(ev, false);
    }

    function notify(effects) {
      for (const fn of [...listeners]) {
        try { fn(effects || []); } catch (e) { /* a broken subscriber must not stop the others */ }
      }
    }

    // ---- inputs
    /** One new event, in time order (the stream). Effects (ants, pings) are produced for it. */
    function push(ev, o) {
      if (!isObj(ev) || typeof ev.id !== 'string' || st.seen.has(ev.id)) return;
      st.seen.add(ev.id);
      const last = st.events.length ? st.events[st.events.length - 1].id : '';
      st.events.push(ev);
      if (ev.id < last) { st.events.sort(byId); rebuild(); notify([]); return; }
      if (st.events.length > MAX_EVENTS) st.events.shift();
      if (!inSession(ev)) return;
      notify(apply(ev, true, o));
    }
    /** A batch of past events (snapshot, history): merged in order, no animation. */
    function load(events) {
      let added = false;
      for (const ev of events || []) {
        if (!isObj(ev) || typeof ev.id !== 'string' || st.seen.has(ev.id)) continue;
        st.seen.add(ev.id);
        st.events.push(ev);
        added = true;
      }
      if (!added) return;
      st.events.sort(byId);
      if (st.events.length > MAX_EVENTS) st.events = st.events.slice(-MAX_EVENTS);
      rebuild();
      notify([]);
    }
    function pickSession() {
      const attached = st.sessions.filter((s) => s.attached);
      if (st.selected && attached.some((s) => s.id === st.selected)) return false;
      const next = attached.length ? attached[0].id : null;
      if (next === st.selected) return false;
      st.selected = next;
      return true;
    }
    function setSessions(list) {
      st.sessions = Array.isArray(list) ? list : [];
      if (st.mode !== 'demo' && pickSession()) rebuild();
      notify([]);
    }
    function selectSession(id) {
      if (st.selected === id) return;
      st.selected = id;
      rebuild();
      notify([]);
    }
    function setAgents(list) {
      st.agents = Array.isArray(list) ? list : [];
      st.agentsVer++;
      notify([]);
    }
    function patchAgent(id, patch) {
      const a = agentOf(id);
      if (!a) return;
      Object.assign(a, patch);
      notify([]);
    }
    function setFlow(flow) { st.flow = flow; st.agentsVer++; notify([]); }
    function setItems(list) { st.items = (list || []).filter((i) => i && i.status === 'open' && (i.kind === 'gate' || i.kind === 'question')); notify([]); }
    function upsertItem(item) {
      if (!item || (item.kind !== 'gate' && item.kind !== 'question')) return;
      st.items = st.items.filter((i) => i.id !== item.id);
      if (item.status === 'open') st.items.push(item);
      notify([]);
    }
    /** Forget every running instance (the demo stopped). */
    function clearActive() { d.instances.clear(); notify([]); }
    function setPaused(list) { st.paused = Array.isArray(list) ? list : []; notify([]); }
    function setConnection(c) { if (st.connection !== c) { st.connection = c; notify([]); } }
    function setTask(t) { st.task = t; notify([]); }
    function setContext(id, summary) {
      const s = isObj(summary) ? summary : {};
      st.contexts[id] = { available: s.available === true, thinking: Array.isArray(s.thinking) ? s.thinking : [], usage: s.usage || null, message_count: s.message_count || 0 };
      notify([]);
    }

    // ---- outputs
    function isPausedNode(id) {
      return st.paused.some((p) => {
        const t = p.target || p;
        if (t.kind === 'all') return true;
        if (t.kind === 'orchestrator') return id === ORCH;
        if (t.kind === 'agent_type') return t.agent_type === id;
        if (t.kind === 'instance') { const i = d.instances.get(t.agent_id); return !!i && i.node === id; }
        return false;
      });
    }
    function layout() {
      if (st.fixedLayout) return st.fixedLayout;
      if (!st.layoutCache || st.layoutCache.ver !== st.agentsVer) st.layoutCache = { ver: st.agentsVer, lay: layoutFlow(st.agents, st.flow) };
      return st.layoutCache.lay;
    }
    function nodeView(g) {
      if (g.end) return { id: g.id, end: true, name: 'entrega', x: g.x, y: g.y, hw: g.hw, hh: g.hh, status: 'idle', tag: '', enabled: true };
      const a = agentOf(g.id), m = metaOf(g.id);
      const fixed = g.id === ORCH;
      const enabled = fixed ? true : a ? a.enabled !== false : true;
      const active = [...d.instances.values()].filter((i) => i.node === g.id);
      let status = 'idle';
      if (!enabled) status = 'off';
      else if (isPausedNode(g.id)) status = 'paused';
      else if (active.some((i) => i.status === 'waiting')) status = 'waiting';
      else if (active.length) status = 'working';
      const model = fixed ? 'sua sessão' : a && a.model ? a.model : 'herdado';
      return {
        id: g.id, fixed, name: m.name, role: m.role, c: m.c, model, modelValue: a && a.model ? a.model : 'inherit', enabled, status, paused: isPausedNode(g.id),
        tag: status === 'off' ? 'desligado' : status === 'paused' ? 'pausado' : status === 'waiting' ? 'aguardando você' : '',
        tools: a && a.tools ? a.tools : null, x: g.x, y: g.y, hw: g.hw, hh: g.hh, stamp: d.stamps.get(g.id) || 0,
      };
    }
    function view() {
      const lay = layout();
      const nodes = lay.nodes.map(nodeView);
      const byIdNodes = {};
      nodes.forEach((n) => { byIdNodes[n.id] = n; });
      const attached = st.sessions.filter((s) => s.attached);
      const sel = st.sessions.find((s) => s.id === st.selected);
      const phase = d.phase || (sel && sel.phase) || null;
      const open = st.items.filter((i) => !i.session_id || i.session_id === st.selected);
      return {
        mode: st.mode, connection: st.connection, layout: lay, nodes, byId: byIdNodes,
        phase: phaseLabel(phase), task: st.task,
        sessions: { attached, recent: st.sessions.filter((s) => !s.attached), selected: st.selected },
        banner: open[0] || null, bannerTotal: open.length,
      };
    }

    resetDerived();
    return {
      push, load, setSessions, selectSession, setAgents, patchAgent, setFlow, setItems, upsertItem, setPaused, setConnection,
      setTask, setContext, clearActive, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      view, trail: (id) => trailOf(id), context: (id) => st.contexts[id] || null, agent: agentOf, displayName,
      get paused() { return st.paused; }, get events() { return st.events; }, get agents() { return st.agents; }, get mode() { return st.mode; },
    };
  }

  root.AntfarmModel = {
    ORCH, END, META, PHASES, QUEUED, RP, HW, HH, GAP, LEFT, RIGHT, LANE_X, LABEL_X,
    createModel, layoutFlow, finishLayout, routePoints, elbowPoints, roundedPath, findPath, phaseLabel, clockOf, hashSlot,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
