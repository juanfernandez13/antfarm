# 8. Six core agents, two on demand, invoked when needed

Status: accepted (2026-11-30)

## Context

The first team had fifteen agents. In use, the split was finer than the work: `product` and `interrogator` asked
overlapping questions, `handyman`, `foreman`, `frontend` and `backend` were one job at different sizes, `security`
and `privacy` were two checklists of one review, and `triage` was a classification the orchestrator can do
itself. More agents meant more files to keep right, more delegation hops and more tokens.

## Decision

Six core agents: `interrogator` (absorbs product), `critic`, `architect` (absorbs data-modeler), `builder`
(absorbs handyman, frontend, backend and foreman), `reviewer` (absorbs security and privacy) and `keeper`. Two on
demand: `designer` and `prototyper`. Triage is a step the orchestrator does itself: size, triggers, which agents
are worth invoking, and a reason for each one left out.

The builder is one agent invoked several times with different tickets. It writes the plan and the delivery
report, writes `docs/contracts.md` before an API, and edits only migrations the architect specified. The
reviewer keeps both checklists (security triggers with the "role x resource x action" matrix, and LGPD) and
reports only.

An agent is invoked when needed and is gone when it hands back. Nothing keeps idle agents alive.

## Consequences

- Eight files instead of fifteen; every one keeps the shared closing block, now with `## Artifacts`.
- ~~The builder has no `Agent` tool: the orchestrator invokes every agent, so the lineage is one level deep.~~ Superseded by ADR 11: agents may call the agents they are linked to, and the designer joined the standing team.
- Turning an agent off on the panel is enforced by denying the delegation, not by editing files.
- A big task still splits, but into tickets for the same builder, not into different agents.
- ADR 4 (model per role) is updated: `builder` runs on `sonnet`, `architect` and `reviewer` on `opus`.
