// Call links: which agent may call which, per mode (flow.json `links`). The router reads them through
// ctx.flow; this module holds the deny reason and the rule, with no I/O of its own.

import { mayCall } from './flow.mjs';

/** @param {string} target */
export const NOT_LINKED_DENY_REASON = (target) =>
  `This agent is not linked to ${target} in the current mode. Ask the orchestrator, or ask the human to draw the link on the Antfarm panel.`;

/**
 * The flow as the router sees it: a function that returns the current flow, or null when it cannot be
 * read. The HTTP layer backs it with flow.json, read on demand so a saved change applies at once.
 * @typedef {{ get(): import('./flow.mjs').Flow | null }} FlowSource
 */

/**
 * Whether a delegation from inside a subagent is allowed in the session's current mode. Never throws and
 * never says "no" when it cannot tell (unreadable flow, mode not marked yet): hooks never block on error.
 * @param {FlowSource | undefined} source
 * @param {string | undefined | null} mode  the session's current mode id
 * @param {string} from  caller's agent type
 * @param {string} to    requested subagent_type
 * @returns {boolean}
 */
export function delegationAllowed(source, mode, from, to) {
  try {
    const flow = source?.get?.();
    if (!flow || !mode) return true;
    return mayCall(flow, mode, from, to);
  } catch {
    return true;
  }
}
