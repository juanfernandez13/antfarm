// Agent types the human switched off on the panel. In memory; the HTTP layer persists the set in the
// runtime directory (disabled.json) next to the directives. The router reads it through ctx.disabled.

import { DISPLAY_NAME } from '../name.mjs';

export const ORCHESTRATOR_ID = 'orchestrator';

export const AGENT_OFF_DENY_REASON =
  `This agent was switched off by the human on the ${DISPLAY_NAME} panel. Continue without it and say that it was skipped.`;

export class DisabledAgents {
  /** @param {Iterable<string>} [ids] */
  constructor(ids = []) {
    /** @type {Set<string>} */
    this.ids = new Set();
    for (const id of ids) this.set(id, true);
  }

  /** @param {string} id @returns {boolean} */
  has(id) {
    return this.ids.has(id);
  }

  /**
   * Switch an agent type off (true) or on (false). The orchestrator can never be switched off.
   * @param {string} id @param {boolean} off @returns {boolean} whether the set changed
   */
  set(id, off) {
    if (typeof id !== 'string' || !id || id === ORCHESTRATOR_ID) return false;
    const had = this.ids.has(id);
    if (off) this.ids.add(id);
    else this.ids.delete(id);
    return had !== off;
  }

  /** @returns {string[]} */
  list() {
    return [...this.ids].sort();
  }
}
