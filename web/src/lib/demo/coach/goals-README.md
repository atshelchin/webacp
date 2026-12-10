# Goals

One file per goal the person is working toward with this app, kept by the agents and the person together. A goal is never "done" because someone said so: it is done when its evidence says so.

## A goal file

```markdown
# Run 5 km under 30 minutes
Why: …
Done when: (concrete, checkable: "a logged 5 km run under 30:00")
Status: doing · 2026-12-07
Recheck: 2026-12-14 (what to recheck)

## Profile
(What kind of problem this is, its feedback, who does what, gates, field, stakes: see PROBLEMS.md.)

## Plan
| # | Step | Kind | Who | State | Evidence |
|---|---|---|---|---|---|
| 1 | Set up the run log | standard | agent | verified | data/runs.db |
| 2 | Pick a 6-week plan | standard | agent + person | waiting on person | — |
| 3 | Run 3 times a week | standard | person | self-reported | — |

## Attempts
- 2026-12-07 · what was tried · what came of it · evidence level · where (conversation, data)

## Learned
What helped, what did not, and why.

## Next
```

**Kind**: `standard`, `competition`, `gate`, `exploration` (PROBLEMS.md says what each asks for).

**Who**: `agent` (an agent can do it alone), `agent + person` (an agent does it up to the point only the person can act: a login, a judgement, a payment; it says exactly what it needs and goes on afterwards), `person` (done in the world: reading, running, meeting). An agent takes on all it can, and makes the person's part as small and clear as possible.

**State**: `todo`, `doing`, `waiting on person`, `to verify`, `verified`, `self-reported`, `failed` (with what was learned).

## Evidence

| Level | Such as | May change plans and rules? |
|---|---|---|
| `checked` | it is in the data, a test passes, the file exists | yes |
| `artifact` | a photo, a screenshot, the thing made | yes, once it is seen to match |
| `shown` | the person explains it in their own words, or uses it on a new case | yes: they have mastered it |
| `self-report` | "I did it", "I know it now" | no: noted as a self-report, to verify |

- **Done**: look at the evidence, and at whether it fits the data and what happened before.
- **Mastered**: ask them to explain it; give a case they have not seen; ask again some days later (write the date under Recheck).
- **Useful**: a fact or an opinion? Consistent with the evidence? Does it move the goal?
- The same holds for agents: an agent that says "done" shows the evidence.
- This is to help the person grow, not to doubt them: people often misjudge what they have mastered. Say "let's make sure", not "prove it". They may disagree; the evidence level stays true.
