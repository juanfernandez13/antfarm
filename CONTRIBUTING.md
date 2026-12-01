# Contributing

## Requirements

- Node.js 18 or newer. There is nothing to install: the project has no dependencies.

## Run the checks

```
npm test
npm run validate:agents
```

Both must pass before you open a pull request. CI runs them on Linux, macOS and Windows with Node 18, 20 and 22.

To try the installer on a scratch project: `npm run init -- --project <dir> --skills skip` (add `--dry-run` to preview, `--uninstall` to revert).

## Rules

- Zero runtime dependencies. Use the Node standard library.
- Code, comments, docs and commit messages are in English.
- Use the terms defined in `GLOSSARY.md`.
- Never copy third-party skills into the repository.
- Never commit secrets, personal paths or email addresses.
- Write portable code: use `node:path`, and no shell-specific commands in scripts.
- The product name lives in `src/name.mjs` only. Do not hard-code it elsewhere in logic; `npm run rename` swaps it.

## Proposing a change

- Fixes: open a pull request directly.
- Anything larger than a fix: open an issue first and agree on the approach before writing code.
