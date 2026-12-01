// Lineage: pairs each SubagentStart with the delegation (PreToolUse of Agent) that caused it.
//
// SubagentStart carries only agent_id and agent_type, so the first pairing is a guess: the oldest pending
// delegation of the same type. The exact links arrive later (measured in real sessions):
//  - PostToolUse of the delegation: tool_response.agentId <-> tool_use_id;
//  - the <task-notification> prompt: <task-id> (the agent id) <-> <tool-use-id>.
// link() applies such an exact link and repairs a wrong guess, swapping with the agent that took the delegation.

/**
 * @typedef {object} Delegation
 * @property {string} session_id
 * @property {string|null} parent_id        agent_id of the delegating instance, null for the orchestrator
 * @property {string|null} parent_type
 * @property {string} subagent_type
 * @property {string|null} tool_use_id
 * @property {number} ts                    epoch ms
 *
 * @typedef {object} PairQuery
 * @property {string} session_id
 * @property {string} agent_type
 * @property {string} [tool_use_id]         preferred when the payload carries one
 * @property {string} [agent_id]            lets a link that arrived before the start win
 *
 * @typedef {object} LinkResult
 * @property {boolean} linked
 * @property {{ agent_id: string, parent_id: string|null, tool_use_id: string|null }[]} changed  agents whose parent changed
 */

/** A delegation that never produced a SubagentStart (denied later, failed) is forgotten after this long. */
export const DEFAULT_TTL_MS = 60 * 60 * 1000;

export class Lineage {
  /** @param {{ ttlMs?: number }} [opts] */
  constructor(opts = {}) {
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    /** @type {Delegation[]} oldest first */
    this.queue = [];
    /** @type {Map<string, Delegation>} agent_id -> the delegation that started it */
    this.parents = new Map();
    /** @type {Map<string, string>} agent_id -> tool_use_id, learnt before the agent's SubagentStart */
    this.early = new Map();
  }

  /**
   * Queue a delegation. Also drops expired ones.
   * @param {Delegation} d
   */
  enqueue(d) {
    this.queue = this.queue.filter((x) => d.ts - x.ts <= this.ttlMs);
    this.queue.push({ ...d, tool_use_id: d.tool_use_id ?? null });
  }

  /**
   * Which pending delegation would a SubagentStart pair with? Read-only.
   * Order: a link already learnt for this agent id, a tool_use_id on the query, then the oldest pending
   * delegation of the same type in the same session (the fallback while no exact link has arrived).
   * @param {PairQuery} q
   * @returns {Delegation | null}
   */
  findMatch(q) {
    const known = q.agent_id ? this.parents.get(q.agent_id) : undefined;
    if (known) return known;
    const same = this.queue.filter((d) => d.session_id === q.session_id && d.subagent_type === q.agent_type);
    const learnt = q.agent_id ? this.early.get(q.agent_id) : undefined;
    for (const id of [learnt, q.tool_use_id]) {
      if (!id) continue;
      const exact = this.queue.find((d) => d.session_id === q.session_id && d.tool_use_id === id);
      if (exact) return exact;
    }
    return same[0] ?? null;
  }

  /**
   * Pair an instance with its delegation and remove that delegation from the queue.
   * @param {PairQuery & { agent_id: string }} q
   * @returns {Delegation | null}
   */
  pair(q) {
    const d = this.findMatch(q);
    if (!d) return null;
    if (q.agent_id && this.parents.get(q.agent_id) === d) return d; // an exact link got there first
    this.queue = this.queue.filter((x) => x !== d);
    if (q.agent_id) {
      this.parents.set(q.agent_id, d);
      this.early.delete(q.agent_id);
    }
    return d;
  }

  /**
   * Apply an exact link "agent_id was started by the delegation tool_use_id". Idempotent.
   * If the delegation is pending, the agent takes it. If another agent already took it by the FIFO guess, the
   * two swap (the agent gives back whatever it had); if the agent had nothing, the other agent is unpaired.
   * If the delegation is unknown (agent not started yet), the link is remembered for the SubagentStart.
   * @param {{ session_id: string, agent_id: string, tool_use_id: string }} q
   * @returns {LinkResult}
   */
  link(q) {
    /** @type {LinkResult} */
    const out = { linked: false, changed: [] };
    if (!q.agent_id || !q.tool_use_id) return out;
    const mine = this.parents.get(q.agent_id);
    if (mine?.tool_use_id === q.tool_use_id) return { linked: true, changed: [] };

    const queued = this.queue.find((d) => d.session_id === q.session_id && d.tool_use_id === q.tool_use_id);
    if (queued) {
      this.queue = this.queue.filter((x) => x !== queued);
      this.parents.set(q.agent_id, queued);
      if (mine) this.#requeue(mine);
      out.linked = true;
      out.changed.push({ agent_id: q.agent_id, parent_id: queued.parent_id, tool_use_id: queued.tool_use_id });
      return out;
    }

    let holder = null;
    for (const [agentId, d] of this.parents) {
      if (d.session_id === q.session_id && d.tool_use_id === q.tool_use_id && agentId !== q.agent_id) holder = agentId;
    }
    if (holder) {
      const d = this.parents.get(holder);
      this.parents.set(q.agent_id, d);
      out.linked = true;
      out.changed.push({ agent_id: q.agent_id, parent_id: d.parent_id, tool_use_id: d.tool_use_id });
      if (mine) {
        this.parents.set(holder, mine);
        out.changed.push({ agent_id: holder, parent_id: mine.parent_id, tool_use_id: mine.tool_use_id });
      } else {
        this.parents.delete(holder);
        out.changed.push({ agent_id: holder, parent_id: null, tool_use_id: null });
      }
      return out;
    }

    if (!mine) this.early.set(q.agent_id, q.tool_use_id);
    return out;
  }

  /** A delegation given back by a swap goes to the front of the queue so the next start can take it. */
  #requeue(d) {
    this.queue.unshift(d);
  }

  /**
   * Delegating instance of an instance, or null (orchestrator parent, or unknown).
   * @param {string} agentId
   * @returns {string | null}
   */
  parentOf(agentId) {
    return this.parents.get(agentId)?.parent_id ?? null;
  }

  /**
   * The delegation's tool_use_id for an instance, or null.
   * @param {string} agentId
   * @returns {string | null}
   */
  toolUseOf(agentId) {
    return this.parents.get(agentId)?.tool_use_id ?? null;
  }

  /** @param {string} [sessionId] @returns {Delegation[]} */
  pending(sessionId) {
    return this.queue.filter((d) => !sessionId || d.session_id === sessionId);
  }
}
