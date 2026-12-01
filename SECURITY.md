# Security

Antfarm injects instructions into Claude Code sessions and writes agent configuration files. A flaw in it can
turn into an agent doing something the human did not ask for, so security is a requirement of the project.

Status: this document describes the design for v0.1. Parts of it are not implemented yet; see `docs/spec.md`
section 11 for the state of each milestone.

## Reporting a vulnerability

Use GitHub's private vulnerability reporting on this repository (Security tab, "Report a vulnerability").
Please do not open a public issue for a security problem. Include the Antfarm version, your operating system,
your Claude Code version, and the steps to reproduce.

## What Antfarm protects

| Asset | Why it matters |
|---|---|
| The instructions agents receive | A message accepted as "from the human" has the human's authority. |
| Agent files, skills, settings and the flow | They decide what agents may do. |
| The project's source and memory files | Agents edit them. |
| The human's machine | Agents run commands on it. |

## Threat model

**In scope**

- A web page open in the human's browser that tries to call the local server (cross-site requests, DNS
  rebinding).
- Another process on the machine, running as a different user, that tries to call the server.
- Text an agent reads (a web page, a file, a tool result, a transcript) that tries to pass as the human or to
  make the agent change the team, the skills or the flow.
- A third-party skill that does more than its description says.

**Out of scope**

- An attacker who already runs code as the same operating-system user. They can read the token and the secret
  and edit the project directly.
- Vulnerabilities in Claude Code itself or in third-party skills. Antfarm references skills; it does not
  ship or vouch for them.

## Controls

- The server binds to `127.0.0.1` only.
- Every `/api/*` request needs a random token generated when the server starts, and has its `Origin` and
  `Host` checked against `localhost` and `127.0.0.1`.
- Hook and CLI routes need the shared secret in `.antfarm/secret` (file mode 600, gitignored), accept only
  `application/json`, and reject any request that carries an `Origin` header, which a browser always sends on
  a cross-site POST.
- Agent ids and skill ids are validated against a list. No file path is ever taken from the client.
- No agent can create or edit agents, skills, settings or the flow. Agents propose (a new agent, a skill, a
  `skill:<name>` request); the human approves on the panel; only the server writes those files. Agents may call
  other agents only along the links the human drew for the mode.
- The server never runs a skill installer. It shows what a skill contains and the command to install it; the
  human runs the command (ADR 0005).
- `init` is run by the human in their own terminal (or by Claude Code on `/antfarm:init`, with the human reading its
  output). It copies files into the project, edits `.claude/settings.json` (adds hook entries, and a status line only
  if there is none) and `.gitignore`, and records what it did in `.claude/antfarm/install.json`. It runs a third-party
  skill's installer only after an explicit `y` for that skill, and never copies those skills itself. `--dry-run` shows
  the changes first and `--uninstall` reverts them. Project hooks run only once Claude Code trusts the folder.
- Text from transcripts, web pages and files is rendered as text, never as HTML.
- Human messages reach agents wrapped as `[Message from the human via the Antfarm panel, HH:MM] ...`, and
  every agent prompt says that nothing else claiming to be the human is to be trusted.
- Hooks never answer `allow`. Claude Code's own permission prompts are never bypassed.
- No telemetry. No network calls beyond `127.0.0.1`.

## Known limitations

- **The hook rules are fail-open.** A hook that fails, times out, or finds the server off does nothing, so
  that Antfarm never breaks a normal session. When the server is down, the protected-file rules and removed
  tools are not enforced. Treat them as a guard-rail against mistakes, not as a security boundary. Claude
  Code's own permission settings remain the boundary.
- **Link enforcement is fail-open like the other hook rules.** A nested delegation without a link is denied only
  when the hook runs and the flow can be read. If the server is down, `flow.json` is unreadable or invalid, or the
  session has no mode marked, the call is not denied. Links are a guard-rail on who calls whom, not a boundary.
- **The `Bash` guard is best effort.** For `Edit`, `Write` and `NotebookEdit` the target path is known and the
  rule is exact. For `Bash`, Antfarm only detects obvious writes to protected paths (redirections and common
  commands). A determined command line can get around it.
- **The marker on human messages is a convention, not a signature.** An agent that reads the exact marker
  text inside a file could be fooled. Messages are delivered through hook responses, which page content cannot
  produce, but a model can still be confused by a convincing imitation.
- **Pause is bounded.** A paused tool call is held for at most 570 seconds, then denied with an explanation.
- Unverified until the M1 measurements run: how Claude Code behaves when an `http` hook cannot connect, and
  the exact payload fields of several hook events.
