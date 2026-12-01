# 6. The panel stage is an infinite canvas of ant heads

Status: superseded for the stage by ADR 9 and ADR 10 (2026-11-30)

Superseded by ADR 9 (phases become two modes, so the stage shows boards per mode, not phase groups) and ADR 10
(a field of dots that reacts to the pointer, a drawer, dark only, a kit per ant head). Kept as a record.

## Context

Two prototypes were shown to the owner. The first drew an anthill in cross-section: sky, soil, a chamber per
phase, ants walking through tunnels (`prototypes/formigueiro.html`). The owner asked for something more
minimal: an endless background like a design tool's canvas, friendly ant heads in colours with their role and
model, and a trail of ants sent from one to another.

## Decision

The stage is an infinite canvas with a dotted background, panned by dragging and zoomed with Ctrl + wheel or
pinch. Each agent is one ant head in its own colour, with its name, role and model underneath. A delegation is
a line of small ants walking from the delegating head to the receiving one; the hand-back walks the other way
on the opposite lane. Heads can be dragged. Prototype: `prototypes/tela.html`.

## Consequences

- Phases are no longer places on the stage. They are shown by the timeline, by faint group labels, and by the
  phase tag on each trail card.
- The canvas scales to any team size, so agents the human creates need no layout rule beyond a free spot.
- Both a light and a dark theme are designed; the canvas follows the viewer's theme.
- Head positions become state worth keeping per project; where to store them is undecided.
- The cross-section prototype is kept as a record and is not developed further.
