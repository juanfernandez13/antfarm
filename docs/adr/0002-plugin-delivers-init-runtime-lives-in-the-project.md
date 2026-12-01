# 2. The plugin delivers `init`; the runtime lives in the project

Status: accepted (2026-11-30)

## Context

Antfarm could ship as a plugin that carries the agents and hooks itself, or as files copied into each project.
Two facts decide it: Claude Code ignores `hooks`, `mcpServers`, `permissionMode` and `initialPrompt` on
plugin-provided subagents, and plugin hooks run in every project where the plugin is enabled. The panel also
has to edit the agent files.

## Decision

The plugin (with a marketplace in this repository) contains one skill, `/antfarm:init`. `init` copies
everything into the project: agents to `.claude/agents/antfarm/`, the `/antfarm` skill to
`.claude/skills/antfarm/`, the hook bridge, CLI, server and panel to `.claude/antfarm/`, and merges the hooks
into `.claude/settings.json`. These files are committed with the project. `init --upgrade` refreshes them;
`init --uninstall` removes exactly what was added.

## Consequences

- Hooks exist only in initialised projects, so every other project pays nothing.
- The panel edits plain project files; no field is silently dropped.
- A clone of the project works the same for a collaborator, who pays only the fast path if they never start
  the server.
- Upgrading is an explicit step per project.
- An `npx` installer is deferred until the final name is chosen: the npm name `antfarm` is taken.
- The skill is invoked as `/antfarm` (project skill), and the installer as `/antfarm:init` (plugin skill). A
  session attaches on a prompt starting with `/antfarm` but not `/antfarm:`.
