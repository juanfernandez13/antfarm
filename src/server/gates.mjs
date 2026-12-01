// Gates, questions and suggestions awaiting the human.
// Callers wait with wait(id); the HTTP layer races it against its own timeout (9 minutes, D18).

/**
 * @typedef {'gate' | 'question' | 'suggestion'} ItemKind
 *
 * @typedef {object} Item
 * @property {string} id
 * @property {ItemKind} kind
 * @property {'open' | 'decided'} status
 * @property {string} title
 * @property {string} [file]            artefact the human should look at (gates)
 * @property {string} [text]            question text or suggestion body
 * @property {string} [session_id]
 * @property {string} [agent_id]
 * @property {string} [agent_type]
 * @property {number} opened_at         epoch ms
 * @property {number} [decided_at]
 * @property {string} [decision]        gate: approved | changes_requested; suggestion: approved | rejected; question: answered
 * @property {string} [answer]          question answer or the human's comment
 * @property {string} [verdict]         critic verdict on a suggestion: keep | simplify | defer | cut
 * @property {string} [verdict_reason]
 */

const PREFIX = { gate: 'gate', question: 'q', suggestion: 's' };
const DECISIONS = {
  gate: ['approved', 'changes_requested'],
  suggestion: ['approved', 'rejected'],
};
export const VERDICTS = ['keep', 'simplify', 'defer', 'cut'];

export class Gates {
  constructor() {
    /** @type {Map<string, Item>} */
    this.items = new Map();
    /** @type {Map<string, Set<(item: Item) => void>>} */
    this.listeners = new Map();
    this.seq = 0;
  }

  /**
   * Open a gate, question or suggestion.
   * @param {{ kind: ItemKind, title?: string, file?: string, text?: string, session_id?: string,
   *   agent_id?: string, agent_type?: string, ts: number }} input
   * @returns {Item}
   */
  open(input) {
    if (!PREFIX[input.kind]) throw new RangeError(`unknown kind: ${input.kind}`);
    this.seq += 1;
    const id = `${PREFIX[input.kind]}_${input.ts.toString(36)}${this.seq.toString(36).padStart(2, '0')}`;
    /** @type {Item} */
    const item = { id, kind: input.kind, status: 'open', title: input.title ?? '', opened_at: input.ts };
    for (const k of ['file', 'text', 'session_id', 'agent_id', 'agent_type']) if (input[k] !== undefined) item[k] = input[k];
    this.items.set(id, item);
    return item;
  }

  /** @param {string} id @returns {Item | undefined} */
  get(id) {
    return this.items.get(id);
  }

  /**
   * @param {{ kind?: ItemKind, status?: 'open'|'decided', session_id?: string }} [filter]
   * @returns {Item[]} oldest first
   */
  list(filter = {}) {
    return [...this.items.values()].filter(
      (i) =>
        (!filter.kind || i.kind === filter.kind) &&
        (!filter.status || i.status === filter.status) &&
        (!filter.session_id || !i.session_id || i.session_id === filter.session_id),
    );
  }

  /**
   * Decide a gate or suggestion.
   * @param {string} id
   * @param {{ decision: string, comment?: string, ts: number }} d
   * @returns {{ ok: true, item: Item } | { ok: false, error: 'not_found' | 'already_decided' | 'invalid_decision' | 'wrong_kind' }}
   */
  decide(id, d) {
    const item = this.items.get(id);
    if (!item) return { ok: false, error: 'not_found' };
    if (item.kind === 'question') return { ok: false, error: 'wrong_kind' };
    if (item.status !== 'open') return { ok: false, error: 'already_decided' };
    if (!DECISIONS[item.kind].includes(d.decision)) return { ok: false, error: 'invalid_decision' };
    item.decision = d.decision;
    if (d.comment) item.answer = d.comment;
    return this.#resolve(item, d.ts);
  }

  /**
   * Answer a question.
   * @param {string} id
   * @param {{ text: string, ts: number }} a
   * @returns {{ ok: true, item: Item } | { ok: false, error: 'not_found' | 'already_decided' | 'wrong_kind' }}
   */
  answer(id, a) {
    const item = this.items.get(id);
    if (!item) return { ok: false, error: 'not_found' };
    if (item.kind !== 'question') return { ok: false, error: 'wrong_kind' };
    if (item.status !== 'open') return { ok: false, error: 'already_decided' };
    item.decision = 'answered';
    item.answer = String(a.text);
    return this.#resolve(item, a.ts);
  }

  /**
   * Attach the critic's verdict to a suggestion (advisory; the human still decides).
   * @param {string} id
   * @param {{ verdict: string, reason?: string }} v
   * @returns {Item | undefined}
   */
  setVerdict(id, v) {
    const item = this.items.get(id);
    if (!item || item.kind !== 'suggestion' || !VERDICTS.includes(v.verdict)) return undefined;
    item.verdict = v.verdict;
    if (v.reason) item.verdict_reason = v.reason;
    return item;
  }

  /**
   * Call back when the item is decided. Fires immediately if it already is.
   * @param {string} id
   * @param {(item: Item) => void} cb
   * @returns {() => void} unsubscribe
   */
  subscribe(id, cb) {
    const item = this.items.get(id);
    if (item && item.status === 'decided') {
      cb(item);
      return () => {};
    }
    const set = this.listeners.get(id) ?? new Set();
    set.add(cb);
    this.listeners.set(id, set);
    return () => set.delete(cb);
  }

  /**
   * Resolves with the item once decided (or at once if it already is); rejects for unknown ids.
   * @param {string} id
   * @returns {Promise<Item>}
   */
  wait(id) {
    return new Promise((resolve, reject) => {
      if (!this.items.has(id)) reject(new RangeError(`unknown id: ${id}`));
      else this.subscribe(id, resolve);
    });
  }

  /** @param {string} [sessionId] @returns {{ gates: number, questions: number, suggestions: number }} */
  openCounts(sessionId) {
    const open = this.list({ status: 'open', session_id: sessionId });
    return {
      gates: open.filter((i) => i.kind === 'gate').length,
      questions: open.filter((i) => i.kind === 'question').length,
      suggestions: open.filter((i) => i.kind === 'suggestion').length,
    };
  }

  #resolve(item, ts) {
    item.status = 'decided';
    item.decided_at = ts;
    const set = this.listeners.get(item.id);
    this.listeners.delete(item.id);
    for (const cb of set ?? []) cb(item);
    return { ok: true, item };
  }
}
