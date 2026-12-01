// Paused targets, and holding a PreToolUse answer until the human resumes.

import { DISPLAY_NAME } from '../name.mjs';
import { matchesTarget } from './inbox.mjs';

/** Claude Code gives up on a hook after about 10 minutes; answer a little before that. */
export const PAUSE_TIMEOUT_MS = 570_000;
export const PAUSE_DENY_REASON =
  `Paused by the human on the ${DISPLAY_NAME} panel. Finish this step with a summary of what you did and wait.`;

/** @typedef {import('./inbox.mjs').Target} Target */
/** @typedef {import('./inbox.mjs').Recipient} Recipient */

/**
 * @typedef {object} PauseEntry
 * @property {Target} target
 * @property {number} since   epoch ms
 */

export class PauseRegistry {
  constructor() {
    /** @type {PauseEntry[]} */
    this.entries = [];
    /** @type {{ recipient: Recipient, resolve: (v: 'resumed'|'timeout') => void }[]} */
    this.waiters = [];
  }

  /**
   * Pause a target (instance, agent type, orchestrator or all). Pausing an agent type pauses every
   * instance of it, including ones that start later.
   * @param {Target} target
   * @param {number} since
   */
  pause(target, since) {
    if (!this.entries.some((e) => sameTarget(e.target, target))) this.entries.push({ target, since });
  }

  /**
   * Resume a target and release the PreToolUse calls held for it.
   * @param {Target} target
   * @returns {boolean} whether it was paused
   */
  resume(target) {
    const had = this.entries.length;
    this.entries = this.entries.filter((e) => !sameTarget(e.target, target));
    const rest = [];
    for (const w of this.waiters) {
      if (this.isPaused(w.recipient)) rest.push(w);
      else w.resolve('resumed');
    }
    this.waiters = rest;
    return this.entries.length !== had;
  }

  /**
   * Is this recipient paused by any entry? Read-only.
   * @param {Recipient} r
   * @returns {PauseEntry | null}
   */
  isPaused(r) {
    return this.entries.find((e) => matchesTarget(e.target, r)) ?? null;
  }

  /** @returns {PauseEntry[]} */
  list() {
    return this.entries.slice();
  }

  /**
   * Hold until the recipient is resumed or the deadline passes. The timer functions are injected so
   * tests need no real time.
   * @param {Recipient} r
   * @param {number} [timeoutMs]
   * @param {{ setTimeout?: typeof setTimeout, clearTimeout?: typeof clearTimeout }} [timers]
   * @returns {Promise<'resumed'|'timeout'>}
   */
  wait(r, timeoutMs = PAUSE_TIMEOUT_MS, timers = {}) {
    if (!this.isPaused(r)) return Promise.resolve('resumed');
    const st = timers.setTimeout ?? setTimeout;
    const ct = timers.clearTimeout ?? clearTimeout;
    return new Promise((resolve) => {
      const waiter = {
        recipient: r,
        resolve: (v) => {
          ct(handle);
          resolve(v);
        },
      };
      const handle = st(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        resolve('timeout');
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }
}

/** @param {Target} a @param {Target} b */
function sameTarget(a, b) {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'instance') return a.agent_id === b.agent_id;
  if (a.kind === 'agent_type') return a.agent_type === b.agent_type;
  return true;
}
