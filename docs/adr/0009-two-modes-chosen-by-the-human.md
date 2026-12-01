# 9. Two modes, chosen by the human, instead of eight phases

Status: accepted (2026-11-30)

## Context

The eight phases (discovery, spec, architecture, prototype, design, build, review, delivery) were run by the
orchestrator following triage. The human could not say "I only want to think this through" or "the spec is
done, build it", and the flow moved on by itself from questions to code.

## Decision

Two modes. `ideation` finds out what really needs to exist, questions it and records decisions, with no
production code. `construction` does the contract, tests, implementation, review and delivery. Ideation is
optional. The human chooses with `/antfarm ideate <task>` or `/antfarm build <task>`; plain `/antfarm <task>`
asks which, through `ask`, falling back to the terminal.

Nothing moves from one mode to the other on its own: the orchestrator finishes the mode it was asked to run,
opens one gate at the end and stops. Each mode has its own prompt, `template/modes/<mode>.md`, copied by `init` to
`.antfarm/modes/` and versioned like `flow.json`, so the human can edit it. The orchestrator reads it and the flow
before every step. `flow.json` keeps its v1 schema with two phases, `ideation` and `construction`.

Suggested agents: ideation, interrogator, critic, architect, prototyper, keeper. Construction, builder,
designer, reviewer, keeper. The human may invoke any agent in either mode.

## Consequences

- Gates: one per mode, at its end, instead of one per phase.
- The keeper consolidates at the end of a mode (supersedes the end-of-phase rule of D19).
- The wire field and CLI command `phase` carry the mode id until the server is renamed.
- A task that needs both modes costs two commands, on purpose.
