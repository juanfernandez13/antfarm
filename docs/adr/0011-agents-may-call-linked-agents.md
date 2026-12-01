# 11. Agents may call the agents they are linked to

Status: accepted (2026-11-30). Supersedes the "one level deep" consequence of ADR 8.

## Context

Until now only the orchestrator called agents. The builder had no `Agent` tool, so every delegation was one level
below the main session. That kept the lineage simple, but it pushed small hand-offs through the orchestrator: the
builder that finished an interface ticket could not ask the designer whether it fit the design system, and the
orchestrator had to guess which review the builder had skipped.

The owner asked for agents sitting loose on the panel, joined by lines, where a line from X to Y means "X may call
Y", drawn and removed by the human per mode.

An earlier objection against this design stands in the record: a free graph of agents promised control the system
could not honour. A line on a panel would say "X may not call Z", but nothing stopped X from calling Z, so the
picture would be a wish and not a rule. A second worry was depth: a graph invites chains of agents calling agents
without bound.

## Decision

An agent may call another agent. Claude Code lets a subagent delegate up to three levels below the main session
when it has the `Agent` tool, and the result returns to the caller, who waits for it.

A **link** `[from, to]` says "from may call to in this mode". Links are stored per mode as `links` in the mode's
phase of `flow.json` (schema v1, extended compatibly). A phase without `links` means only the orchestrator calls
agents in that mode. The orchestrator may call anyone and is never an end of a link. The human draws and removes
links on the panel; the server validates and saves them through `PUT /api/flow`.

Links are enforced, not suggested. A `PreToolUse` of the delegation tool that comes from inside a subagent (the
payload has an `agent_id` and a non-empty `agent_type`) is denied unless the session's current mode has a link from
the caller's agent type to the requested one. The reason names the target and tells the agent to ask the
orchestrator or the human. The orchestrator's own delegations are never denied by this rule. The rule sits next to
the switched-off rule in the router, which stays pure: the flow comes in through its context.

`builder`, `architect` and `interrogator` get the `Agent` tool. Default links: ideation, interrogator to critic,
architect to designer, architect to prototyper; construction, builder to designer, builder to reviewer, builder to
keeper.

## Why the earlier objection no longer holds

The objection assumed a graph that the system could draw but not enforce. Two things changed it:

- **Nesting is real.** Claude Code supports a subagent calling subagents with the `Agent` tool, so a line describes
  something that can happen, and the hand-back returns to the caller as in any delegation.
- **Enforcement is by hook.** Every nested delegation passes through `PreToolUse`, where the router checks the link
  before the call starts. A line the human did not draw is a call that is denied, and the denial is recorded as an
  event. The panel shows what the hook enforces.

The depth worry is handled by the defaults and by Claude Code's own limit. The longest default chain is orchestrator,
builder, reviewer: two levels below the main session, inside the limit of three. A human who draws a longer chain
reaches Claude Code's limit, not a hole in the rule.

## Consequences

- The lineage is no longer one level deep. Pairing a `SubagentStart` with its delegation already uses the caller's
  `agent_id`, so nested instances pair like any other.
- The rule is fail-open like the other hook rules: if the flow cannot be read or is invalid, or the session has no
  mode marked yet, nothing is denied. It is a guard-rail, not a security boundary (`SECURITY.md`).
- The orchestrator reads the links with the mode prompt and tells each agent it invokes whom it may call. It still
  never changes mode by itself.
- A caller waits for its callee's hand-back and reports what came back in its own hand-back; the orchestrator does
  not repeat work an agent already delegated.
- Agents may also learn a skill: `request-power <agent> skill:<name>`, approved on the panel (spec D32). That is a
  separate decision, recorded in the spec.
