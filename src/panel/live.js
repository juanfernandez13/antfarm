// The live source: GET /api/state, then the SSE stream, plus the REST calls the panel's actions need.
// Same interface as the demo source. Text from the server is only ever stored as data here; the
// renderer puts it in the DOM with textContent. Needs model.js loaded first.

(function (root) {
  'use strict';
  const M = root.AntfarmModel;
  const { ORCH } = M;

  const REFETCH_KINDS = new Set(['power_changed', 'agent_created', 'flow_changed']);
  const STATE_KINDS = new Set(['session', 'paused', 'resumed']);

  /**
   * @param {{ token: string, fetch?: typeof fetch, EventSource?: typeof EventSource, setTimeout?: typeof setTimeout, base?: string }} cfg
   */
  function createLiveSource(cfg) {
    const model = M.createModel({ mode: 'live' });
    const doFetch = cfg.fetch || root.fetch.bind(root);
    const ES = cfg.EventSource || root.EventSource;
    const later = cfg.setTimeout || root.setTimeout.bind(root);
    const base = cfg.base || '';
    let es = null, delay = 1000, stopped = false, timer = null;
    const debounced = {};

    async function api(method, path, body) {
      const res = await doFetch(base + path, {
        method,
        headers: Object.assign({ Authorization: 'Bearer ' + cfg.token }, body === undefined ? {} : { 'Content-Type': 'application/json' }),
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      let json = null;
      try { json = await res.json(); } catch (e) { json = null; }
      if (!res.ok) {
        const err = new Error((json && (json.error || json.message)) || 'HTTP ' + res.status);
        err.status = res.status;
        throw err;
      }
      return json;
    }

    const once = (name, fn) => {
      if (debounced[name]) return;
      debounced[name] = later(() => { debounced[name] = null; fn().catch(() => {}); }, 120);
    };

    async function loadAgents() { model.setAgents((await api('GET', '/api/agents')).agents); }
    async function loadFlow() { model.setFlow((await api('GET', '/api/flow')).flow); }
    async function loadState() {
      const snap = await api('GET', '/api/state');
      applySnapshot(snap);
    }
    async function loadHistory() { model.load((await api('GET', '/api/events?limit=3000')).events); }

    function applySnapshot(snap) {
      if (!snap) return;
      model.setSessions(snap.sessions || []);
      model.setItems(snap.items || []);
      model.setPaused(snap.paused || []);
      model.load(snap.events || []);
    }

    function connect() {
      if (stopped) return;
      es = new ES(base + '/api/stream?token=' + encodeURIComponent(cfg.token));
      const on = (name, fn) => es.addEventListener(name, (e) => {
        let data;
        try { data = JSON.parse(e.data); } catch (err) { return; }
        fn(data);
      });
      es.onopen = () => { delay = 1000; model.setConnection('ok'); };
      on('snapshot', (snap) => {
        delay = 1000;
        model.setConnection('ok');
        applySnapshot(snap);
        loadAgents().catch(() => {});
        loadFlow().catch(() => {});
        loadHistory().catch(() => {});
      });
      on('event', (ev) => {
        model.push(ev, { live: true });
        if (REFETCH_KINDS.has(ev.kind)) { once('agents', loadAgents); once('flow', loadFlow); }
        if (STATE_KINDS.has(ev.kind)) once('state', loadState);
      });
      on('gate', (item) => model.upsertItem(item));
      on('question', (item) => model.upsertItem(item));
      on('flow', () => once('flow', loadFlow));
      on('agent', (d) => { if (d && d.changed) once('agents', loadAgents); });
      es.onerror = () => {
        // EventSource would retry at a fixed pace; take over to back off, and say so in the status bar.
        model.setConnection('down');
        try { es.close(); } catch (e) { /* already closed */ }
        es = null;
        if (stopped) return;
        timer = later(connect, delay);
        delay = Math.min(delay * 2, 15000);
      };
    }

    const targetOf = (id) => (id === ORCH ? { kind: 'orchestrator' } : { kind: 'agent_type', agent_type: id });

    return {
      mode: 'live',
      model,
      view: () => model.view(),
      subscribe: (fn) => model.subscribe(fn),
      start() { connect(); },
      stop() { stopped = true; if (timer) clearTimeout(timer); if (es) es.close(); },
      sendMessage: (id, text) => api('POST', '/api/messages', { text, target: targetOf(id) }),
      async setPaused(id, paused) {
        const r = await api('POST', '/api/pause', { target: targetOf(id), action: paused ? 'pause' : 'resume' });
        model.setPaused(r.paused || []);
      },
      async setEnabled(id, enabled) {
        const was = model.agent(id) ? model.agent(id).enabled : true;
        model.patchAgent(id, { enabled });
        try { await api('PUT', '/api/agents/' + encodeURIComponent(id), { enabled }); } catch (e) { model.patchAgent(id, { enabled: was }); throw e; }
      },
      async setModel(id, name) {
        const r = await api('PUT', '/api/agents/' + encodeURIComponent(id), { model: name });
        model.patchAgent(id, { model: r.model });
      },
      async loadContext(id) {
        if (id === ORCH) { model.setContext(id, { available: false }); return; }
        model.setContext(id, await api('GET', '/api/agents/' + encodeURIComponent(id) + '/context'));
      },
      async decide(item, decision, comment) {
        const route = item.kind === 'gate' ? '/api/gates/' : '/api/suggestions/';
        await api('POST', route + encodeURIComponent(item.id) + '/decision', { decision, comment });
        model.upsertItem(Object.assign({}, item, { status: 'decided' }));
      },
      async answer(item, text) {
        await api('POST', '/api/questions/' + encodeURIComponent(item.id) + '/answer', { text });
        model.upsertItem(Object.assign({}, item, { status: 'decided' }));
      },
      async attach(sessionId) {
        await api('POST', '/api/sessions/' + encodeURIComponent(sessionId) + '/attach', {});
        await loadState();
      },
      api,
    };
  }

  root.AntfarmLive = { createLiveSource };
})(typeof globalThis !== 'undefined' ? globalThis : this);
