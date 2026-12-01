// The panel's renderer: SVG flowchart, ants, the agent sheet, the status bar and the decision banner.
// It talks only to a "source" (live or demo, see live.js and demo.js) and draws source.view().
// Every string that came from the server goes into the DOM with textContent, never as HTML.

(() => {
  'use strict';
  const M = window.AntfarmModel;
  const NS = 'http://www.w3.org/2000/svg';
  const $ = (id) => document.getElementById(id);
  const svg = $('canvas'), world = $('world'), pattern = $('dots'), grid = $('grid');
  const gLanes = $('lanes'), gEdges = $('edges'), gTrails = $('trails'), gNodes = $('nodes');
  const mk = (name, attrs, parent) => {
    const e = document.createElementNS(NS, name);
    if (attrs) for (const k in attrs) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  };
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  // Live when the server injected its token into the page; otherwise (from disk, or ?demo) the demo.
  const meta = document.querySelector('meta[name="antfarm-token"]');
  const token = meta ? meta.content : '';
  const live = /^[0-9a-f]{32,}$/i.test(token) && !/[?&]demo\b/.test(location.search);
  const source = live ? window.AntfarmLive.createLiveSource({ token }) : window.AntfarmDemo.createDemoSource({ reducedMotion: reduce });
  const model = source.model;

  const KIND = { in: 'Entrada', think: 'Pensamento', tool: 'Ferramenta', result: 'Resultado', out: 'Saída', you: 'Você', sys: 'Painel', deny: 'Negado', wait: 'Aguardando' };
  const DETAIL = { in: 'Ver o pedido', tool: 'Ver a entrada completa', out: 'Ver a resposta completa' };

  /* ---------- state of the drawing ---------- */
  let lay = null, layKey = '';
  let lastView = null;
  const nodes = new Map();   // id -> { g, bob, card, name, role, chipRect, chipText, tag, sw, glints, ... }
  const geo = {};            // id -> { x, y, hw, hh } (the layout position, or where the human dragged it)
  const moved = {};          // id -> { x, y } manual positions, kept across rebuilds
  const edges = [];          // { from, to, lane, el, len, ends, active }
  const edgeOf = {};
  let selectedId = null;
  let touched = false;

  /* ---------- the ant head, drawn once per card and once in the sheet ---------- */
  function drawHead(parent) {
    const feelers = mk('g', { class: 'feelers' }, parent);
    mk('path', { class: 'scape', d: 'M-9 -21L-18 -35' }, feelers);
    mk('path', { class: 'whip', d: 'M-18 -35L-30 -39' }, feelers);
    mk('path', { class: 'scape', d: 'M9 -21L18 -35' }, feelers);
    mk('path', { class: 'whip', d: 'M18 -35L30 -39' }, feelers);
    mk('ellipse', { class: 'dark', cx: -30.5, cy: -39.2, rx: 3.2, ry: 2.3 }, feelers);
    mk('ellipse', { class: 'dark', cx: 30.5, cy: -39.2, rx: 3.2, ry: 2.3 }, feelers);
    mk('path', { class: 'jaw l dark', d: 'M-10 18C-17 20 -16 30 -1.2 31.6C-7 28.6 -8.4 24.6 -3.6 21Z' }, parent);
    mk('path', { class: 'jaw r dark', d: 'M10 18C17 20 16 30 1.2 31.6C7 28.6 8.4 24.6 3.6 21Z' }, parent);
    mk('path', { class: 'skull', d: 'M0 -24C13 -24 27 -17 27 -3C27 9 17 19 9 22C6 23.2 3 24 0 24C-3 24 -6 23.2 -9 22C-17 19 -27 9 -27 -3C-27 -17 -13 -24 0 -24Z' }, parent);
    mk('ellipse', { class: 'plate', cx: 0, cy: 12.5, rx: 9, ry: 6.5 }, parent);
    mk('ellipse', { class: 'eye', cx: -13, cy: -3, rx: 6.4, ry: 8.4, transform: 'rotate(-14 -13 -3)' }, parent);
    mk('ellipse', { class: 'eye', cx: 13, cy: -3, rx: 6.4, ry: 8.4, transform: 'rotate(14 13 -3)' }, parent);
    const glints = mk('g', null, parent);
    mk('circle', { class: 'glint', cx: -11.4, cy: -6.4, r: 2.1 }, glints);
    mk('circle', { class: 'glint', cx: 14.6, cy: -6.4, r: 2.1 }, glints);
    mk('path', { class: 'shut', d: 'M-19 -2Q-13 3.5 -7 -2M7 -2Q13 3.5 19 -2' }, parent);
    return glints;
  }

  /* ---------- canvas: lanes, cards, connectors (rebuilt only when the layout changes) ---------- */
  function setChip(n, model) {
    const label = String(model).toUpperCase();
    if (n.chipLabel === label) return;
    n.chipLabel = label;
    n.chipText.textContent = label;
    n.chipRect.setAttribute('width', (label.length * 6.3 + 16).toFixed(1));
  }

  function buildCanvas(L, view) {
    for (const t of trails.splice(0)) { t.g.remove(); t.done(); }
    gTrails.textContent = ''; gLanes.textContent = ''; gEdges.textContent = ''; gNodes.textContent = '';
    nodes.clear(); edges.length = 0;
    for (const k of Object.keys(edgeOf)) delete edgeOf[k];
    for (const k of Object.keys(geo)) delete geo[k];
    lay = L; layKey = L.key;

    for (const l of L.lanes) {
      mk('text', { class: 'lane-title', x: L.labelX - 10, y: (l.y1 + l.y2) / 2 + 3.5 }, gLanes).textContent = l.title;
      mk('line', { class: 'lane-rule', x1: L.labelX, x2: L.labelX, y1: l.y1, y2: l.y2 }, gLanes);
    }
    if (L.note) mk('text', { class: 'note', transform: `translate(${L.note.x} ${L.note.y}) rotate(90)` }, gLanes).textContent = L.note.text;

    const HW = M.HW, HH = M.HH;
    for (const g of L.nodes) {
      const v = view.byId[g.id];
      geo[g.id] = Object.assign({ x: g.x, y: g.y, hw: g.hw, hh: g.hh }, moved[g.id] || {});
      const n = { id: g.id, end: !!g.end, fixed: !!g.fixed };
      n.g = mk('g', { class: 'node', tabindex: 0, role: 'button' }, gNodes);
      n.g.style.setProperty('--c', g.end ? 'var(--ink-2)' : `var(--a${v.c})`);
      n.bob = mk('g', { class: 'bob' }, n.g);
      if (g.end) {
        n.g.setAttribute('aria-label', 'Entrega: fim do fluxo.');
        mk('rect', { class: 'card', x: -44, y: -18, width: 88, height: 36, rx: 18 }, n.bob);
        mk('text', { class: 'end-label', y: 4.5 }, n.bob).textContent = 'entrega';
      } else {
        mk('rect', { class: 'halo', x: -HW - 4, y: -HH - 4, width: HW * 2 + 8, height: HH * 2 + 8, rx: 17 }, n.bob);
        mk('rect', { class: 'card', x: -HW, y: -HH, width: HW * 2, height: HH * 2, rx: 14 }, n.bob);
        n.glints = drawHead(mk('g', { transform: 'translate(-82 4) scale(.74)' }, n.bob));
        n.name = mk('text', { class: 'name', x: -48, y: -10 }, n.bob);
        n.role = mk('text', { class: 'role', x: -48, y: 6 }, n.bob);
        const chip = mk('g', { class: 'chip' }, n.bob);
        n.chipRect = mk('rect', { x: -48, y: 14, height: 15, rx: 7.5 }, chip);
        n.chipText = mk('text', { x: -40, y: 24.6 }, chip);
        n.tag = mk('text', { class: 'tag', x: HW - 12, y: 25 }, n.bob);
        if (!g.fixed) {
          n.sw = mk('g', { class: 'switch', tabindex: 0, role: 'switch', 'aria-checked': 'true' }, n.bob);
          mk('rect', { class: 'hit', x: HW - 46, y: -HH + 4, width: 40, height: 28, fill: 'transparent' }, n.sw);
          mk('rect', { class: 'track', x: HW - 38, y: -HH + 11, width: 26, height: 15, rx: 7.5 }, n.sw);
          mk('circle', { class: 'knob', cx: HW - 19.5, cy: -HH + 18.5, r: 5 }, n.sw);
        }
      }
      nodes.set(g.id, n);
      n.g.dataset.id = g.id;
      placeNode(g.id);
    }
    for (const e of L.edges) {
      const key = e.from + '>' + e.to;
      if (edgeOf[key] || !geo[e.from] || !geo[e.to]) continue;
      const edge = { from: e.from, to: e.to, lane: e.lane, active: 0, el: mk('path', { class: 'edge', 'marker-end': 'url(#arrow)' }, gEdges) };
      edges.push(edge);
      edgeOf[key] = edge;
      layoutEdge(edge);
    }
    gPorts = mk('g', null, gEdges);
    drawPorts();
    updateBounds();
    if (!touched) fitWidth();
  }
  let gPorts = null;

  function placeNode(id) {
    const n = nodes.get(id), p = geo[id];
    n.g.setAttribute('transform', `translate(${p.x.toFixed(1)} ${p.y.toFixed(1)})`);
  }
  function layoutEdge(e) {
    const pts = M.routePoints(lay, geo[e.from], geo[e.to], e.lane);
    e.ends = [pts[0], pts[pts.length - 1]];
    e.el.setAttribute('d', M.roundedPath(pts, 10));
    e.len = e.el.getTotalLength();
  }
  function drawPorts() {
    gPorts.textContent = '';
    const seen = new Set();
    for (const e of edges) for (const [x, y] of e.ends) {
      const key = x + ',' + y;
      if (seen.has(key)) continue;
      seen.add(key);
      mk('circle', { class: 'port', cx: x, cy: y, r: 3 }, gPorts);
    }
  }

  /* ---------- view: pan and zoom ---------- */
  const view = { x: 0, y: 0, k: 1 };
  let B = { x0: -300, x1: 400, y0: -50, y1: 1000 };
  function updateBounds() { B = lay.bounds; }
  const sheetWidth = () => (!$('sheet').hidden && innerWidth > 720 ? 360 : 0);
  function apply() {
    const t = `translate(${view.x.toFixed(1)} ${view.y.toFixed(1)}) scale(${view.k.toFixed(4)})`;
    world.setAttribute('transform', t);
    pattern.setAttribute('patternTransform', t);
    grid.style.opacity = view.k < 0.45 ? 0.4 : 1;
    $('zlabel').textContent = Math.round(view.k * 100) + '%';
  }
  function zoomAt(cx, cy, k) {
    k = clamp(k, 0.2, 2.5);
    const wx = (cx - view.x) / view.k, wy = (cy - view.y) / view.k;
    view.k = k; view.x = cx - wx * k; view.y = cy - wy * k;
    apply();
  }
  function fitWidth() {
    const w = innerWidth - sheetWidth();
    view.k = clamp((w - 24) / (B.x1 - B.x0), 0.35, 1);
    view.x = w / 2 - (B.x0 + B.x1) / 2 * view.k;
    view.y = 112 - B.y0 * view.k;
    apply();
  }
  function fitAll() {
    const w = innerWidth - sheetWidth(), top = 100, h = innerHeight - top - 72;
    view.k = clamp(Math.min((w - 24) / (B.x1 - B.x0), h / (B.y1 - B.y0)), 0.2, 1);
    view.x = w / 2 - (B.x0 + B.x1) / 2 * view.k;
    view.y = top + h / 2 - (B.y0 + B.y1) / 2 * view.k;
    apply();
  }

  /* ---------- ants walking on a connector ---------- */
  const trails = [], N = 6, SPACING = 14, SPEED = 150, MAX_TRAILS = 40;
  const LEGS_A = 'M2.8 -1.5L5.4 -5M1.1 -1.8L.2 -5.8M-.4 -1.5L-3.8 -4.6M2.8 1.5L3.6 5.4M1.1 1.8L2.2 5.8M-.4 1.5L-1.4 5.4';
  const LEGS_B = 'M2.8 -1.5L3.6 -5.4M1.1 -1.8L2.2 -5.8M-.4 -1.5L-1.4 -5.4M2.8 1.5L5.4 5M1.1 1.8L.2 5.8M-.4 1.5L-3.8 4.6';
  function makeMini(parent) {
    const g = mk('g', { class: 'mini', visibility: 'hidden' }, parent);
    const legs = mk('path', { d: LEGS_A }, g);
    mk('path', { d: 'M7.2 -1.2L10 -3.4M7.2 1.2L10 3.4' }, g);
    mk('ellipse', { cx: -6, rx: 4.1, ry: 2.9 }, g);
    mk('circle', { cx: -1.7, r: 1 }, g);
    mk('ellipse', { cx: 1.2, rx: 2.7, ry: 1.8 }, g);
    mk('ellipse', { cx: 5.6, rx: 2.4, ry: 2.2 }, g);
    return { g, legs, frame: 0, ang: null };
  }
  function walkEdge(edge, back) {
    return new Promise((done) => {
      if (trails.length >= MAX_TRAILS) { done(); return; }
      const g = mk('g', { class: 'trail' }, gTrails), ants = [];
      for (let i = 0; i < N; i++) ants.push(makeMini(g));
      edge.active++;
      edge.el.classList.add('active');
      trails.push({ edge, g, ants, back, t0: performance.now(), arrived: false, done });
    });
  }
  function stepTrails(now) {
    for (let i = trails.length - 1; i >= 0; i--) {
      const t = trails[i], len = t.edge.len, path = t.edge.el, e = (now - t.t0) / 1000;
      const lead = reduce ? (e > 0.6 ? len : 0) : e * SPEED;
      const over = reduce ? e > 1.2 : lead - (N - 1) * SPACING > len;
      t.ants.forEach((ant, j) => {
        const d = reduce ? len * (j + 0.5) / N : lead - j * SPACING;
        if (d < 0 || d > len) { ant.g.setAttribute('visibility', 'hidden'); ant.ang = null; return; }
        const at = t.back ? len - d : d;
        const p = path.getPointAtLength(at), b = path.getPointAtLength(Math.max(0, at - 5)), f = path.getPointAtLength(Math.min(len, at + 5));
        const target = Math.atan2(f.y - b.y, f.x - b.x) + (t.back ? Math.PI : 0);
        if (ant.ang === null) ant.ang = target;
        let da = target - ant.ang; da = Math.atan2(Math.sin(da), Math.cos(da));
        ant.ang += da * 0.35;
        const sway = reduce ? 0 : Math.sin(d * 0.32 + j * 1.9) * 1.1;
        const x = p.x - Math.sin(ant.ang) * sway, y = p.y + Math.cos(ant.ang) * sway;
        const frame = Math.floor(d / 4.5) % 2;
        if (frame !== ant.frame) { ant.frame = frame; ant.legs.setAttribute('d', frame ? LEGS_B : LEGS_A); }
        ant.g.setAttribute('visibility', 'visible');
        ant.g.setAttribute('transform', `translate(${x.toFixed(1)} ${y.toFixed(1)}) rotate(${(ant.ang * 180 / Math.PI).toFixed(1)}) scale(1.1)`);
      });
      if (lead >= len && !t.arrived) { t.arrived = true; t.done(); }
      if (over) {
        t.g.remove(); trails.splice(i, 1);
        if (--t.edge.active <= 0) { t.edge.active = 0; t.edge.el.classList.remove('active'); }
      }
    }
  }

  /** A delegation walks along the fixed connectors when a short path exists, else along a direct elbow drawn for it. */
  async function routeWalk(fx) {
    const finish = () => { if (typeof fx.arrived === 'function') fx.arrived(); };
    try {
      if (!lay || !geo[fx.from] || !geo[fx.to] || fx.from === fx.to) return;
      const segs = [];
      const fwd = M.findPath(lay, fx.from, fx.to, 3);
      if (fwd.length) fwd.forEach((e) => segs.push({ edge: edgeOf[e.from + '>' + e.to], back: false }));
      else {
        const rev = M.findPath(lay, fx.to, fx.from, 3);
        if (rev.length) rev.slice().reverse().forEach((e) => segs.push({ edge: edgeOf[e.from + '>' + e.to], back: true }));
      }
      let temp = null;
      if (!segs.length || segs.some((s) => !s.edge)) {
        segs.length = 0;
        temp = { from: fx.from, to: fx.to, active: 0, el: mk('path', { class: 'edge temp' }, gEdges) };
        const pts = M.elbowPoints(geo[fx.from], geo[fx.to]);
        temp.el.setAttribute('d', M.roundedPath(pts, 10));
        temp.len = temp.el.getTotalLength();
        segs.push({ edge: temp, back: false });
      }
      for (const s of segs) await walkEdge(s.edge, s.back);
      if (temp) setTimeout(() => temp.el.remove(), 1200);
    } finally {
      finish();
    }
  }
  function ping(id) {
    const n = nodes.get(id);
    if (!n || reduce) return;
    n.bob.classList.remove('ping');
    void n.bob.getBoundingClientRect();
    n.bob.classList.add('ping');
  }
  function handleEffects(effects) {
    if (!effects.length) return;
    syncCanvas();
    for (const fx of effects) {
      if (fx.type === 'ping') ping(fx.node);
      else if (fx.type === 'walk') routeWalk(fx);
    }
  }

  /* ---------- rendering from the view model ---------- */
  function syncCanvas() {
    const v = source.view();
    lastView = v;
    if (v.layout.key !== layKey) buildCanvas(v.layout, v);
    return v;
  }

  function updateNodes(v) {
    for (const nv of v.nodes) {
      const n = nodes.get(nv.id);
      if (!n) continue;
      if (n.end) continue;
      const cls = n.g.classList;
      cls.toggle('working', nv.status === 'working');
      cls.toggle('waiting', nv.status === 'waiting');
      cls.toggle('paused', nv.status === 'paused');
      cls.toggle('off', nv.status === 'off');
      cls.toggle('selected', nv.id === selectedId);
      if (n.nameText !== nv.name) { n.nameText = nv.name; n.name.textContent = nv.name; }
      if (n.roleText !== nv.role) { n.roleText = nv.role; n.role.textContent = nv.role; }
      setChip(n, nv.model);
      if (n.tag.textContent !== nv.tag) n.tag.textContent = nv.tag;
      if (n.sw) {
        n.sw.setAttribute('aria-checked', String(nv.enabled));
        n.sw.setAttribute('aria-label', `Ligar ou desligar ${nv.name}`);
      }
      const label = `${nv.name}: ${nv.role}. Modelo ${nv.model}.${nv.tag ? ' ' + nv.tag + '.' : ''} Abrir ficha.`;
      if (n.label !== label) { n.label = label; n.g.setAttribute('aria-label', label); }
    }
  }

  const short = (id) => String(id).slice(0, 8);
  let recentSig = '', selectSig = '';
  function renderStatus(v) {
    const badge = $('badge');
    if (!live) badge.textContent = 'Demonstração';
    else {
      badge.textContent = v.connection === 'ok' ? 'Ao vivo' : v.connection === 'down' ? 'Sem conexão' : 'Conectando';
      badge.classList.toggle('live', v.connection === 'ok');
      badge.classList.toggle('down', v.connection === 'down');
    }
    $('phase').textContent = v.phase || '–';
    const att = v.sessions.attached, sel = $('session-select'), task = $('task');
    if (!live) { task.hidden = false; sel.hidden = true; task.textContent = v.task; }
    else if (att.length > 1) {
      task.hidden = true; sel.hidden = false;
      const sig = att.map((s) => s.id).join('|');
      if (sig !== selectSig) {
        selectSig = sig;
        sel.textContent = '';
        for (const s of att) { const o = el('option', '', 'Sessão ' + short(s.id)); o.value = s.id; sel.appendChild(o); }
      }
      if (sel.value !== v.sessions.selected) sel.value = v.sessions.selected;
    } else {
      task.hidden = false; sel.hidden = true;
      task.textContent = att.length ? 'Sessão ' + short(att[0].id) : 'Nenhuma sessão';
    }
    // No attached session: list the recent ones with a button to follow one.
    const showRecent = live && att.length === 0;
    $('recent').hidden = !showRecent;
    if (showRecent) {
      const rows = v.sessions.recent.slice(0, 8);
      const sig = rows.map((s) => s.id + '|' + (s.cwd || '')).join(';');
      if (sig !== recentSig) {
        recentSig = sig;
        const ul = $('recent-list');
        ul.textContent = '';
        if (!rows.length) ul.appendChild(el('li', '', 'Nenhuma sessão vista ainda. Rode /antfarm numa sessão do Claude Code deste projeto.'));
        for (const s of rows) {
          const li = el('li');
          const label = el('span');
          label.appendChild(el('strong', '', short(s.id)));
          label.appendChild(document.createTextNode(s.cwd || ''));
          label.title = s.cwd || s.id;
          const btn = el('button', 'btn line', 'Acompanhar');
          btn.type = 'button';
          btn.setAttribute('aria-label', 'Acompanhar a sessão ' + short(s.id));
          btn.addEventListener('click', () => { btn.disabled = true; source.attach(s.id).catch(() => { btn.disabled = false; }); });
          li.append(label, btn);
          ul.appendChild(li);
        }
      }
    }
    $('play').hidden = $('play-sep').hidden = live;
    $('play').textContent = source.playing ? 'Pausar fluxo' : 'Reproduzir fluxo';
    $('play').setAttribute('aria-pressed', String(!!source.playing));
  }

  /* ---------- gates and questions ---------- */
  let bannerId = null;
  function renderBanner(v) {
    const item = live ? v.banner : null, box = $('banner');
    box.hidden = !item;
    if (!item) { bannerId = null; return; }
    const q = item.kind === 'question';
    $('bn-kicker').textContent = (q ? 'Pergunta' : 'Portão') + (v.bannerTotal > 1 ? ` (1 de ${v.bannerTotal})` : '');
    $('bn-title').textContent = item.title || '';
    $('bn-text').textContent = q ? (item.text || '') : item.file ? 'Arquivo para revisar: ' + item.file : 'O agente espera a sua decisão para continuar.';
    $('bn-note-label').textContent = q ? 'Sua resposta' : 'Notas (opcional)';
    $('bn-approve').hidden = $('bn-changes').hidden = q;
    $('bn-answer').hidden = !q;
    if (bannerId !== item.id) { bannerId = item.id; $('bn-note').value = ''; $('bn-err').hidden = true; }
  }
  async function decide(kind) {
    const item = lastView && lastView.banner;
    if (!item) return;
    const note = $('bn-note').value.trim();
    const btns = [$('bn-approve'), $('bn-changes'), $('bn-answer')];
    btns.forEach((b) => { b.disabled = true; });
    $('bn-err').hidden = true;
    try {
      if (kind === 'answer') {
        if (!note) throw new Error('Escreva a resposta antes de enviar.');
        await source.answer(item, note);
      } else await source.decide(item, kind, note || undefined);
    } catch (err) {
      $('bn-err').textContent = 'Não foi possível enviar: ' + err.message;
      $('bn-err').hidden = false;
    } finally {
      btns.forEach((b) => { b.disabled = false; });
    }
  }
  $('bn-approve').addEventListener('click', () => decide('approved'));
  $('bn-changes').addEventListener('click', () => decide('changes_requested'));
  $('bn-answer').addEventListener('click', () => decide('answer'));
  $('session-select').addEventListener('change', (ev) => model.selectSession(ev.target.value));

  /* ---------- the sheet ---------- */
  const sheet = $('sheet');
  drawHead(mk('g', { id: 'sh-head' }, $('sh-face')));
  let logSig = '', ctxFor = '', sheetNote = '';
  const openDetails = new Set();

  function renderLog(entries, thinking) {
    const list = $('sh-log');
    const nearEnd = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
    list.textContent = '';
    const all = thinking.map((text, i) => ({ key: 'tx' + i, kind: 'think', text, time: '' })).concat(entries);
    if (!all.length) {
      list.appendChild(el('li', 'empty', 'Nada ainda. A trilha aparece quando o fluxo chegar neste agente.'));
      return;
    }
    for (const entry of all) {
      const li = el('li', entry.kind);
      const kind = el('div', 'kind');
      kind.appendChild(el('span', '', entry.label || KIND[entry.kind] || entry.kind));
      kind.appendChild(el('time', '', entry.time ? M.clockOf(entry.time, true) : ''));
      li.append(kind, el('div', 'text', entry.text));
      if (entry.status) li.appendChild(el('div', 'status', entry.status));
      if (entry.detail) {
        const det = el('details');
        det.appendChild(el('summary', '', DETAIL[entry.kind] || 'Ver detalhes'));
        det.appendChild(el('pre', '', entry.detail));
        det.open = openDetails.has(entry.key);
        det.addEventListener('toggle', () => { if (det.open) openDetails.add(entry.key); else openDetails.delete(entry.key); });
        li.appendChild(det);
      }
      list.appendChild(li);
    }
    if (nearEnd) list.scrollTop = list.scrollHeight;
  }

  const fmt = (n) => Number(n).toLocaleString('pt-BR');
  function renderSheet(v) {
    const n = v.byId[selectedId];
    if (!n) { closeSheet(); return; }
    sheet.style.setProperty('--c', n.end ? 'var(--ink-2)' : `var(--a${n.c})`);
    $('sh-face').classList.toggle('is-off', n.status === 'off');
    $('sh-name').textContent = n.name;
    $('sh-role').textContent = n.role;
    $('sh-to').textContent = n.name;
    $('sh-demo').hidden = live;
    $('sh-on').checked = n.enabled;
    $('sh-on').disabled = !!n.fixed;
    $('sh-on-label').textContent = n.fixed ? 'Sempre ligado' : n.enabled ? 'Ligado' : 'Desligado';
    $('sh-pause').textContent = n.paused ? 'Retomar' : 'Pausar';
    $('sh-pause').setAttribute('aria-pressed', String(n.paused));
    const select = $('sh-model');
    select.disabled = !!n.fixed;
    if (!n.fixed) {
      const val = n.modelValue;
      if (![...select.options].some((o) => o.value === val)) { const o = el('option', '', val); o.value = val; select.appendChild(o); }
      if (select.value !== val) select.value = val;
    } else select.value = 'sonnet';
    const off = live ? 'Desligado: a delegação a este agente é recusada e o fluxo segue sem ele.' : 'Desligado: a triagem pula este agente.';
    $('sh-state').textContent = (n.fixed ? 'Usa o modelo da sua sessão do Claude Code.'
      : n.status === 'off' ? off
      : n.status === 'paused' ? 'Pausado: fica parado até você retomar.'
      : n.status === 'waiting' ? 'Esperando você: responda ao pedido de permissão no Claude Code.'
      : n.status === 'working' ? 'Trabalhando agora.' : 'Ocioso. Uma troca de modelo vale na próxima delegação.') + (sheetNote ? ' ' + sheetNote : '');

    // Transcript: thinking only when the transcript really has it; usage when it reports it.
    const ctx = model.context(n.id);
    let ctxText = '';
    if (live) {
      if (!ctx || !ctx.thinking.length) ctxText = 'O transcrito não expõe o pensamento deste agente.';
      if (ctx && ctx.usage) {
        const u = ctx.usage;
        ctxText += (ctxText ? ' ' : '') + `Tokens: ${fmt(u.input_tokens)} de entrada, ${fmt(u.output_tokens)} de saída` +
          (u.cache_read_input_tokens ? `, ${fmt(u.cache_read_input_tokens)} lidos do cache` : '') + '.';
      }
    }
    $('sh-ctx').textContent = ctxText;
    $('sh-ctx').hidden = !ctxText;
    if (live && ctxFor !== n.id + ':' + n.stamp) {
      ctxFor = n.id + ':' + n.stamp;
      source.loadContext(n.id).catch(() => {});
    }

    const tr = model.trail(n.id);
    const thinking = ctx ? ctx.thinking : [];
    const sig = n.id + '|' + tr.rev + '|' + thinking.length;
    if (sig !== logSig) { logSig = sig; renderLog(tr.entries, thinking); }
  }

  function openSheet(id) {
    const prev = selectedId && nodes.get(selectedId);
    if (prev) prev.g.classList.remove('selected');
    selectedId = id;
    sheetNote = ''; logSig = ''; ctxFor = '';
    const was = sheet.hidden;
    sheet.hidden = false;
    document.body.classList.add('sheet-open');
    renderSheet(syncCanvas());
    nodes.get(id).g.classList.add('selected');
    if (was && !touched) fitWidth();
    $('sh-name').focus();
  }
  function closeSheet() {
    if (!selectedId) return;
    const n = nodes.get(selectedId);
    if (n) n.g.classList.remove('selected');
    selectedId = null;
    sheet.hidden = true;
    document.body.classList.remove('sheet-open');
    if (!touched) fitWidth();
    if (n) n.g.focus();
  }
  const fail = (err) => { sheetNote = 'Não deu certo: ' + (err && err.message ? err.message : 'erro'); schedule(); };
  const nodeView = (id) => lastView && lastView.byId[id];

  $('sh-close').addEventListener('click', closeSheet);
  $('sh-on').addEventListener('change', (ev) => {
    const n = nodeView(selectedId);
    if (n && !n.fixed) source.setEnabled(n.id, ev.target.checked).catch(fail);
  });
  $('sh-pause').addEventListener('click', () => {
    const n = nodeView(selectedId);
    if (n) source.setPaused(n.id, !n.paused).catch(fail);
  });
  $('sh-model').addEventListener('change', (ev) => {
    const n = nodeView(selectedId);
    if (!n || n.fixed) return;
    sheetNote = 'Modelo trocado para ' + ev.target.value + '. Vale na próxima delegação.';
    source.setModel(n.id, ev.target.value).catch((err) => { sheetNote = ''; fail(err); });
    schedule();
  });
  $('sh-form').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const box = $('sh-msg'), text = box.value.trim();
    if (!text || !selectedId) return;
    source.sendMessage(selectedId, text).then(() => { box.value = ''; }, fail);
  });
  $('sh-msg').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); $('sh-form').requestSubmit(); }
  });

  /* ---------- pointer: pan, pinch, drag a card ---------- */
  const pointers = new Map();
  let drag = null;
  svg.addEventListener('pointerdown', (ev) => {
    try { svg.setPointerCapture(ev.pointerId); } catch (err) { /* pointer already gone: carry on without capture */ }
    pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    if (pointers.size === 2) {
      const [p, q] = [...pointers.values()], mx = (p.x + q.x) / 2, my = (p.y + q.y) / 2;
      drag = { type: 'pinch', d0: Math.hypot(p.x - q.x, p.y - q.y) || 1, k0: view.k, wx: (mx - view.x) / view.k, wy: (my - view.y) / view.k };
      touched = true;
      return;
    }
    const target = ev.target.closest('.node');
    if (target) {
      const id = target.dataset.id;
      drag = { type: 'node', id, onSwitch: !!ev.target.closest('.switch'), sx: ev.clientX, sy: ev.clientY, ox: geo[id].x, oy: geo[id].y, moved: false };
    } else { drag = { type: 'pan', sx: ev.clientX, sy: ev.clientY, ox: view.x, oy: view.y, moved: false }; svg.classList.add('panning'); }
  });
  svg.addEventListener('pointermove', (ev) => {
    if (!pointers.has(ev.pointerId) || !drag) return;
    pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    if (drag.type === 'pinch') {
      if (pointers.size < 2) return;
      const [p, q] = [...pointers.values()], mx = (p.x + q.x) / 2, my = (p.y + q.y) / 2;
      view.k = clamp(drag.k0 * Math.hypot(p.x - q.x, p.y - q.y) / drag.d0, 0.2, 2.5);
      view.x = mx - drag.wx * view.k; view.y = my - drag.wy * view.k;
      apply();
      return;
    }
    const dx = ev.clientX - drag.sx, dy = ev.clientY - drag.sy;
    if (Math.hypot(dx, dy) > 4) drag.moved = true;
    if (!drag.moved) return;
    touched = true;
    if (drag.type === 'pan') { view.x = drag.ox + dx; view.y = drag.oy + dy; apply(); return; }
    // Cards snap to an 8-unit grid so the chart stays aligned; their connectors follow.
    const g = geo[drag.id];
    g.x = Math.round((drag.ox + dx / view.k) / 8) * 8;
    g.y = Math.round((drag.oy + dy / view.k) / 8) * 8;
    moved[drag.id] = { x: g.x, y: g.y };
    placeNode(drag.id);
    for (const e of edges) if (e.from === drag.id || e.to === drag.id) layoutEdge(e);
    drawPorts();
  });
  function release(ev) {
    if (!pointers.has(ev.pointerId)) return;
    pointers.delete(ev.pointerId);
    svg.classList.remove('panning');
    if (drag && drag.type === 'node' && ev.type === 'pointerup' && !drag.moved) {
      const n = nodeView(drag.id);
      if (n && !n.end) {
        if (drag.onSwitch) { if (!n.fixed) source.setEnabled(n.id, !n.enabled).catch(fail); } else openSheet(drag.id);
      }
    }
    drag = null;
  }
  svg.addEventListener('pointerup', release);
  svg.addEventListener('pointercancel', release);
  svg.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    touched = true;
    const unit = ev.deltaMode ? 16 : 1;
    if (ev.ctrlKey || ev.metaKey) zoomAt(ev.clientX, ev.clientY, view.k * Math.exp(-ev.deltaY * unit * 0.0022));
    else { view.x -= ev.deltaX * unit; view.y -= ev.deltaY * unit; apply(); }
  }, { passive: false });

  /* ---------- keyboard ---------- */
  addEventListener('keydown', (ev) => {
    const t = ev.target.closest ? ev.target : null;
    if (!t) return;
    if (ev.key === 'Escape') { closeSheet(); return; }
    if (t.closest('.sheet') || t.closest('.bar') || t.closest('.banner') || t.closest('.recent') || t.closest('.status-bar')) return;
    const sw = t.closest('.switch'), node = t.closest('.node');
    if (ev.key === 'Enter' || ev.key === ' ') {
      const n = node && nodeView(node.dataset.id);
      if (sw && n) { ev.preventDefault(); if (!n.fixed) source.setEnabled(n.id, !n.enabled).catch(fail); }
      else if (n && !n.end) { ev.preventDefault(); openSheet(n.id); }
      return;
    }
    const step = 48;
    if (ev.key === 'ArrowLeft') view.x += step;
    else if (ev.key === 'ArrowRight') view.x -= step;
    else if (ev.key === 'ArrowUp') view.y += step;
    else if (ev.key === 'ArrowDown') view.y -= step;
    else if (ev.key === '+' || ev.key === '=') { zoomAt(innerWidth / 2, innerHeight / 2, view.k * 1.2); return; }
    else if (ev.key === '-') { zoomAt(innerWidth / 2, innerHeight / 2, view.k / 1.2); return; }
    else if (ev.key === '0') { fitAll(); return; }
    else return;
    ev.preventDefault();
    touched = true;
    apply();
  });

  $('play').addEventListener('click', () => source.setPlaying(!source.playing));
  const mid = () => (innerWidth - sheetWidth()) / 2;
  $('zin').addEventListener('click', () => zoomAt(mid(), innerHeight / 2, view.k * 1.2));
  $('zout').addEventListener('click', () => zoomAt(mid(), innerHeight / 2, view.k / 1.2));
  $('zlabel').addEventListener('click', () => zoomAt(mid(), innerHeight / 2, 1));
  $('fit').addEventListener('click', () => { touched = true; fitAll(); });
  addEventListener('resize', () => { if (!touched) fitWidth(); });

  /* ---------- the glint in each eye leans toward the pointer ---------- */
  let look = null;
  addEventListener('pointermove', (ev) => { look = { x: ev.clientX, y: ev.clientY }; }, { passive: true });
  function stepEyes() {
    if (!look || reduce) return;
    const wx = (look.x - view.x) / view.k, wy = (look.y - view.y) / view.k;
    for (const [id, n] of nodes) {
      if (!n.glints) continue;
      const g = geo[id];
      const dx = wx - (g.x - 82), dy = wy - g.y, d = Math.hypot(dx, dy) || 1, r = Math.min(1.8, d / 60);
      n.glints.setAttribute('transform', `translate(${(dx / d * r).toFixed(2)} ${(dy / d * r).toFixed(2)})`);
    }
    look = null;
  }

  /* ---------- render loop ---------- */
  let pending = false;
  function render() {
    pending = false;
    const v = syncCanvas();
    updateNodes(v);
    renderStatus(v);
    renderBanner(v);
    if (selectedId) renderSheet(v);
  }
  function schedule() {
    if (pending) return;
    pending = true;
    requestAnimationFrame(render);
  }
  function frame(now) {
    stepTrails(now);
    stepEyes();
    requestAnimationFrame(frame);
  }

  source.subscribe((effects) => { handleEffects(effects); schedule(); });
  render();
  fitWidth();
  source.start();
  requestAnimationFrame(frame);
})();
