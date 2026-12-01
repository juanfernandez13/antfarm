// Messages from the human, queued per target, delivered exactly once per recipient.

import { DISPLAY_NAME } from '../name.mjs';

export const MAX_CONSECUTIVE_BLOCKS = 3;

/**
 * A recipient is whoever is calling a hook: the orchestrator (no agent_id) or one instance.
 * @typedef {object} Recipient
 * @property {string} [session_id]
 * @property {string} [agent_id]     absent for the orchestrator
 * @property {string} [agent_type]
 *
 * A target is what the human addressed.
 * @typedef {{ kind: 'instance', agent_id: string } | { kind: 'agent_type', agent_type: string }
 *   | { kind: 'orchestrator' } | { kind: 'all' }} Target
 *
 * @typedef {object} Message
 * @property {string} id
 * @property {number} ts                epoch ms
 * @property {string} text
 * @property {Target} target
 * @property {string} [session_id]      when set, only that session's recipients match
 * @property {string[]} delivered_to    recipient keys
 */

/** Stable key of a recipient. @param {Recipient} r @returns {string} */
export function recipientKey(r) {
  return r.agent_id ? `agent:${r.agent_id}` : `orch:${r.session_id ?? ''}`;
}

/**
 * Does a target address this recipient? Shared by the inbox and by pause.
 * @param {Target} target
 * @param {Recipient} r
 * @returns {boolean}
 */
export function matchesTarget(target, r) {
  switch (target?.kind) {
    case 'all':
      return true;
    case 'orchestrator':
      return !r.agent_id;
    case 'instance':
      return !!r.agent_id && r.agent_id === target.agent_id;
    case 'agent_type':
      return !!r.agent_id && !!r.agent_type && r.agent_type === target.agent_type;
    default:
      return false;
  }
}

const pad = (n) => String(n).padStart(2, '0');

/**
 * Text injected into the agent: one line per message.
 * @param {Message[]} messages
 * @returns {string}
 */
export function formatMessages(messages) {
  return messages
    .map((m) => {
      const d = new Date(m.ts);
      return `[Message from the human via the ${DISPLAY_NAME} panel, ${pad(d.getHours())}:${pad(d.getMinutes())}] ${m.text}`;
    })
    .join('\n');
}

/**
 * The reason of a Stop/SubagentStop block that hands messages over. After a block the reply to the message
 * becomes the agent's final answer, which is what its parent receives, so the agent is told to act on the
 * message and then repeat its complete final report.
 * @param {Message[]} messages
 * @param {string} [sections]  the report sections the agent was asked to end with
 * @returns {string}
 */
export function formatStopReason(messages, sections) {
  const report = sections ? ` (${sections})` : '';
  return [
    formatMessages(messages),
    'Act on the message above. Then end your turn with your COMPLETE final report again, every section you had in it' +
      `${report}, updated if the message changed anything. Your last reply is what the agent that called you receives: ` +
      'do not answer only the message, and do not shorten the report.',
  ].join('\n');
}

export class Inbox {
  constructor() {
    /** @type {Message[]} */
    this.messages = [];
    this.seq = 0;
    /** @type {Map<string, { consecutive: number, blocked: Set<string> }>} */
    this.stops = new Map();
  }

  /**
   * Queue a message.
   * @param {{ text: string, target: Target, session_id?: string, ts: number }} input
   * @returns {Message}
   */
  add(input) {
    this.seq += 1;
    /** @type {Message} */
    const m = {
      id: `msg_${input.ts.toString(36)}_${this.seq.toString(36)}`,
      ts: input.ts,
      text: String(input.text),
      target: input.target,
      delivered_to: [],
    };
    if (input.session_id) m.session_id = input.session_id;
    this.messages.push(m);
    return m;
  }

  /**
   * Is the message still waiting for this recipient? An agent-type message is taken by the first
   * instance that reaches a hook; every other kind is once per recipient.
   * @param {Message} m
   * @param {Recipient} r
   */
  #waiting(m, r) {
    if (m.session_id && r.session_id && m.session_id !== r.session_id) return false;
    if (!matchesTarget(m.target, r)) return false;
    if (m.target.kind === 'agent_type') return m.delivered_to.length === 0;
    return !m.delivered_to.includes(recipientKey(r));
  }

  /**
   * Undelivered messages for a recipient, oldest first. Read-only.
   * @param {Recipient} r
   * @returns {Message[]}
   */
  pendingFor(r) {
    return this.messages.filter((m) => this.#waiting(m, r));
  }

  /**
   * Mark messages delivered to a recipient. Ids already delivered to it are ignored (idempotent).
   * @param {string[]} ids
   * @param {Recipient} r
   * @returns {Message[]} the messages that were actually marked now
   */
  markDelivered(ids, r) {
    const out = [];
    for (const m of this.messages) {
      if (ids.includes(m.id) && this.#waiting(m, r)) {
        m.delivered_to.push(recipientKey(r));
        out.push(m);
      }
    }
    return out;
  }

  /**
   * Number of messages not yet delivered to anyone, optionally for one session.
   * @param {string} [sessionId]
   */
  countPending(sessionId) {
    return this.messages.filter((m) => m.delivered_to.length === 0 && (!sessionId || !m.session_id || m.session_id === sessionId)).length;
  }

  /** @returns {Message[]} */
  list() {
    return this.messages.slice();
  }

  /**
   * Stop-loop bookkeeping for one recipient.
   * @param {Recipient} r
   * @returns {{ consecutive: number, blocked: string[] }}
   */
  stopState(r) {
    const s = this.stops.get(recipientKey(r));
    return { consecutive: s?.consecutive ?? 0, blocked: [...(s?.blocked ?? [])] };
  }

  /**
   * Record a Stop/SubagentStop block that handed over these messages.
   * @param {Recipient} r
   * @param {string[]} ids
   */
  recordBlock(r, ids) {
    const k = recipientKey(r);
    const s = this.stops.get(k) ?? { consecutive: 0, blocked: new Set() };
    s.consecutive += 1;
    for (const id of ids) s.blocked.add(id);
    this.stops.set(k, s);
  }

  /** The recipient stopped for real (or got a new prompt): the run of blocks is over. @param {Recipient} r */
  resetBlocks(r) {
    const s = this.stops.get(recipientKey(r));
    if (s) s.consecutive = 0;
  }
}
