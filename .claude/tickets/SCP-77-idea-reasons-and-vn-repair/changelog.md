# SCP-77 changelog (part e: outline repair)

Branch `SCP-77_outline-repair`.

- `src/engine/pipeline/handlers.ts` (outline handler): when `checkBranches` throws for a story with choices, one repair call is made with the previous outline JSON as an assistant message and a user message quoting the exact rule ("The chapter map of this outline breaks this rule: ..."). The reply is re-validated; if it is still broken the error is thrown as before, so the scheduler's retry stays. Exactly one repair per outline job.
- `src/engine/pipeline/branches.ts`: the "at least two endings" and "no chapter with two or more choices" errors name the chapters involved.
- `tests/helpers.ts`: `brokenBranches` option and `counters.branchRepairs` for the scripted architect.
- `tests/pipeline.test.ts`: one test: first map has an orphan chapter, the repair returns a sound map, the repair request holds the previous outline and the error text, 2 outline calls.
- `ROADMAP.md`: SCP-77 entry.

Not done: a pure-tree rule in the validator; no live run (Scriptorium not started).
