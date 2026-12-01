# 1. Subagents and hooks, not agent teams

Status: accepted (2026-11-30)

## Context

Claude Code offers two ways to run several agents: subagents delegated from a session, and agent teams, where
each teammate is its own session and the human can message a teammate directly. Antfarm needs to observe every
agent and intervene mid-run.

## Decision

Antfarm is built on subagents observed and steered through hooks.

## Why

- Agent teams are experimental, off by default (`CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`) and interactive
  only. A published tool cannot depend on a flag-gated feature.
- Each teammate is a full session, which costs more tokens than a subagent.
- Teams cannot be nested and in-process teammates cannot be resumed.
- Hooks fire inside subagents with `agent_id` and `agent_type`, which is enough to record, deny, inject
  context and block a stop.

## Consequences

- Direct messaging, which teams give for free, is rebuilt with the inbox and hook responses.
- With the agent-teams flag on, named subagents launch as teammates and the design breaks. `init` and
  `antfarm status` warn when the flag is set.
- The panel cannot wake an idle session: hooks fire only when Claude acts (see spec D11).
