# 3. Project memory lives outside the runtime folder, and only the keeper writes it

Status: accepted (2026-11-30)

## Context

The team has to remember what was decided so the next task starts informed. Claude Code offers a per-agent
`memory` field. Antfarm also produces a lot of disposable state while it runs.

## Decision

- **Project memory** is a set of versioned files outside `.antfarm/`: `GLOSSARY.md`, `PRODUCT.md`,
  `docs/adr/`, approved `docs/spec-*.md`, `docs/contracts.md` and `docs/reports/`.
- The **keeper** alone writes `GLOSSARY.md`, `PRODUCT.md`, `docs/adr/` and approved specs. The builder writes
  the contracts and the delivery reports; the keeper reads both.
- The keeper consolidates at the end of each mode (ideation or construction), as decided in ADR 9.
- **Runtime state** is everything under `.antfarm/`. It is gitignored except `flow.json`.
- The per-agent `memory` field is not used.

## Why

- One rule is easy to hold: deleting `.antfarm/` never loses knowledge.
- Per-agent memory would be a second truth, outside the keeper's reach and invisible on the panel.
- Consolidating at the end of a mode makes memory grow with the work without relying on each agent to take notes.

## Consequences

- A hook rule protects the keeper's files from every other agent. It is fail-open when the server is down.
- Agents that need a memory change propose it in `## Suggestions` or `## Open issues`.
