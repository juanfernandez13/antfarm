# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- The installer `src/init.mjs` (`npm run init`): installs agents, the `/antfarm` skill, the runtime, the twelve hooks and the statusline into a project, with `--upgrade`, `--uninstall`, `--dry-run` and `--skills ask|list|skip`; records an `install.json` manifest. Plugin wrapper (`.claude-plugin/`, `skills/init`).
- The guard also protects `.antfarm/modes/**` and the installed runtime `.claude/antfarm/**`.
- The panel (`src/panel/`): flowchart of the team, ants on delegations, agent sheet with trail, decision banner, live mode and a demo mode when opened without a server.
- Agents can be switched off on the panel (`PUT /api/agents/:id` with `enabled`); delegations to them are denied. `GET /api/events` returns recent events; tool events carry a bounded `tool_input`; the context summary exposes `thinking` when the transcript has it.
- `scripts/simulate.mjs` plays a scripted ideation task and a construction task against a running server.

### Fixed

- Server behaviour corrected from real Claude Code sessions (`docs/m1-findings.md`): a main `Stop` with background agents in flight is recorded as not final and the session is `finished` only on a `Stop` with none; a background `Agent` call is a launch, not a result; delegation pairing uses the agent id of the tool response and the task notification (oldest-pending is only the fallback) and repairs wrong guesses; usage in the context summary is counted once per API message; array `tool_result` content (hand-backs) is read and the harness frame removed; the transcript of a running agent is derived from the session transcript path; the stop-time block tells the agent to act on the message and repeat its full final report; the skill and mode prompts say how to wait for background agents.
- Context summaries report `thinking_available` and `thinking_blocks`: agent thinking text is not available from transcripts.

### Added (tests and docs)

- Tests built from the seventeen real hook payloads in `test/fixtures/hooks/`. ADR 0007 is accepted: `command` transport for v0.1.

### Changed

- Agents may call the agents they are linked to (ADR 11): `links` per mode in `flow.json`, enforced by a `PreToolUse` rule; `builder`, `architect` and `interrogator` get the `Agent` tool. The designer joins the standing team of both modes. An agent can ask for a skill (`request-power <agent> skill:<name>`) and the human's approval adds it to its `skills`.

- The team is eight agents (interrogator, critic, architect, builder, reviewer, keeper; designer and prototyper on demand) instead of fifteen, and triage is a step the orchestrator does itself (ADR 8).
- Eight phases become two modes the human chooses, `ideation` and `construction`, each with an editable prompt in `template/modes/`; `/antfarm ideate <task>`, `/antfarm build <task>` (ADR 9).
- Every hand-back lists its artefacts under `## Artifacts`; the panel direction (drawer, viewers, board per mode, ant heads with a kit) is documented in ADR 10. The panel code is not rebuilt yet.
- `init` may run a skill's installer after asking; the server never does (ADR 5, amended).
