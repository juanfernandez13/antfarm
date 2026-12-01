// flow.json: schema validation, load and save. An invalid flow is never written to disk.

import fs from 'node:fs';
import path from 'node:path';

export const FLOW_FILE = 'flow.json';

/**
 * @typedef {string | { id: string, when?: string }} AgentRef
 * @typedef {{ id: string, agent?: AgentRef, agents?: AgentRef[], after?: string[], gate?: boolean }} Step
 * @typedef {[string, string]} Link  [fromAgentId, toAgentId]: from may call to in this mode
 * @typedef {{ id: string, title?: string, gate?: boolean, skip_when?: string,
 *   agents?: AgentRef[], steps?: Step[], links?: Link[] }} Phase
 * @typedef {{ v: 1, phases: Phase[] }} Flow
 * @typedef {{ path: string, message: string }} FlowError  path is a JSON path such as $.phases[1].steps[0].after[0]
 */

const ID_RE = /^[a-z][a-z0-9-]*$/;
const ORCHESTRATOR = 'orchestrator';
const COND_RE = /^[a-z_]+(:[a-z_]+)?$/;

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

/**
 * Validate a flow. Returns an empty list when valid. Unknown extra keys are ignored.
 * @param {unknown} flow
 * @param {{ knownAgents?: string[] }} [opts] when given, every referenced agent must be in it
 * @returns {FlowError[]}
 */
export function validateFlow(flow, opts = {}) {
  /** @type {FlowError[]} */
  const errors = [];
  const err = (p, message) => errors.push({ path: p, message });
  const known = opts.knownAgents ? new Set(opts.knownAgents) : null;

  const checkId = (value, p, what) => {
    if (typeof value !== 'string' || !ID_RE.test(value)) {
      err(p, `${what} must match ${ID_RE} (got ${JSON.stringify(value)})`);
      return false;
    }
    return true;
  };
  const checkCond = (value, p, what) => {
    if (value !== undefined && (typeof value !== 'string' || !COND_RE.test(value))) {
      err(p, `${what} must match ${COND_RE} (got ${JSON.stringify(value)})`);
    }
  };
  const checkGate = (value, p) => {
    if (value !== undefined && typeof value !== 'boolean') err(p, 'gate must be true or false');
  };
  const checkRef = (ref, p) => {
    let id;
    if (typeof ref === 'string') id = ref;
    else if (isObj(ref)) {
      id = ref.id;
      checkCond(ref.when, `${p}.when`, 'when');
    } else {
      err(p, 'an agent reference must be an id string or { id, when? }');
      return;
    }
    if (checkId(id, typeof ref === 'string' ? p : `${p}.id`, 'agent id') && known && !known.has(id)) {
      err(typeof ref === 'string' ? p : `${p}.id`, `unknown agent "${id}"`);
    }
  };
  const checkRefList = (list, p) => {
    if (!Array.isArray(list)) return err(p, 'must be a list');
    if (list.length === 0) err(p, 'must not be empty');
    list.forEach((r, i) => checkRef(r, `${p}[${i}]`));
  };

  if (!isObj(flow)) {
    err('$', 'flow must be an object');
    return errors;
  }
  if (flow.v !== 1) err('$.v', 'v must be 1');
  if (!Array.isArray(flow.phases)) {
    err('$.phases', 'phases must be a list');
    return errors;
  }

  const phaseIds = new Set();
  flow.phases.forEach((phase, pi) => {
    const pp = `$.phases[${pi}]`;
    if (!isObj(phase)) return err(pp, 'a phase must be an object');
    if (checkId(phase.id, `${pp}.id`, 'phase id')) {
      if (phaseIds.has(phase.id)) err(`${pp}.id`, `duplicate phase id "${phase.id}"`);
      phaseIds.add(phase.id);
    }
    if (phase.title !== undefined && typeof phase.title !== 'string') err(`${pp}.title`, 'title must be a string');
    checkGate(phase.gate, `${pp}.gate`);
    checkCond(phase.skip_when, `${pp}.skip_when`, 'skip_when');

    const hasAgents = phase.agents !== undefined;
    const hasSteps = phase.steps !== undefined;
    if (hasAgents && hasSteps) err(pp, 'a phase must have either agents or steps, not both');
    else if (!hasAgents && !hasSteps) err(pp, 'a phase must have agents or steps');
    if (hasAgents && !hasSteps) checkRefList(phase.agents, `${pp}.agents`);
    if (hasSteps && !hasAgents) validateSteps(phase.steps, `${pp}.steps`);
    if (phase.links !== undefined) validateLinks(phase.links, `${pp}.links`);
  });

  // A link [from, to] says: in this mode, from may call to. The orchestrator may always call anyone, so it
  // is never an end of a link.
  function validateLinks(links, lp) {
    if (!Array.isArray(links)) return err(lp, 'links must be a list of [from, to] pairs');
    const seen = new Set();
    links.forEach((link, li) => {
      const p = `${lp}[${li}]`;
      if (!Array.isArray(link) || link.length !== 2) return err(p, 'a link must be a pair [from, to] of agent ids');
      let good = true;
      link.forEach((id, k) => {
        const ep = `${p}[${k}]`;
        if (!checkId(id, ep, 'agent id')) good = false;
        else if (id === ORCHESTRATOR) {
          err(ep, 'the orchestrator may always call anyone and needs no link');
          good = false;
        } else if (known && !known.has(id)) {
          err(ep, `unknown agent "${id}"`);
          good = false;
        }
      });
      if (!good) return;
      if (link[0] === link[1]) return err(p, `an agent cannot be linked to itself ("${link[0]}")`);
      const key = `${link[0]}>${link[1]}`;
      if (seen.has(key)) err(p, `duplicate link ${link[0]} -> ${link[1]}`);
      seen.add(key);
    });
  }

  function validateSteps(steps, sp) {
    if (!Array.isArray(steps)) return err(sp, 'steps must be a list');
    if (steps.length === 0) err(sp, 'steps must not be empty');
    const ids = new Map();
    steps.forEach((step, si) => {
      const p = `${sp}[${si}]`;
      if (!isObj(step)) return err(p, 'a step must be an object');
      if (checkId(step.id, `${p}.id`, 'step id')) {
        if (ids.has(step.id)) err(`${p}.id`, `duplicate step id "${step.id}" in this phase`);
        ids.set(step.id, si);
      }
      checkGate(step.gate, `${p}.gate`);
      const hasAgent = step.agent !== undefined;
      const hasAgents = step.agents !== undefined;
      if (hasAgent && hasAgents) err(p, 'a step must have either agent or agents, not both');
      else if (!hasAgent && !hasAgents) err(p, 'a step must have agent or agents');
      if (hasAgent && !hasAgents) checkRef(step.agent, `${p}.agent`);
      if (hasAgents && !hasAgent) checkRefList(step.agents, `${p}.agents`);
      if (step.after !== undefined && !Array.isArray(step.after)) err(`${p}.after`, 'after must be a list of step ids');
    });
    // Resolve `after` references, then look for cycles (depth-first, three colours).
    /** @type {Map<string, string[]>} */
    const deps = new Map();
    steps.forEach((step, si) => {
      if (!isObj(step) || !Array.isArray(step.after) || typeof step.id !== 'string') return;
      const good = [];
      step.after.forEach((a, ai) => {
        const p = `${sp}[${si}].after[${ai}]`;
        if (typeof a !== 'string' || !ids.has(a)) err(p, `after refers to unknown step ${JSON.stringify(a)} in this phase`);
        else good.push(a);
      });
      deps.set(step.id, good);
    });
    const colour = new Map();
    const visit = (id, trail) => {
      if (colour.get(id) === 2) return;
      if (colour.get(id) === 1) {
        const cycle = [...trail.slice(trail.indexOf(id)), id].join(' -> ');
        err(`${sp}[${ids.get(id)}].after`, `dependency cycle: ${cycle}`);
        return;
      }
      colour.set(id, 1);
      for (const d of deps.get(id) ?? []) visit(d, [...trail, id]);
      colour.set(id, 2);
    };
    for (const id of deps.keys()) visit(id, []);
  }
  return errors;
}

/** @param {FlowError[]} errors */
export function formatErrors(errors) {
  return errors.map((e) => `${e.path}: ${e.message}`).join('\n');
}

/**
 * Load <dir>/flow.json and validate it.
 * @param {string} dir
 * @param {{ knownAgents?: string[] }} [opts]
 * @returns {{ flow: Flow | null, errors: FlowError[] }}
 */
export function loadFlow(dir, opts = {}) {
  let text;
  try {
    text = fs.readFileSync(path.join(dir, FLOW_FILE), 'utf8');
  } catch (e) {
    return { flow: null, errors: [{ path: '$', message: `cannot read ${FLOW_FILE}: ${e.code ?? e.message}` }] };
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    return { flow: null, errors: [{ path: '$', message: `invalid JSON: ${e.message}` }] };
  }
  const errors = validateFlow(data, opts);
  return { flow: errors.length ? null : data, errors };
}

/**
 * Validate and write <dir>/flow.json atomically. When invalid nothing is written.
 * @param {string} dir
 * @param {unknown} flow
 * @param {{ knownAgents?: string[] }} [opts]
 * @returns {{ ok: boolean, errors: FlowError[] }}
 */
export function saveFlow(dir, flow, opts = {}) {
  const errors = validateFlow(flow, opts);
  if (errors.length) return { ok: false, errors };
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, FLOW_FILE);
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(flow, null, 2)}\n`);
  fs.renameSync(tmp, target);
  return { ok: true, errors: [] };
}

/**
 * Agent ids referenced by a (valid) flow, in order of first appearance.
 * @param {Flow} flow
 * @returns {string[]}
 */
export function referencedAgents(flow) {
  const out = new Set();
  const add = (r) => out.add(typeof r === 'string' ? r : r.id);
  for (const ph of flow.phases) {
    (ph.agents ?? []).forEach(add);
    for (const st of ph.steps ?? []) {
      if (st.agent !== undefined) add(st.agent);
      (st.agents ?? []).forEach(add);
    }
  }
  return [...out];
}

/**
 * The links of one mode: [from, to] pairs. A mode without links has none.
 * @param {Flow | null | undefined} flow
 * @param {string} phaseId
 * @returns {Link[] | null} null when the flow has no such mode
 */
export function linksOf(flow, phaseId) {
  const phase = flow?.phases?.find?.((p) => p?.id === phaseId);
  if (!phase) return null;
  return Array.isArray(phase.links) ? phase.links : [];
}

/**
 * Whether `from` may call `to` in a mode. The orchestrator may always call anyone.
 * @param {Flow | null | undefined} flow
 * @param {string} phaseId
 * @param {string} from
 * @param {string} to
 */
export function mayCall(flow, phaseId, from, to) {
  if (from === ORCHESTRATOR) return true;
  return (linksOf(flow, phaseId) ?? []).some((l) => l[0] === from && l[1] === to);
}
