# Antfarm

> **Work in progress. Not ready to use.**
> Nothing here is released. The file layout, the API and the name itself will change, and parts described
> below are not built yet. See [Status](#status) for what actually works today.

*Leia em [português](README.pt-BR.md).*

Antfarm is an add-on for [Claude Code](https://code.claude.com): a small team of subagents plus a local web
panel where you watch them work and steer them while they work.

From the panel you are meant to be able to:

- see which agent is working, which tool it is using and who called whom;
- send a message to an agent in the middle of its work, pause it and resume it;
- switch an agent off, change its model, teach it a skill;
- choose the mode yourself: **ideation** (find out what really needs to exist) or **construction** (contract,
  tests, code, review);
- open what the agents produced (specs, decisions, diagrams, diffs, HTML previews) and call an agent on it;
- decide who may call whom by drawing a line between two agents.

Agents propose; changes to the team, the skills and the flow go through you.

## How it works

```
Claude Code session ──hook events──▶ hook ──▶ local server (127.0.0.1) ──▶ panel in your browser
        ▲                                          │   ▲
        └──── deny, message, hold, keep going ─────┘   └── CLI used by the agents and by you
```

Claude Code fires a hook for every tool call, in the main session and inside each subagent. Antfarm's hook
forwards the event to a server on your machine, which records it and may answer: deny this call, add this
message from the human, hold until resumed, do not stop yet. When the server is not running the hook does
nothing, so normal sessions are untouched.

Node 18 or newer. No runtime dependencies.

## Status

| Part | State |
|---|---|
| Hook, server, CLI | Built. Over 200 automated tests, including payloads recorded from real sessions. |
| Mechanisms in a real Claude Code session | Measured on Windows with Claude Code 2.1.283: hooks run as installed, nested agent calls, call links, mid-run messages, pause and resume, denials all work. See [`docs/m1-findings.md`](docs/m1-findings.md). |
| A full `/antfarm build` run, end to end | **Not tested yet.** |
| Installer (`init`) | Built and tested against temporary projects. Not yet tried through the plugin command. |
| The eight agents and the two mode prompts | Written. Not yet evaluated on real tasks. |
| Panel | **Out of date.** The server ships an older design. The current design exists only as a static prototype in [`prototypes/tela.html`](prototypes/tela.html), with simulated data. |
| Agent thinking | Not available: Claude Code does not store the thinking text of subagents, so the panel can show tools, outputs and token counts, not thoughts. |
| Linux and macOS | Covered by automated tests in CI only. |
| Whether a team of agents beats a single agent | Unknown. Not measured. |

## Try it (at your own risk)

Watch the server and the old panel react to simulated events, without spending tokens:

```sh
node src/server/main.mjs --project /path/to/an/empty/folder
node scripts/simulate.mjs --project /path/to/an/empty/folder --speed 1
```

Install into a project (it lists what it writes, and `--uninstall` removes exactly that):

```sh
node src/init.mjs --project /path/to/your/project --dry-run
```

Run the tests:

```sh
npm test
```

## Design documents

- [`docs/spec.md`](docs/spec.md): what v0.1 is, and every decision taken so far.
- [`docs/adr/`](docs/adr): the decisions that are hard to reverse, one per file.
- [`GLOSSARY.md`](GLOSSARY.md): the project's vocabulary.
- [`SECURITY.md`](SECURITY.md): threat model, known limitations, how to report a vulnerability.

## Credits

Antfarm references these skills and never copies them into this repository. Each is installed by its own
installer, only after you say yes:

- [mattpocock/skills](https://github.com/mattpocock/skills) (MIT), whose approach to working with coding agents
  this project builds on.
- [pbakaus/impeccable](https://github.com/pbakaus/impeccable) (Apache-2.0)
- [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail) (MIT)
- [cloudflare/security-audit-skill](https://github.com/cloudflare/security-audit-skill) (MIT)

The name is provisional. This project is unrelated to other projects called Antfarm.

## Licence

[MIT](LICENSE)
