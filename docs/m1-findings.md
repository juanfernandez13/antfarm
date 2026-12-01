# M1 findings: Antfarm against real Claude Code sessions

Date of runs: 2026-11-30/12-01. Claude Code 2.1.283 on Windows 11, Node 20.12.1, model `haiku` everywhere
(the throwaway project's agents were all switched to `model: haiku`; nothing in the repo was changed).
Every statement is marked MEASURED (seen in a payload, transcript, debug log or server event) or INFERRED.

## Runs, method, tokens

Throwaway project: init output was clean (exit 0, no warnings; the two notices about restarting and the trust
prompt are only relevant to interactive use, see Q1). Installed server started with
`node .claude/antfarm/cli.mjs start --port 4791`; panel token read from `<meta name="token">` in `GET /`, shared
secret from `.antfarm/secret`. A second hook per event (`rawhook.mjs`, in the throwaway folder) appended raw stdin
to a JSONL file next to the untouched Antfarm hook entries. Child env: every `CLAUDE*` and `ANTHROPIC_API*`
variable of the parent unset (kept `ANTHROPIC_BASE_URL`), `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=0`. Whether
unsetting was necessary was not tested. Attaching: `--session-id <fixed uuid>` plus a watcher that polls
`POST /api/sessions/:id/attach` every 40 ms until it returns 200 (the route 404s until SessionStart has been
seen). It won the race every time (attached 47 ms after SessionStart). The `/antfarm` prompt route was not used
(it loads the whole skill and costs a full orchestration). No `--dangerously-skip-permissions`.

| Run | What | Flags beyond the basics | Tokens (in+out+cache, from `modelUsage`) |
|---|---|---|---|
| r1 | main reads a file, two parallel `critic` | user settings on, `--debug-file` | 170,866 |
| r2 | construction mode: builder -> reviewer, critic (unlinked), Edit of agent file, Bash after tool removal, disabled keeper | `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`, `--setting-sources project,local --strict-mcp-config`, `--permission-mode acceptEdits`, debug | 186,639 |
| r3 | critic with 5 sequential reads; message, pause 10 s, stop-time messages; http hook on a dead port | same as r2 | 81,873 |
| r4 | critic, stop-time message to the agent and to the orchestrator | r2 flags + `--tools Read,Agent --disable-slash-commands --system-prompt` (to cut context) | 25,360 |
| **Total** | 4 runs of 16 | | **464,738** |

Warning on the numbers: `--output-format json` `usage` covers only the LAST turn when background agents trigger
extra turns (r1 reported 31,764 against 170,866 real). Use `modelUsage`. The budget threshold (450,000) was crossed
by the last run; no run was started after that. Not run for lack of budget: Q10 (latency pair), Q12 (end-to-end
`/antfarm build`).

## Q1. Does Claude Code run the hooks as init wrote them?

Answer: yes. MEASURED.
- Exec form (`command: "node"`, `args: ["${CLAUDE_PROJECT_DIR}/.claude/antfarm/hook.mjs", "<Event>"]`) is accepted.
  `${CLAUDE_PROJECT_DIR}` is substituted in `args` (the hook ran and the server received events) and
  `CLAUDE_PROJECT_DIR` is also set in the hook's environment (the raw hook recorded it non-empty).
- `claude -p` showed no trust confirmation and needed none for project hooks. Interactive trust: not tested.
- No error or warning about the hooks in stdout, stderr (0 bytes in all four runs) or the `--debug-file` logs. The
  only debug noise: `Hook output does not start with {, treating as plain text` for hooks that print nothing (the
  raw recorder, and Antfarm's fast path); harmless.
- The server's `SubagentStart` answer (`hookSpecificOutput.additionalContext`) was parsed and validated
  (`Hook SubagentStart ... provided additionalContext (146 chars)`) and shows up in the subagent transcript as an
  `attachment` of type `hook_additional_context`.
- Agents installed under `.claude/agents/antfarm/` ARE discovered, and `agent_type` is the bare name (`critic`,
  not `antfarm:critic`).
- Server off (fast path): not measured in a session (see Q10).

## Q2. Which events fire, and where

MEASURED. Top-level keys (all payloads also carry `session_id, transcript_path, cwd, prompt_id, hook_event_name`;
`permission_mode` on everything except SessionStart and SubagentStart; `agent_id` + `agent_type` on everything
fired inside a subagent):

| Event | In subagent? | Extra top-level keys |
|---|---|---|
| SessionStart | no | `source` |
| UserPromptSubmit | no | `prompt` (also fires for `<task-notification>` prompts) |
| PreToolUse | yes | `tool_name, tool_input, tool_use_id` |
| PostToolUse | yes | `tool_name, tool_input, tool_response, tool_use_id, duration_ms` |
| PostToolBatch | yes (carries `agent_id`) | `tool_calls[]` = `{tool_name, tool_input, tool_use_id, tool_response}` |
| SubagentStart | it is the subagent | only `agent_id, agent_type` (+ common keys, no `permission_mode`) |
| SubagentStop | it is the subagent | `stop_hook_active, agent_transcript_path, last_assistant_message, background_tasks, session_crons` |
| Stop | no (main session only) | `stop_hook_active, last_assistant_message, background_tasks, session_crons` |
| PermissionRequest, Notification, PreCompact, PostCompact | NEVER fired in these runs | unknown |

`PermissionRequest`/`Notification` cannot fire in `-p` (nothing prompts; denied tools just fail), so the router's
`permission_wait` path is untested. Compaction never happened. Fixtures: `test/fixtures/hooks/`.

Important behaviour: in `-p` the Agent tool runs agents IN THE BACKGROUND by default (r1:
`subagent_stats.started_in_background: 2`, `requestShape: "background"`). Consequences, all MEASURED in r1:
`PostToolUse` for the Agent call arrives 9 ms after launch with `tool_response.status = "async_launched"`; the main
session's `Stop` fires while agents still run (with `background_tasks` listing them); each finished agent then
re-wakes the main session with a `UserPromptSubmit` whose prompt starts `<task-notification>`, so `Stop` fires more
than once. `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` made agents foreground (used for r2-r4; `requestShape:
"foreground"`). Whether interactive sessions do the same: not tested.

## Q3. The delegation call and its link to SubagentStart

Answer: tool_name is `Agent`; `tool_input` keys are `description, prompt, subagent_type`; SubagentStart carries NO
tool_use_id or parent id. MEASURED. FIFO "oldest pending of the same type" paired correctly in every case seen
(r1: two parallel same-type agents from the orchestrator; r2: nested reviewer got `parent_id` = builder's id), but
the parallel case was never ambiguous: both launches were interleaved (Pre1, Start1, Pre2, Start2) and had the same
parent. Two same-type agents with DIFFERENT parents started at once were not tested (INFERRED: FIFO could swap them).

Exact links that do exist (MEASURED):
- `PostToolUse` of the Agent call: `tool_response.agentId` plus `tool_use_id` (background: arrives after
  SubagentStart; foreground: arrives after SubagentStop).
- The `<task-notification>` prompt: `<task-id>` = agent_id, `<tool-use-id>` = the delegation's tool_use_id.
- `<session dir>/subagents/agent-<agent_id>.meta.json`: `{"agentType","description","toolUseId","parentAgentId"
  (nested only),"spawnDepth","requestShape"}`. Whether it already exists at SubagentStart time: not checked
  (INFERRED yes, it is written with the transcript).

## Q4. Nested delegation in `-p`

Answer: works. MEASURED (r2, mode marked with `cli.mjs phase construction`, then the session ran).
- builder (depth 1) invoked reviewer (depth 2): the nested `PreToolUse` has `agent_type: "builder"` (the CALLER),
  `tool_name: "Agent"`; the nested agent's own tool calls carry `agent_type: "reviewer"`. meta.json of the reviewer:
  `parentAgentId` = builder's id, `spawnDepth: 2`.
- Linked call (builder -> reviewer) allowed. Unlinked (builder -> critic) denied by `links`; the agent saw
  `PreToolUse:Agent hook error: This agent is not linked to critic in the current mode. Ask the orchestrator, ...`
  (tool_result with `is_error: true`), quoted it and carried on with the next step.
- Server events: `delegation builder -> reviewer`, `agent_start reviewer parent=<builder id>`, `denied ... by links`.

## Q5. Human message mid-run

Answer: delivered once, on the first `PostToolUse` of the target agent after posting, and the agent acted on it.
MEASURED (r3). Message "include the word PINEAPPLE" posted to the critic instance at its first tool call:
one `message_delivered (via PostToolUse)` event, and the final answer ended "... flow.json ... PINEAPPLE KUMQUAT".
No second delivery. The orchestrator-targeted message (r3/r4) was delivered on the main session's next
`PostToolUse` (r3: `Agent` call; r4: a `Read`), once. The `PostToolBatch` delivery path was never the first hook to
see a message, so it is unverified. Note a message addressed to an instance is stored with no `agent_type` in the
`human_message` event (shows as "main"); cosmetic.

## Q6. Pause

Answer: works. MEASURED (r3). Pause posted after the 2nd tool result; the next `PreToolUse` was held (server event
`Held Read src/math.js`, raw timeline: PreToolUse at +9.2 s, PostToolUse at +17.6 s, i.e. 8.3 s held); resume
posted 10 s after the pause; `resumed` event, the tool ran (9 ms), the agent continued and finished; no error in
stderr, debug log or transcript. The 600 s hook timeout was not approached.

## Q7. Denials the agent must see and survive

Answer: all three work and the agent carries on. MEASURED (r2):
- Edit of `.claude/agents/antfarm/reviewer.md` (acceptEdits mode): denied by `guard`; text seen:
  `PreToolUse:Edit hook error: Only the human changes the team, the skills and the flow. Propose it with ...`
  (Read of the same file was allowed).
- Tool removed mid-run: `PUT /api/agents/builder {"tools":[...without Bash]}` fired on the builder's first tool call;
  its later `Bash` was denied by `powers`: `PreToolUse:Bash hook error: This tool was removed by the human on the
  panel. ...`. (The agent file on disk was rewritten while Claude Code held the old definition; no problem seen.)
- Delegation to an agent switched off (`PUT /api/agents/keeper {"enabled":false}`): main session's `Agent keeper`
  denied by `disabled`; the orchestrator reported "keeper was switched off ... skipped" and finished.
- Every deny reaches the model as a tool_result with `is_error: true` and the prefix `PreToolUse:<Tool> hook error:`.

## Q8. Stop-time delivery

Answer: SubagentStop block works; Main-session `Stop` block was NOT exercised. MEASURED (r4) for the subagent:
message queued right after the critic's last tool call; the critic's first `SubagentStop` was answered with
`{"decision":"block","reason":"[Message from the human via the Antfarm panel, 21:25] Also end your answer with the
word KUMQUAT."}`, the critic continued and answered again, and the second `SubagentStop` had `stop_hook_active: true`
(nothing pending, allowed to stop). Server: one `message_delivered (SubagentStop block)`.
Side effect to fix: the parent received only the LAST message of the agent: "Acknowledged. I will end my response
with KUMQUAT as requested." The real analysis the critic had produced was lost to the parent.
For `Stop` of the main session: the orchestrator message arrived (150 ms) after the batch event, and was taken by
the next `PostToolUse` before any `Stop`, so no Stop block happened. Untested.

## Q9. The subagent transcript

MEASURED. Path: `<HOME>/.claude/projects/<slug>/<session_id>/subagents/agent-<agent_id>.jsonl` (+ `.meta.json`);
`agent_transcript_path` is only in SubagentStop.
- Top-level keys of an assistant line: `parentUuid, isSidechain, agentId, message, apiBlockIndex, requestId,
  attributionAgent, type, uuid, timestamp, perTurnEffort, userType, entrypoint, cwd, sessionId, version, gitBranch`
  (`wireToolInputs` on tool_use lines). User lines: `parentUuid, isSidechain, promptId, agentId, type, message, uuid,
  timestamp, sourceToolAssistantUUID?, ...`. Other lines: `type: "attachment"` with `attachment.type` in
  `hook_success, hook_additional_context, environment, model, session_context, date, credential_org, prompt_snapshot,
  mcp_instructions_delta, total_tokens_reminder`. `session_context` contains the account email, so transcripts must
  not be copied into fixtures.
- Thinking blocks exist but their `thinking` text is EMPTY (only `signature`), with haiku. Per-message usage exists
  (`message.usage` with input/output/cache fields, `output_tokens_details.thinking_tokens`).
- One API message is written as ONE LINE PER CONTENT BLOCK (thinking / text / tool_use), all with the same
  `message.id` and `requestId` and the same input-side usage (output_tokens differ).
- No `SubagentHandback` tool call in any transcript (0 matches); the hand-back is the plain last assistant message.
- `last_assistant_message` of SubagentStop equals the report text the parent receives, but the parent's tool_result
  is wrapped: array content `[{type:"text", text:"[Subagent hand-back] The text below is the final report ... The
  harness indents every line of the report ...\n  <report indented 2 spaces>\nagentId: <id> (use SendMessage ...)\n
  <usage>subagent_tokens..."}]`.
- `GET /api/agents/:id/context` works (instance id or type) once the agent has stopped, but summarises wrongly:
  usage is double counted (builder in r2: summed 242,866 vs 89,949 after de-duplicating by message id); the hand-back
  tool_result (array content) shows as an empty `user` message; `thinking` is always `[]`.

## Q10. Latency: NOT RUN (budget)

Only an indirect MEASURED figure (server running, plus the raw recorder hook in parallel): from `PreToolUse` to
`PostToolUse` of a `Read` (tool itself 7-12 ms) the median was 125 ms (min 110, max 172, n=12), so the Pre hook
phase costs roughly 100-115 ms per tool call with a Node hook. With-versus-without comparison and the server-off
fast path were not measured in a session.

## Q11. `http` hook pointing at a dead port

Answer: invisible to the user, no measurable delay. MEASURED (r3, on PostToolBatch): debug log only,
`[ERROR] Hooks: HTTP hook error: connect ECONNREFUSED 127.0.0.1:59999`, 15-22 ms after the POST; nothing on stdout,
nothing on stderr (0 bytes), no effect on the run. (A hook whose port is open but silent was not tried.)

## Q12. End to end `/antfarm build`: NOT RUN (budget)

Unknown: whether the skill loads in `-p`, whether the prompt route attaches, whether the orchestrator marks the mode
and opens the gate. The router's prompt test (`startsWithAntfarmCommand`) assumes `UserPromptSubmit.prompt` is the
raw `/antfarm ...` text; in `-p` the prompt field was the raw prompt in all runs (MEASURED for plain prompts only).

## What worked exactly as built

- Hook entry format (exec form + `${CLAUDE_PROJECT_DIR}`), no trust prompt in `-p`, nested agent folder, bare
  `agent_type`.
- Attach by API with a fixed `--session-id`; phase marking through the CLI; `delegation`, `agent_start`,
  `parent_id` for nested agents, FIFO pairing in the sequential cases.
- `delegationAllowed` (linked allowed, unlinked denied, orchestrator unrestricted), guard on agent files, live
  powers removal mid-run, disabled agent denial, all with the deny reason visible to the agent and the agent carrying on.
- Message injection through `PostToolUse` (once, acted on), `SubagentStop` block with `stop_hook_active` afterwards,
  pause hold and resume, `SubagentStart` additionalContext, `origin: background_agent` for task notifications.
- Unreachable `http` hooks are harmless.

## What must change in the code

1. `src/server/router.mjs` `onStop` (and the event it appends): in `-p` the main `Stop` fires while background
   agents still run and again after every `<task-notification>`; its payload has `background_tasks` (non-empty while
   work remains). The `response` event is recorded as if the session answered finally. Read `background_tasks`,
   mark the event as not final when non-empty, and do not show "Stopped" for those.
2. `src/server/router.mjs` `onPostToolUse` (summary "Agent done (9 ms)"): for `tool_name` Agent with
   `tool_response.status === "async_launched"` say "launched", not "done". Also use that `tool_response.agentId` +
   `tool_use_id` to confirm or repair the pairing (see 3).
3. `src/server/lineage.mjs` / `onSubagentStart`: SubagentStart has no tool_use_id, so `findMatch` always falls back to
   FIFO. For exact pairing add a second pass on `PostToolUse` of Agent (`agentId` <-> `tool_use_id`), or read
   `subagents/agent-<id>.meta.json` (`toolUseId`, `parentAgentId`, `spawnDepth`) when the agent starts. Needed when
   same-type agents with different parents start together.
4. `src/server/http.mjs` `summariseTranscript` (usage loop): usage is added per transcript line, but one API message
   is split over several lines with identical `message.id` and cumulative output. De-duplicate by `message.id`
   (use the last line's usage) or the totals are ~2.7x too high.
5. `src/server/http.mjs` `contentText`: a `tool_result` block whose `content` is an array of `{type:"text"}` (every
   subagent hand-back) yields `''`. Descend into `b.content` arrays, and strip the `[Subagent hand-back] ...` frame
   and the two-space indent for display.
6. `src/server/http.mjs` `summariseTranscript` thinking extraction and the panel's thinking view: thinking text is
   empty in real transcripts (signature only), so `thinking` is always `[]`. Do not promise it in spec/panel (or show
   a "not available" note).
7. `src/server/http.mjs` (~line 277) `instances.transcript` is only set from SubagentStop, so context for a RUNNING
   agent is unavailable. Derive the path from `transcript_path`: `<dir>/<session_id>/subagents/agent-<agent_id>.jsonl`.
8. `src/server/router.mjs` `onStop` + `src/server/inbox.mjs` `formatMessages`: after a block the agent's reply to the
   message becomes its final answer and therefore the parent's hand-back (r4: the real report was lost). The block
   reason should tell the agent to repeat its complete final report with the sections, then address the message.
9. `template/skills/antfarm/SKILL.md` (steps 4.2, "independent tickets in the same message so they run in
   parallel") and spec: in `-p` Agent calls default to background. Say how the orchestrator should wait (results arrive
   as task notifications; `Stop` fires early), or document `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` for `-p` use.
10. `docs/spec.md` hook section: record the measured payload shapes of Q2 (e.g. PostToolBatch has `tool_calls` and
    `agent_id`; SubagentStart has only ids; `agent_transcript_path` only on SubagentStop; deny reaches the model as
    `PreToolUse:<Tool> hook error: <reason>`), and use `test/fixtures/hooks/` in the router tests instead of
    synthetic payloads.
11. Unverified assumptions that still need a run: `Stop` block of the main session; `PostToolBatch` additionalContext
    delivery; `PermissionRequest`/`Notification` payloads; `/antfarm` prompt attach in `-p`; hook latency with and
    without Antfarm (Q10); skill loading and gates (Q12).

## Fixtures

`test/fixtures/hooks/`: SessionStart, UserPromptSubmit (+ `.task-notification`), PreToolUse (`.json`, `.subagent`,
`.delegation`, `.delegation.subagent`), PostToolUse (`.json`, `.subagent`, `.delegation` = async launch,
`.delegation-foreground`), PostToolBatch (`.json`, `.subagent`), SubagentStart, SubagentStop (+ `.after-block` with
`stop_hook_active: true`), Stop. Sanitised with placeholders (`<HOME>`, `<PROJECT>`, `<PROJECT_SLUG>`, `<TEMP>`,
`<SESSION_ID>`, `<AGENT_ID>`, `<TOOL_USE_ID>`, `<PROMPT_ID>`, `<USER>`). No fixture exists for PermissionRequest,
Notification, PreCompact or PostCompact: they never fired.
