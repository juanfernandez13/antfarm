# 4. Each agent defaults to the smallest model that fits its role

Status: accepted; the assignment below is updated for the eight agents of ADR 8 (2026-11-30)

## Context

Every agent run costs tokens and time. The owner asked for smaller models wherever possible. The original
brief suggested fast models for small work and strong ones for the critic, architect and the security
review.

## Decision

| Model | Agents | Reason |
|---|---|---|
| `haiku` | prototyper | Throwaway code. |
| `sonnet` | interrogator, critic, builder, keeper, designer | Production code, planning, and judgement that runs often. |
| `opus` | architect, reviewer | Decisions that are expensive to reverse, and review where a miss is costly. |

The human changes any agent's model on the panel; the change applies at that agent's next delegation.

## Notes for review

- The critic moved from a strong model to `sonnet` because it runs on every feature and every suggestion, so
  its cost multiplies. Move it back if its verdicts turn out shallow.
- The builder, on `sonnet`, absorbs the old handyman, front end and back end. If it fails its own tests twice
  it stops and reports under `## Open issues` instead of retrying.
- The orchestrator uses the session's model, which only the human changes.
