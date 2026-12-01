# Glossary

The shared language of the Antfarm project. Use these terms, with these meanings, in code, the interface and
the docs. When two words could name the same thing, the one listed here wins.

## Product

- **Antfarm**: the product. A team of Claude Code subagents plus a local panel to watch and steer them. The
  name is provisional; it lives in `src/name.mjs`.
- **Panel**: the local web page served by the server. Not "dashboard", not "UI".
- **Canvas**: the panel's stage. A dark field of dots that reacts to the pointer and draws the anthill, or the
  agent being pointed at. It is not panned or zoomed.
- **Head**: one agent drawn as an ant head wearing its kit, with its name, role and model.
- **Kit**: the one piece of gear an ant head wears to show its role: hard hat (builder), glasses and a rolled plan
  (architect), monocle (critic), question bubble (interrogator), shield (reviewer), book (keeper), beret
  (designer), light bulb (prototyper).
- **Board**: the panel's view of one mode: the mode's agents ready, and the ones working.
- **Drawer**: the panel's side drawer, opened with a three-bar button. It lists agents and artefacts, and
  and is where the human invokes an agent on an artefact.
- **Viewer**: the panel's window for one artefact, by kind: text, tree, diff, mermaid or html.
- **Trail**: the record of what one agent thought and did in a run, shown in its sheet. (Not a line of ants: the
  walking ants of the first design are gone.)
- **Expression**: the face a head shows for its status: idle, thinking, using a tool, waiting for the human,
  talking, stuck, paused.

## People and agents

- **Human**: the developer using Antfarm. Never "user" when it could be confused with the end user of the
  project being built.
- **End user**: the user of the project the team is building. The critic speaks for them.
- **Team**: the set of agent files in a project: eight by default. An agent exists only while it is invoked.
- **Standing team**: the agents that belong to both modes: interrogator, critic, architect, builder (shown as
  programador), reviewer (shown as segurança), keeper and designer. Only the prototyper is on demand.
- **Agent**: one member of the team, defined by one file under `.claude/agents/antfarm/`. Identified by its
  **agent type** (for example `builder`). There are seven standing agents (the standing team) and one on demand, `prototyper`.
- **Instance**: one run of an agent, identified by Claude Code's `agent_id`. The same agent can have several
  instances in a session (the builder is invoked once per ticket).
- **Invoke**: the orchestrator, the human, or a linked agent starting an instance of an agent, through Claude Code's
  `Agent` tool. An agent exists from its invocation until it hands back. "Delegate" and "call" name the same act
  from the other side.
- **Orchestrator**: the main session running the `/antfarm` skill. It does the triage, reads the mode prompt and
  the flow, may call any agent (it needs no link), tells each agent whom it may call, opens the gate and marks the mode. It writes no code, never changes mode by itself,
  and is not an agent file.
- **Keeper**: the agent that alone writes the project memory files and consolidates them at the end of a mode.
- **Critic**: the agent that questions why a feature should exist and returns a verdict.

## Work

- **Session**: one Claude Code session, identified by `session_id`.
- **Attached session**: a session Antfarm records and acts on. Any other session is ignored.
- **Task**: what the human asked for in one `/antfarm` invocation.
- **Mode**: what the human asks the team to do with a task: `ideation` or `construction`. The human chooses it
  (`/antfarm ideate`, `/antfarm build`, or by answering when asked). It never changes by itself. Each mode has
  an editable prompt in `.antfarm/modes/`.
- **Ideation**: the mode that finds out what really needs to exist, questions it and records decisions. No
  production code. Optional. pt-BR: Idealização.
- **Construction**: the mode that does contract, tests, implementation, review and delivery. pt-BR: Construção.
- **Triage**: a step the orchestrator does itself at the start of a mode: the task's size, its triggers, and which
  agents are worth invoking. Not an agent.
- **Skip**: an agent or step triage left out, always recorded with its reason.
- **Trigger**: a property of a change that makes an agent run (for example `trigger:any`: a security
  trigger or personal data).
- **Phase**: the name flow.json, the CLI and the events still use for a mode. A phase id is a mode id
  (`ideation`, `construction`). Prefer "mode" in prose.
- **Step**: one unit inside a mode: an agent or a group of agents that run together.
- **Flow**: the description of the modes' steps, agents, parallelism, gates and links, stored in `.antfarm/flow.json`.
- **Artefact**: something an agent produced and names in its hand-back under `## Artifacts`: a spec, an ADR, a
  contract, a diagram, a report, code. Has a path, a kind (`text`, `tree`, `diff`, `mermaid`, `html`) and a
  one-line description.
- **Link**: "X may call Y in a mode". A pair `[from, to]` in the mode's `links` in `flow.json`, drawn by the human on
  the panel as a line between two agents. A call without a link is denied by a hook. The orchestrator needs none.
- **Delegation**: one agent (or the orchestrator) handing work to another through Claude Code's `Agent` tool.
- **Hand-back**: the final report an instance returns to whoever called it, orchestrator or agent.
- **Ticket**: one tracer-bullet slice of a task in the builder's plan. The builder is invoked once per ticket.

## Human control

- **Message**: text the human sends from the panel to an instance, an agent type, or everyone.
- **Inbox**: the queue of messages waiting for delivery. Each message is delivered exactly once.
- **Pause**: holding an agent before its next tool call until the human resumes it.
- **Power**: something an agent may use: a tool, a skill, or a model. An agent asks for a skill with
  `request-power <agent> skill:<name>`; the human approves it on the panel and it applies the next time the agent
  is invoked.
- **Directive**: extra instruction the human sets for an agent on the panel, injected when the agent starts.
- **Gate**: a point where work stops for the human to approve or request changes. One at the end of each mode.
- **Question**: something an agent asks the human through `antfarm ask`.
- **Suggestion**: a change to the team, the skills or the flow proposed by an agent. It gets a verdict and is
  applied only if the human approves.
- **Verdict**: the critic's answer on a feature or suggestion: keep, simplify, defer or cut. Advisory.

## Machinery

- **Mode prompt**: the file the orchestrator reads before every step of a mode (`.antfarm/modes/<mode>.md`). The
  human can edit it.
- **Hook bridge**: the piece that forwards each Claude Code hook event to the server and returns its answer.
- **Fast path**: what the hook bridge does when the server is not running: nothing, as quickly as possible.
- **Server**: the local Node process that stores events, decides hook answers and serves the panel.
- **Router**: the pure function that maps a hook event to a response and a list of effects.
- **Event**: one line of `.antfarm/events.jsonl`. Not the same as a Claude Code hook event, which is called a
  **hook event**.
- **Feed**: the events shown in time order on the panel.
- **Lineage**: who delegated to whom, derived by pairing each instance with the delegation that started it. It can
  be more than one level deep, along the links.
- **Protected file**: a file agents may not edit (team, skills, settings, flow, secret), or that only the
  keeper may edit (project memory).
- **Project memory**: the versioned files that hold what the project knows: `GLOSSARY.md`, `PRODUCT.md`,
  `docs/adr/`, approved specs, contracts, diagrams, delivery reports.
- **Runtime state**: everything under `.antfarm/`. Disposable, except `flow.json` and `modes/`.
- **Replay**: showing a recorded `events.jsonl` on the panel without running any agent.
- **Init**: the command the human runs to install Antfarm into a project by copying files into it. It also asks,
  per referenced third-party skill, whether to run that skill's installer.
