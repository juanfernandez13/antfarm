---
name: init
description: Install Antfarm (the team of subagents, its hooks, CLI and panel) into the current project, or upgrade or remove it.
disable-model-invocation: true
---

# /antfarm:init

The human asked you to install Antfarm into the current project. The installer is a Node script shipped with this
plugin; it copies everything into the project and edits `.claude/settings.json` (it adds hook entries and, only if
there is none, a status line). It needs Node.js 18 or newer.

## Steps

1. Run this with the Bash tool, from the project directory (the directory Claude Code was opened in):

   ```
   node "${CLAUDE_PLUGIN_ROOT}/src/init.mjs" --project "." --skills list
   ```

   If the human asked to upgrade, add `--upgrade`. If they asked to remove it, run the installed copy instead:
   `node ".claude/antfarm/init.mjs" --project "." --uninstall` (no `--skills`). If they asked to see what would
   change first, add `--dry-run`.
2. Relay the installer's output to the human, as it is. Do not summarise away warnings, notes about files it kept,
   the restart notice or the next commands.
3. The output ends with a table of third-party skills. Put each question to the human, one skill at a time, with the
   table's source, licence, who uses it and what installing it runs, and ask `Install <skill>? [y/N]`. Never answer
   for the human and never assume a yes. Only after an explicit yes for a skill, run that skill's command from the
   table in the project directory and report its exit code. A failure does not undo the install. For a no, do nothing.
4. If the installer stops with an error (for example an invalid `.claude/settings.json`), show the message and
   stop. It changed nothing; do not edit the settings file yourself.
