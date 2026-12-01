# 7. Hook transport: `command` or `http`

Status: accepted (2026-11-30)

## Context

Every tool call in an initialised project fires hooks. Claude Code supports a `command` hook (spawns a
process) and an `http` hook (posts to a URL, no process). The bridge must be invisible when the server is off.

## What was measured

Token-free, Windows 11, Node 20.12.1, 30 runs each, launched from PowerShell:

| Case | Median | p95 |
|---|---|---|
| `command` hook, server off (fast path) | 76 ms | 90 ms |
| `command` hook, server on | 85 ms | 91 ms |

The floor is Node start-up. In real sessions (Claude Code 2.1.283, `claude -p`, four runs; `docs/m1-findings.md`):

- The `command` hook in exec form (`command: "node"`, `args: ["${CLAUDE_PROJECT_DIR}/.claude/antfarm/hook.mjs",
  "<Event>"]`) works exactly as `init` writes it: `${CLAUDE_PROJECT_DIR}` is substituted in `args`, the variable is
  also in the hook's environment, no trust prompt in `-p`, nothing on stdout or stderr. The shared secret needs no
  environment setup. The pre-hook phase costs roughly 100 ms per tool call with a Node hook (indirect figure).
- An `http` hook pointing at a dead port is silent for the user: only a line in the debug log
  (`HTTP hook error: connect ECONNREFUSED`), 15 to 22 ms after the POST, no effect on the run. A port that is open
  but silent was not tried.
- Not measured in a session: the with-versus-without comparison and the server-off fast path.

## Decision

Use `command` for v0.1: it is proven end to end and carries the secret without environment setup. `http` is
viable and stays the documented option if per-call latency becomes a problem; the server accepts the same JSON on
the same routes from either transport, so switching is a setting written by `init`, not a design change.
