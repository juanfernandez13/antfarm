// Recently seen sessions and which of them are attached. In memory; the HTTP layer rebuilds it
// from events.jsonl on start (attach events) if it wants persistence.

/**
 * @typedef {object} SessionInfo
 * @property {string} id
 * @property {boolean} attached
 * @property {number} lastSeen          epoch ms
 * @property {string} [cwd]
 * @property {string|null} phase        current phase id
 * @property {string|null} step         for example "3/5"
 */

export const DEFAULT_MAX_RECENT = 50;

export class SessionRegistry {
  /** @param {{ maxRecent?: number }} [opts] Bound on remembered unattached sessions. */
  constructor(opts = {}) {
    this.maxRecent = opts.maxRecent ?? DEFAULT_MAX_RECENT;
    /** @type {Map<string, SessionInfo>} insertion order = least recently seen first */
    this.map = new Map();
  }

  /**
   * Remember a session (moves it to most recent). Evicts the oldest unattached ones beyond the bound.
   * @param {string} id
   * @param {{ cwd?: string, ts?: number }} [info]
   * @returns {SessionInfo}
   */
  see(id, info = {}) {
    const prev = this.map.get(id);
    const next = {
      id,
      attached: prev?.attached ?? false,
      lastSeen: info.ts ?? prev?.lastSeen ?? 0,
      cwd: info.cwd ?? prev?.cwd,
      phase: prev?.phase ?? null,
      step: prev?.step ?? null,
    };
    this.map.delete(id);
    this.map.set(id, next);
    let unattached = [...this.map.values()].filter((s) => !s.attached);
    while (unattached.length > this.maxRecent) {
      this.map.delete(unattached[0].id);
      unattached = unattached.slice(1);
    }
    return next;
  }

  /** @param {string} id @returns {SessionInfo} */
  attach(id) {
    const s = this.map.get(id) ?? this.see(id);
    s.attached = true;
    return s;
  }

  /** @param {string} id */
  detach(id) {
    const s = this.map.get(id);
    if (s) s.attached = false;
  }

  /** @param {string} id @returns {boolean} */
  isAttached(id) {
    return this.map.get(id)?.attached === true;
  }

  /** @param {string} id @returns {SessionInfo | undefined} */
  get(id) {
    return this.map.get(id);
  }

  /**
   * Set the current phase (and optionally step) of a session.
   * @param {string} id
   * @param {string} phase
   * @param {string} [step]
   */
  setPhase(id, phase, step) {
    const s = this.map.get(id) ?? this.see(id);
    s.phase = phase;
    if (step !== undefined) s.step = step;
  }

  /** Most recently seen first. @returns {SessionInfo[]} */
  list() {
    return [...this.map.values()].reverse();
  }

  /** @returns {SessionInfo[]} */
  attached() {
    return this.list().filter((s) => s.attached);
  }
}
