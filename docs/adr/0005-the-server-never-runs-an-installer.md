# 5. The server never runs a skill installer

Status: accepted; amended: `init` may run a skill's installer after asking (2026-11-30)

## Context

The brief asked for installing skills from the panel, from a GitHub repository or `npx skills add`, after a
preview and approval. A skill is executable instruction and must be treated as untrusted code. A look at the
referenced skills showed that "install" means very different things: one ships a native binary, plugin hooks,
network calls and telemetry; another adds its own hooks and writes under the home directory.

## Decision

The panel shows the skill's `SKILL.md`, what it executes (scripts, hooks, network, telemetry) and the exact
install command. The human runs the command in their terminal. There is no `POST /api/skills/install`.

## Why

A local server that can run `npx` on request is the largest attack surface in the project: one bug in the
token or origin checks would become remote code execution. Removing the route removes the class of bug.

## Amendment

`init` is run by the human in their own terminal, not by the server. It lists the third-party skills the
team references, shows for each one what it executes (scripts, hooks, network, telemetry), asks per skill, and
on a yes runs that skill's own installer. On a no, it does nothing and the agents use their fallback. The
server never runs an installer, and there is still no `POST /api/skills/install`.

## Consequences

- Installing a skill is one answer to a question in `init`, not a command to copy. Skills added later still
  need the command, shown on the panel.
- The panel still lists installed and missing skills and toggles them per agent.
- Agents can still propose a skill; approving the suggestion records the decision and shows the command.
