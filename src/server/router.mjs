// The hook router: (event name, payload, ctx) -> { response, effects, hold? }.
//
// route() is pure. It performs no I/O, starts no timers and never reads the clock: the time is
// ctx.now and every piece of state is read through ctx. It never throws; any internal error degrades
// to { response: {}, effects: [] }, because hooks must never block on error.
//
// The caller (the HTTP layer) runs route() and then applyEffects() synchronously, in the same tick,
// so two hook calls can never both see the same message as undelivered.

import { DISPLAY_NAME, NAME } from '../name.mjs';
import { AGENT_OFF_DENY_REASON } from './disabled.mjs';
import { delegationAllowed, NOT_LINKED_DENY_REASON } from './links.mjs';
import { checkTool, normalizeProjectPath } from './guard.mjs';
import { formatMessages, formatStopReason, MAX_CONSECUTIVE_BLOCKS } from './inbox.mjs';
import { PAUSE_DENY_REASON, PAUSE_TIMEOUT_MS } from './pause.mjs';

/**
 * ctx: the live stores plus the clock. Only their read methods are used by route().
 * @typedef {object} RouterCtx
 * @property {number} now                       epoch ms
 * @property {import('./sessions.mjs').SessionRegistry} sessions   isAttached, get
 * @property {import('./inbox.mjs').Inbox} inbox                   pendingFor, stopState
 * @property {import('./pause.mjs').PauseRegistry} pause           isPaused
 * @property {import('./powers.mjs').PowersCatalog} powers         check, directive
 * @property {import('./disabled.mjs').DisabledAgents} disabled     has
 * @property {import('./links.mjs').FlowSource} flow                 get (the current flow.json, or null)
 * @property {import('./lineage.mjs').Lineage} lineage             findMatch, parentOf
 * @property {import('./gates.mjs').Gates} gates                   list
 * Any member may be missing; a missing store behaves as empty.
 *
 * Effects are plain data. The HTTP layer executes them with applyEffects().
 * @typedef {{ type: 'event', event: import('./events.mjs').EventInput }
 *   | { type: 'see_session', session_id: string, cwd?: string, ts: number }
 *   | { type: 'attach_session', session_id: string }
 *   | { type: 'deliver', recipient: import('./inbox.mjs').Recipient, message_ids: string[] }
 *   | { type: 'record_block', recipient: import('./inbox.mjs').Recipient, message_ids: string[] }
 *   | { type: 'reset_blocks', recipient: import('./inbox.mjs').Recipient }
 *   | { type: 'queue_delegation', delegation: import('./lineage.mjs').Delegation }
 *   | { type: 'pair_delegation', session_id: string, agent_id: string, agent_type: string, tool_use_id?: string }
 *   | { type: 'link_delegation', session_id: string, agent_id: string, tool_use_id: string, agent_type?: string }
 *   | { type: 'warn', session_id: string, agent_id?: string, message: string }} Effect
 *
 * A held PreToolUse: the HTTP layer waits on pause.wait(recipient, deadline - ctx.now), then answers
 * with onResume or onTimeout (running that branch's effects).
 * @typedef {object} Hold
 * @property {import('./inbox.mjs').Recipient} recipient
 * @property {number} deadline                  epoch ms
 * @property {{ response: object, effects: Effect[] }} onResume
 * @property {{ response: object, effects: Effect[] }} onTimeout
 *
 * @typedef {{ response: object, effects: Effect[], hold?: Hold }} RouteResult
 */

const FIELD_SECTIONS = '## Result, ## Files changed, ## Open issues, ## Needs powers, ## Suggestions';
const DELEGATION_TOOLS = ['Agent', 'Task'];

/** @param {unknown} x @returns {x is Record<string, any>} */
const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
/** @param {unknown} x @returns {string | undefined} */
const str = (x) => (typeof x === 'string' && x !== '' ? x : undefined);

/** @param {string} s @param {number} n */
function clip(s, n) {
  const one = String(s ?? '').replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}

/**
 * Short, human-readable summary of a tool call: "Edit src/app/page.tsx", "Bash npm test".
 * @param {string} toolName
 * @param {any} input
 * @param {string} [cwd]
 * @returns {string}
 */
export function summariseTool(toolName, input, cwd) {
  const i = isObj(input) ? input : {};
  const rel = (p) => {
    const n = typeof p === 'string' ? normalizeRaw(p, cwd) : '';
    return n;
  };
  let detail;
  switch (toolName) {
    case 'Bash':
      detail = str(i.command);
      break;
    case 'Edit':
    case 'Write':
    case 'Read':
    case 'NotebookEdit':
      detail = rel(i.file_path ?? i.notebook_path);
      break;
    case 'Grep':
    case 'Glob':
      detail = str(i.pattern);
      break;
    case 'WebFetch':
      detail = str(i.url);
      break;
    case 'WebSearch':
      detail = str(i.query);
      break;
    case 'Agent':
    case 'Task':
      detail = str(i.subagent_type);
      break;
    default:
  }
  return clip(detail ? `${toolName} ${detail}` : String(toolName ?? 'tool'), 160);
}

/** Display path: project-relative when under cwd, otherwise as given (slashes unified). */
function normalizeRaw(p, cwd) {
  const n = normalizeProjectPath(p, cwd);
  // normalizeProjectPath lower-cases for matching; for display strip the cwd prefix from the original.
  if (n === null) return p.replace(/\\/g, '/');
  const flat = p.replace(/\\/g, '/');
  return flat.length >= n.length ? flat.slice(flat.length - n.length) : n;
}

const MAX_INPUT_VALUE = 2000;
const MAX_INPUT_TOTAL = 8000;

/**
 * The tool input as kept in the event: strings clipped (newlines kept), nested values as clipped JSON,
 * and a hard cap on the whole object so one huge Write cannot bloat events.jsonl.
 * @param {unknown} input
 */
export function boundedInput(input) {
  if (!isObj(input)) return {};
  const out = {};
  const clipValue = (t) => (t.length > MAX_INPUT_VALUE ? `${t.slice(0, MAX_INPUT_VALUE)}…` : t);
  for (const [k, v] of Object.entries(input)) {
    if (typeof v === 'number' || typeof v === 'boolean' || v === null) out[k.slice(0, 100)] = v;
    else out[k.slice(0, 100)] = clipValue(typeof v === 'string' ? v : JSON.stringify(v) ?? '');
  }
  const json = JSON.stringify(out);
  return json.length > MAX_INPUT_TOTAL ? { truncated: `${json.slice(0, MAX_INPUT_TOTAL - 200)}…` } : out;
}

/** Statuses of a background task that mean it is over; anything else (or none) counts as in flight. */
const TASK_DONE = new Set(['completed', 'complete', 'done', 'failed', 'error', 'killed', 'stopped', 'cancelled', 'canceled']);

/**
 * The background tasks of a Stop payload that are still in flight. Tolerates a missing or odd list.
 * @param {any} p
 * @param {string} [exceptId] a task to ignore (the agent that is stopping)
 * @returns {Record<string, any>[]}
 */
function tasksInFlight(p, exceptId) {
  const list = Array.isArray(p.background_tasks) ? p.background_tasks : [];
  return list.filter((t) => isObj(t) && !(exceptId && t.id === exceptId) && !TASK_DONE.has(String(t.status ?? '').toLowerCase()));
}

/** Pull one tag out of a <task-notification> prompt. */
const tag = (text, name) => text.match(new RegExp(String.raw`<${name}>\s*([^<]*?)\s*</${name}>`))?.[1] || undefined;

/** @param {string} reason */
function denyResponse(reason) {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
}

/** @param {string} eventName @param {string} text */
function contextResponse(eventName, text) {
  return { hookSpecificOutput: { hookEventName: eventName, additionalContext: text } };
}

/**
 * Route one hook event.
 * @param {string} eventName  hook_event_name (falls back to payload.hook_event_name)
 * @param {unknown} payload   the hook's JSON input; every field may be missing
 * @param {RouterCtx} ctx
 * @returns {RouteResult}
 */
export function route(eventName, payload, ctx) {
  try {
    const result = routeInner(eventName, payload, ctx);
    return { ...result, response: isObj(result.response) ? result.response : {} };
  } catch {
    return { response: {}, effects: [] };
  }
}

/** @returns {RouteResult} */
function routeInner(eventName, payload, ctx) {
  if (!isObj(payload) || !isObj(ctx)) return { response: {}, effects: [] };
  const p = payload;
  const name = str(eventName) ?? str(p.hook_event_name);
  const sessionId = str(p.session_id);
  if (!name || !sessionId) return { response: {}, effects: [] };

  const agentId = str(p.agent_id);
  // An agent_id with an empty agent_type is one of Claude Code's internal agents: ignore it.
  if (p.agent_id !== undefined && p.agent_id !== null && p.agent_type === '') return { response: {}, effects: [] };
  const agentType = str(p.agent_type);
  const now = Number.isFinite(ctx.now) ? ctx.now : 0;
  const cwd = str(p.cwd);

  /** @type {Effect[]} */
  const effects = [];
  let attached = ctx.sessions?.isAttached?.(sessionId) === true;

  if (!attached) {
    const prompt = typeof p.prompt === 'string' ? p.prompt : '';
    if (name === 'UserPromptSubmit' && !agentId && startsWithAntfarmCommand(prompt)) {
      effects.push({ type: 'see_session', session_id: sessionId, cwd, ts: now }, { type: 'attach_session', session_id: sessionId });
      attached = true;
      effects.push(ev(ctx, p, { kind: 'session', summary: 'Session attached', data: { action: 'attach', via: 'prompt' } }, undefined));
    } else {
      return { response: {}, effects: [{ type: 'see_session', session_id: sessionId, cwd, ts: now }] };
    }
  }

  const recipient = agentId ? { session_id: sessionId, agent_id: agentId, agent_type: agentType } : { session_id: sessionId };
  const h = { name, p, ctx, effects, sessionId, agentId, agentType, cwd, now, recipient };

  switch (name) {
    case 'SessionStart':
      return onSessionStart(h);
    case 'UserPromptSubmit':
      return onUserPrompt(h);
    case 'SubagentStart':
      return onSubagentStart(h);
    case 'PreToolUse':
      return onPreToolUse(h);
    case 'PostToolUse':
      return onPostToolUse(h);
    case 'PostToolBatch':
      return deliverContext(h, 'PostToolBatch');
    case 'Stop':
    case 'SubagentStop':
      return onStop(h);
    case 'PermissionRequest':
    case 'Notification': {
      const what = name === 'PermissionRequest' ? `permission for ${str(p.tool_name) ?? 'a tool'}` : clip(str(p.message) ?? 'a notification', 120);
      effects.push(ev(ctx, p, { kind: 'permission_wait', summary: `Waiting for the human: ${what}`, data: { hook: name } }, h));
      return { response: {}, effects };
    }
    case 'PreCompact':
    case 'PostCompact':
      effects.push(ev(ctx, p, { kind: 'compact', summary: name === 'PreCompact' ? 'Compaction starting' : 'Compaction finished', data: { hook: name, trigger: str(p.trigger) } }, h));
      return { response: {}, effects };
    default:
      return { response: {}, effects };
  }
}

/** The product command or the command with arguments, but not "<name>:init" and not a longer word. */
function startsWithAntfarmCommand(prompt) {
  const name = prompt.trimStart().match(/^\/([^\s]*)/)?.[1];
  return name !== undefined && name === NAME;
}

/**
 * Build an event effect with the common fields filled in.
 * @param {RouterCtx} ctx @param {Record<string, any>} p
 * @param {Partial<import('./events.mjs').EventInput>} fields
 * @param {{ agentId?: string, agentType?: string, sessionId: string } | undefined} h
 * @returns {Effect}
 */
function ev(ctx, p, fields, h) {
  const sessionId = str(p.session_id);
  const agentId = str(p.agent_id);
  const agentType = str(p.agent_type);
  /** @type {any} */
  const event = {
    ts: new Date(Number.isFinite(ctx.now) ? ctx.now : 0).toISOString(),
    session_id: sessionId,
    agent_id: agentId,
    agent_type: agentType,
    parent_id: agentId ? ctx.lineage?.parentOf?.(agentId) ?? undefined : undefined,
    phase: sessionId ? ctx.sessions?.get?.(sessionId)?.phase ?? undefined : undefined,
    ...fields,
  };
  for (const k of Object.keys(event)) if (event[k] === undefined || event[k] === null) delete event[k];
  return { type: 'event', event };
}

/** Pending messages for the caller, as delivery effects plus the injected text. */
function takePending(h, kind) {
  const pending = h.ctx.inbox?.pendingFor?.(h.recipient) ?? [];
  if (pending.length === 0) return null;
  const ids = pending.map((m) => m.id);
  h.effects.push(
    { type: 'deliver', recipient: h.recipient, message_ids: ids },
    ev(h.ctx, h.p, { kind: 'message_delivered', summary: `Delivered ${ids.length} message${ids.length > 1 ? 's' : ''} (${kind})`, data: { message_ids: ids, via: kind } }, h),
  );
  return { text: formatMessages(pending), ids };
}

function deliverContext(h, hookName) {
  const taken = takePending(h, hookName);
  return { response: taken ? contextResponse(hookName, taken.text) : {}, effects: h.effects };
}

function onSessionStart(h) {
  const source = str(h.p.source);
  h.effects.push(ev(h.ctx, h.p, { kind: 'session', summary: `Session started (${source ?? 'unknown'})`, data: { action: 'start', source, model: str(h.p.model) } }, h));
  if (!['resume', 'compact', 'clear'].includes(source ?? '')) return { response: {}, effects: h.effects };

  const info = h.ctx.sessions?.get?.(h.sessionId);
  const lines = [`${DISPLAY_NAME} state restored after ${source}.`, `Phase: ${info?.phase ?? 'not set'}.`];
  if (info?.step) lines.push(`Step: ${info.step}.`);
  const open = h.ctx.gates?.list?.({ status: 'open', session_id: h.sessionId }) ?? [];
  const gates = open.filter((i) => i.kind === 'gate');
  const questions = open.filter((i) => i.kind === 'question');
  lines.push(gates.length ? `Open gates: ${gates.map((g) => `${g.id} (${clip(g.title, 60)})`).join('; ')}.` : 'Open gates: none.');
  lines.push(questions.length ? `Open questions: ${questions.map((q) => `${q.id} (${clip(q.text ?? q.title, 60)})`).join('; ')}.` : 'Open questions: none.');
  const taken = takePending(h, 'SessionStart');
  if (taken) lines.push('Undelivered messages from the human:', taken.text);
  return { response: contextResponse('SessionStart', lines.join('\n')), effects: h.effects };
}

function onUserPrompt(h) {
  const prompt = typeof h.p.prompt === 'string' ? h.p.prompt : '';
  const origin = /^\s*<task-notification/i.test(prompt) ? 'background_agent' : /^\s*<scheduled-task|^\s*\[scheduled task/i.test(prompt) ? 'scheduled' : 'human';
  const data = { origin, length: prompt.length };
  if (origin === 'background_agent') {
    // The notification names the agent and the delegation call: an exact link for the lineage.
    const taskId = tag(prompt, 'task-id');
    const toolUseId = tag(prompt, 'tool-use-id');
    if (taskId) data.task_id = taskId;
    if (toolUseId) data.tool_use_id = toolUseId;
    const status = tag(prompt, 'status');
    if (status) data.status = status;
    if (taskId && toolUseId) h.effects.push({ type: 'link_delegation', session_id: h.sessionId, agent_id: taskId, tool_use_id: toolUseId });
  }
  h.effects.push(ev(h.ctx, h.p, { kind: 'prompt', summary: clip(prompt, 160), data }, h));
  h.effects.push({ type: 'reset_blocks', recipient: h.recipient });
  return deliverContext(h, 'UserPromptSubmit');
}

function onSubagentStart(h) {
  const { p, ctx } = h;
  if (!h.agentId) return { response: {}, effects: h.effects };
  const query = { session_id: h.sessionId, agent_type: h.agentType ?? '', agent_id: h.agentId, tool_use_id: str(p.tool_use_id) };
  const parent = ctx.lineage?.findMatch?.(query) ?? null;
  h.effects.push({ type: 'pair_delegation', session_id: h.sessionId, agent_id: h.agentId, agent_type: h.agentType ?? '', ...(query.tool_use_id ? { tool_use_id: query.tool_use_id } : {}) });
  const e = ev(ctx, p, { kind: 'agent_start', summary: `${h.agentType ?? 'agent'} started`, data: { tool_use_id: parent?.tool_use_id ?? undefined } }, h);
  if (parent?.parent_id) e.event.parent_id = parent.parent_id;
  h.effects.push(e);

  const lines = [];
  const directive = h.agentType ? ctx.powers?.directive?.(h.agentType) : undefined;
  if (directive) lines.push(`Directive from the human for you: ${directive}`);
  const phase = ctx.sessions?.get?.(h.sessionId)?.phase;
  lines.push(`Current phase: ${phase ?? 'not set'}.`);
  lines.push(`End your final response with these sections: ${FIELD_SECTIONS}.`);
  return { response: contextResponse('SubagentStart', lines.join('\n')), effects: h.effects };
}

function onPreToolUse(h) {
  const { p, ctx } = h;
  const tool = str(p.tool_name) ?? '';
  const input = isObj(p.tool_input) ? p.tool_input : {};
  const toolEvent = () => ev(ctx, p, { kind: 'tool', summary: summariseTool(tool, input, h.cwd), data: { tool_name: tool, tool_use_id: str(p.tool_use_id), tool_input: boundedInput(input) } }, h);
  const denied = (reason, by) => {
    h.effects.push(ev(ctx, p, { kind: 'denied', summary: `Denied ${summariseTool(tool, input, h.cwd)}`, data: { tool_name: tool, tool_use_id: str(p.tool_use_id), by, reason } }, h));
    return { response: denyResponse(reason), effects: h.effects };
  };

  // 1. Pause: hold the answer.
  const paused = ctx.pause?.isPaused?.(h.recipient);
  if (paused) {
    h.effects.push(ev(ctx, p, { kind: 'paused', summary: `Held ${summariseTool(tool, input, h.cwd)}`, data: { tool_name: tool, since: paused.since } }, h));
    const deadline = h.now + PAUSE_TIMEOUT_MS;
    return {
      response: {},
      effects: h.effects,
      hold: {
        recipient: h.recipient,
        deadline,
        onResume: { response: {}, effects: [ev(ctx, p, { kind: 'resumed', summary: 'Resumed' }, h), toolEvent()] },
        onTimeout: {
          response: denyResponse(PAUSE_DENY_REASON),
          effects: [ev(ctx, p, { kind: 'denied', summary: `Denied ${summariseTool(tool, input, h.cwd)} (pause timed out)`, data: { tool_name: tool, by: 'pause', reason: PAUSE_DENY_REASON } }, h)],
        },
      },
    };
  }

  // 2. Live powers (subagents only).
  if (h.agentType && tool) {
    const verdict = ctx.powers?.check?.(h.agentType, tool);
    if (verdict && verdict.allowed === false) return denied(verdict.reason ?? 'This tool was removed by the human.', 'powers');
  }

  // 3. Protected files.
  const reason = checkTool(tool, input, { cwd: h.cwd, agent_type: h.agentType });
  if (reason) return denied(reason, 'guard');

  // 4. Delegation. A delegation to an agent the human switched off is refused before it is queued.
  if (DELEGATION_TOOLS.includes(tool)) {
    const sub = str(input.subagent_type) ?? 'general-purpose';
    if (ctx.disabled?.has?.(sub)) return denied(AGENT_OFF_DENY_REASON, 'disabled');
    // A delegation from inside a subagent needs a link from the caller to the target in the session's mode.
    // The orchestrator (no agent_id) is never held to links.
    if (h.agentId && h.agentType && !delegationAllowed(ctx.flow, ctx.sessions?.get?.(h.sessionId)?.phase, h.agentType, sub)) {
      return denied(NOT_LINKED_DENY_REASON(sub), 'links');
    }
    h.effects.push({
      type: 'queue_delegation',
      delegation: { session_id: h.sessionId, parent_id: h.agentId ?? null, parent_type: h.agentType ?? null, subagent_type: sub, tool_use_id: str(p.tool_use_id) ?? null, ts: h.now },
    });
    h.effects.push(
      ev(ctx, p, { kind: 'delegation', summary: clip(`${h.agentType ?? 'orchestrator'} -> ${sub}: ${str(input.description) ?? ''}`, 160), data: { subagent_type: sub, description: str(input.description), tool_use_id: str(p.tool_use_id), prompt: clip(str(input.prompt) ?? '', 500) } }, h),
    );
  }

  // 5. Record the tool.
  h.effects.push(toolEvent());
  return { response: {}, effects: h.effects };
}

function onPostToolUse(h) {
  const { p, ctx } = h;
  const tool = str(p.tool_name) ?? '';
  const resp = p.tool_response;
  const text = typeof resp === 'string' ? resp : resp === undefined ? '' : JSON.stringify(resp) ?? '';
  const dur = Number.isFinite(p.duration_ms) ? p.duration_ms : undefined;
  const data = { tool_name: tool, tool_use_id: str(p.tool_use_id), duration_ms: dur, result: clip(text, 300) };
  let verb = 'done';
  if (DELEGATION_TOOLS.includes(tool) && isObj(resp)) {
    // In the background (the default in -p) the call returns at once: it is a launch, not a result.
    const launched = resp.status === 'async_launched' || resp.isAsync === true;
    const childId = str(resp.agentId);
    if (launched) verb = 'launched';
    data.launched = launched;
    if (childId) data.agent_id = childId;
    const toolUseId = str(p.tool_use_id);
    if (childId && toolUseId) h.effects.push({ type: 'link_delegation', session_id: h.sessionId, agent_id: childId, tool_use_id: toolUseId });
  }
  h.effects.push(ev(ctx, p, { kind: 'tool_result', summary: `${tool || 'tool'} ${verb}${dur !== undefined ? ` (${dur} ms)` : ''}`, data }, h));
  return deliverContext(h, 'PostToolUse');
}

function onStop(h) {
  const { p, ctx, name } = h;
  const last = typeof p.last_assistant_message === 'string' ? p.last_assistant_message : '';
  // A subagent that stops is done. The main session's Stop is final only when no background work is in flight:
  // in -p it fires early, while background agents still run, and again after every task notification.
  const inFlight = h.agentId ? [] : tasksInFlight(p);
  const final = inFlight.length === 0;
  const data = { hook: name, final, text: last.slice(0, 4000), agent_transcript_path: str(p.agent_transcript_path), stop_hook_active: p.stop_hook_active === true };
  if (h.agentId) {
    const delegation = ctx.lineage?.toolUseOf?.(h.agentId);
    if (delegation) data.tool_use_id = delegation;
  } else if (!final) {
    data.background_tasks = inFlight.slice(0, 20).map((t) => ({ id: str(t.id), type: str(t.type), status: str(t.status), agent_type: str(t.agent_type), description: clip(str(t.description) ?? '', 120) }));
  }
  const waiting = inFlight.length ? `Waiting for ${inFlight.length} background task${inFlight.length > 1 ? 's' : ''}${last ? `: ${last}` : ''}` : '';
  h.effects.push(ev(ctx, p, { kind: 'response', summary: clip(waiting || last, 160) || 'Stopped', data }, h));
  const pending = ctx.inbox?.pendingFor?.(h.recipient) ?? [];
  const state = ctx.inbox?.stopState?.(h.recipient) ?? { consecutive: 0, blocked: [] };
  const fresh = pending.filter((m) => !state.blocked.includes(m.id));

  if (fresh.length === 0) {
    h.effects.push({ type: 'reset_blocks', recipient: h.recipient });
    return { response: {}, effects: h.effects };
  }
  if (state.consecutive >= MAX_CONSECUTIVE_BLOCKS) {
    h.effects.push(
      { type: 'warn', session_id: h.sessionId, agent_id: h.agentId, message: `Let ${h.agentType ?? 'the orchestrator'} stop with ${fresh.length} undelivered message(s) after ${MAX_CONSECUTIVE_BLOCKS} blocks in a row.` },
      { type: 'reset_blocks', recipient: h.recipient },
    );
    return { response: {}, effects: h.effects };
  }
  // Already continuing because of another hook that we did not cause: do not pile on.
  if (p.stop_hook_active === true && state.consecutive === 0) return { response: {}, effects: h.effects };

  const ids = fresh.map((m) => m.id);
  h.effects.push(
    { type: 'deliver', recipient: h.recipient, message_ids: ids },
    { type: 'record_block', recipient: h.recipient, message_ids: ids },
    ev(ctx, p, { kind: 'message_delivered', summary: `Delivered ${ids.length} message${ids.length > 1 ? 's' : ''} (${name} block)`, data: { message_ids: ids, via: name } }, h),
  );
  return { response: { decision: 'block', reason: formatStopReason(fresh, FIELD_SECTIONS) }, effects: h.effects };
}

/**
 * Execute effects against the live stores. Plain data in, state changes out; the HTTP layer calls this
 * right after route(), in the same tick.
 * @param {{ sessions?: any, inbox?: any, lineage?: any, events?: { append(e: any): any }, onWarn?: (w: Effect) => void }} stores
 * @param {Effect[]} effects
 * @returns {import('./events.mjs').AntEvent[]} the events appended (for SSE)
 */
export function applyEffects(stores, effects) {
  const appended = [];
  for (const e of effects ?? []) {
    try {
      switch (e.type) {
        case 'event': {
          const a = stores.events?.append(e.event);
          if (a) appended.push(a);
          break;
        }
        case 'see_session':
          stores.sessions?.see(e.session_id, { cwd: e.cwd, ts: e.ts });
          break;
        case 'attach_session':
          stores.sessions?.attach(e.session_id);
          break;
        case 'deliver':
          stores.inbox?.markDelivered(e.message_ids, e.recipient);
          break;
        case 'record_block':
          stores.inbox?.recordBlock(e.recipient, e.message_ids);
          break;
        case 'reset_blocks':
          stores.inbox?.resetBlocks(e.recipient);
          break;
        case 'queue_delegation':
          stores.lineage?.enqueue(e.delegation);
          break;
        case 'pair_delegation':
          stores.lineage?.pair(e);
          break;
        case 'link_delegation': {
          const res = stores.lineage?.link(e);
          for (const c of res?.changed ?? []) {
            const a = stores.events?.append({
              session_id: e.session_id,
              agent_id: c.agent_id,
              ...(c.parent_id ? { parent_id: c.parent_id } : {}),
              kind: 'delegation',
              summary: `Pairing confirmed: ${c.parent_id ? `parent ${c.parent_id}` : 'orchestrator'}`,
              data: { action: 'paired', tool_use_id: c.tool_use_id ?? undefined },
            });
            if (a) appended.push(a);
          }
          break;
        }
        case 'warn':
          stores.onWarn?.(e);
          break;
        default:
      }
    } catch {
      // One failing effect must not stop the others.
    }
  }
  return appended;
}
