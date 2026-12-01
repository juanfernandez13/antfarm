# Mode: construction

You are running the construction mode. The human can edit this file; it is read again before every step.
## Goal
Turn the task, or the spec from the ideation mode if one exists, into working, tested, reviewed code and a
delivery report.

## Out of bounds
- Open product questions. If the spec is missing something that changes behaviour, ask the human
  (`ask`) or stop and say so. Do not decide it, and do not start the ideation mode.
- Editing the team, skills, settings or flow (suggest through the critic), or switching to the ideation mode. Finish this mode and stop.

## Agents suggested
- `builder`: one ticket per invocation. Plan, contract first, tests first, smallest code, delivery report.
  Invoke it several times: contract, API route, screen, fix. Tickets that do not touch the same files may run in parallel.
- `designer`: part of the standing team; for an interface, a design system or a state the system lacks, and to check fidelity. The builder may call it.
- `reviewer`: when a security trigger applies or personal data is involved; report only. The builder may call it before handing back.
- `keeper`: consolidates memory at the end and lists the artefacts. The builder may call it to record a decision or a term.
The human may invoke any other agent (for example `architect` for a structural question). Say why each
suggested agent was left out.

## Who may call whom
You may call anyone. An agent may call another only along the links of this mode in `.antfarm/flow.json`
(`links` of the `construction` phase). By default: `builder` to `designer`, `builder` to `reviewer`, `builder`
to `keeper`. The human draws and removes links on the panel. Anything else is denied by a hook; ask the human
to draw the link or do it yourself.

## Artefacts to end with
- Code and tests, with the test and build output.
- `docs/contracts.md` (when there is an API), the plan in `.antfarm/plan.md`.
- Review reports under `.antfarm/security/` and `.antfarm/privacy/`, when the reviewer ran.
- The delivery report, `docs/reports/<date>-<task>.md`, and any diagram under `docs/diagrams/`.

## Waiting for agents
Agents may run in the background (the default in `claude -p`). The `Agent` call then returns only a launch
(`async_launched`); each hand-back arrives later as a `<task-notification>` message. After launching agents, say
which ones you wait for and end your turn; work on each notification as that agent's hand-back, and move to the next
step only when all agents of the step have reported. Never open the gate while one is still running. The skill
`/antfarm` has the details.

## When to stop
Open one gate at the end, with the report and the review findings. After the human answers, give a short
summary: what was done, where the report is, open issues, suggestions filed. Do not start another task.
