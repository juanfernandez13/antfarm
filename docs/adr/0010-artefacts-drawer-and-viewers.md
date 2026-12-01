# 10. Artefacts are first class: drawer, board and viewers

Status: accepted (2026-11-30)

## Context

The panel showed who worked and what they did, but what they made (a spec, an ADR, a contract, a diagram, a
report, code) was only a file path inside a trail card. The human could not find it, open it, or hand it to
another agent. The first stage (ADR 6) also grouped agents by phase, which no longer exists.

## Decision

Every hand-back names the artefacts it produced, in a `## Artifacts` section right after `## Files changed`:
path, kind, one line. Kinds the panel can render: `text`, `tree`, `diff`, `mermaid`, `html`.

The panel gains a drawer, opened with a three-bar button, that lists agents and artefacts. The human opens an
artefact in a viewer and can invoke an agent on it. The architect and the builder draw Mermaid `flowchart`
diagrams as `.mmd` under `docs/diagrams/`; the panel renders the flowchart subset itself, with no library, and
shows other Mermaid types as source.

Direction for the stage, replacing ADR 6: dark only. A field of dots is the canvas; it reacts to the pointer and
draws the anthill, or the agent being pointed at. Each agent is an ant head wearing one piece of kit (builder:
hard hat; architect: glasses and a rolled plan; critic: monocle; interrogator: question bubble; reviewer:
shield; keeper: book; designer: beret; prototyper: light bulb). A board per mode shows the mode's agents ready
and those working. Thought and tool balloons appear over a working agent. A sheet for the selected agent shows
what it thought and did, and has message, pause, model and on/off. Prototype: `prototypes/tela.html`.

## Consequences

- Viewers render text only; HTML artefacts are shown in a sandboxed frame, never inlined.
- The artefact list is built from hand-backs, so it works with any agent, including ones the human adds.
- `src/panel/` is rebuilt later against this direction; until then it shows the old canvas with the new team.
