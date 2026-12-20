# SCP-77 research: idea reasons, choice-VN repair, retire ideas

Researched 2026-12-20, read-only. Repo C:/projects/Personal/scriptorium (master at 19b743b, clean). Data C:/Users/Infplane/Scriptorium (read only, Scriptorium not running, API not called).

## Question
For REQ-0034 extra ideas (a), (d), (e), (b), (f): what does each need, what already exists, and what is the safest way to retire the unwritten generated ideas.

## Answer
- (a) and (d): ALREADY BUILT and merged as SCP-74 (d7881fc). Nothing to build except, optionally, a "seen in the live UI" check. A target-met block is one of its three reasons.
- (b): ALREADY BUILT, fully, as SCP-73 (4e69986). Nothing missing.
- (e): not built. Small: about 25 lines in handlers.ts plus one test.
- (f): the five names in REQ-0034 are NOT unwritten. All five are `status: used`, `source: user`, with published books. The ideas that are really open and unwritten are a different five (listed below). Retire = delete the file (no "retired" status exists). Can be done with Scriptorium stopped.
- Next free ticket number: SCP-77 (tickets, branches and ROADMAP stop at SCP-76).

## Path through the code

### (a)/(d) why an idea does not start (confirmed built)
- `src/engine/pipeline/ideaBlock.ts:15-24` `ideaBlock(idea, topics)`: open + generated only; reasons: topic missing, topic not active, target met ("has its target met (N of M)"); each with a `fix` (mark as yours, or activate topic / raise target). `hasRoom` at :5.
- Surfaced in: `factory_status.blockedIdeas` (`src/engine/mcp/tools.ts:172`, via `allIdeaBlocks` in `pipeline/lines.ts:~124`, which adds SCP-76 line blocks); `list_stories` `blocked`; UI `src/renderer/ui/StoryForm.tsx:41,218` ("Generated ideas that cannot start"); `emitTopics` re-emits ideas. Docs: docs/mcp.md:68, docs/design.md:855 (History).
- Proven live: runs/factory-2026-11-26.md:8 shows `blockedIdeas` listing the five with "target met (6 of 1)".
- Test: tests/ideaBlock.test.ts (30 lines) and mcp.test.ts.
- Not verified (SCP-74 plan says so): the UI list seen running; and whether the user's installed app build includes SCP-74/75/76 (REQ-0034 says merged master was not rebuilt). Gap if any: a log line for a topic block is not confirmed (design row says "a log warning" only for line blocks, lines.ts). Inferred, optional add-on.

### (b) simile counter (confirmed built)
- `src/engine/pipeline/humanizerHandlers.ts:40` SIMILE regex, :43 `SIMILE_WORDS = 400`, :53-64 `aiTells` flags chapters over max(1, words/400) with rate and examples; :83 `ticReport`; :393 passes `{similes: !fmt.screenplay}`.
- Test: tests/humanizer.test.ts:235-245. This is exactly "flag a chapter over the quota". Flags in the humanizer tic report only; it does not fail or send a chapter back on its own (inferred from the code: a report line, not a gate). If the user wants a hard gate, that is a new item.

### (e) choice-VN outline failure (not built)
- Validator: `checkBranches` `src/engine/pipeline/branches.ts:29-51`. Silently drops bad choices (to <= own chapter, > count, duplicates), then throws one of: "no choice leads to chapter(s) N ..." (:47), "needs at least two endings" (:48), "no chapter that ends with two or more choices" (:49). MAX_CHOICES 3 (:22).
- Caller: `src/engine/pipeline/handlers.ts:818` inside the `outline` handler (starts ~:730; `chatJson` :782). Throw there fails the whole job.
- Today on failure: the job throws, the scheduler retries the whole job with the SAME prompt and no failure text, up to `max_attempts: 3` (seed/config/factory.md:10; scheduler.ts:808-819), then fails for good; the book needs `retry_book`. Evidence: the-iron-tide failed "after 3 attempts", first "at least two endings", last "no choice leads to chapter 16" (runs/factory-open-ideas-2026-11.md:50), then one `retry_book`.
- Existing repair pattern to copy: handlers.ts:~786-805 ("too few chapters": re-asks once with the previous JSON as assistant message and a user message that states the count). Same idea for branches: catch the `checkBranches` error, call `chatJson` once more with `[...messages, assistant JSON, user "The map breaks this rule: <error message>. Reply with the whole outline again..."]`, re-check, throw only if still broken. Cost ~one extra outline call.
- Second caller, `src/engine/publish/vnPack.ts:424`, only warns; no change needed.
- Rule text for the model lives in `seed/prompts/_choices.md` (a seed edit means `yarn seed:hashes`; avoid unless the repair wording needs it; the repair message can live in code).
- Tests: tests/pipeline.test.ts:733-747 (checkBranches unit), :328-345 (kids-choice-visual-story outline via scripted model). New test: scripted model first returns a map with one orphan chapter, then a fixed map; expect the second prompt to contain the rule text and the outline to be written. Look at tests/helpers.ts for how replies are scripted.
- Option: also have `checkBranches` throw an error that names the offending chapter numbers for the two ending/choice rules (current messages for :48 and :49 have no chapter list). Small.

### (f) retire the unwritten generated ideas
- Storage: one markdown file per idea, `C:/Users/Infplane/Scriptorium/ideas/<slug>.md`, frontmatter `status: open|used`, `source: user|generated` (`src/shared/schemas.ts:376-378`). No "retired" status exists; the enum is only open/used. The store (`src/engine/store/ideas.ts`) has no delete/remove method and there is no MCP tool or UI control to delete or retire (grep: no deleteStory/retire anywhere). Files are watched live (engine.ts ~993), so removal needs no rebuild.
- Findings in the live data (confirmed by reading the files):
  - REQ-0034 (f) five (the-dragon-who-swallowed-the-moon, the-soothers-return-path, dragons-dont-do-bedtime, the-soothed-mountain, the-littlest-dragons-lullaby): all `status: used`, `source: user`, each with a `book:`; published (runs/factory-2026-11-26.md:25, :32). Nothing to retire; REQ-0034's wording is stale.
  - Second batch (tallows-teething-troubles, the-ridge-of-lost-things, the-hoard-of-small-comforts, three-peaks-past-naptime, the-whistle-ring-roost): `used`, `source: user` too (runs/...:101-103 marked them user on 2026-11-27).
  - The ideas actually open and unwritten now (all `status: open`, `source: generated`, created 2026-11-27T19:23, topic my-after-petra-thrown-soother-...): petra-and-the-mountains-echoing-door, petras-backwards-lullaby, the-dragon-who-counted-yawns, the-dragon-who-knitted-clouds, the-dragon-who-traded-hiccups. Only these five are in the 113-file ideas folder as open; no books folder for them (not checked for each; the files carry no `book:`).
  - Their topic `my-after-petra-...` is `active: no`, target 1, done 21 (topics.md:639).
- Recommended method: delete the five idea files (or move them to a folder outside ideas/, e.g. `ideas-retired/`, which the engine does not scan since it lists only `ideas/*.md`, store/ideas.ts list()). A move keeps the pitches. Do it with Scriptorium STOPPED (it is stopped now; REQ-0034 log says it was). No API needed. With it running it also works (file watcher), but stopping avoids a race with the scheduler.
- Risk to check: `fillIdeas` (pipeline.ts:498-516) refills when open ideas < `idea_low_water_mark` (5, config/factory.md:5) AND some topic is eligible (active with an enabled format). Open count is exactly 5 now; after removal it is 0. If any topic is active the generator would write new ideas (and the generator's duplicate-title guard reads existing ideas and books, so moving files out lets it re-propose the same titles). Today the factory has the topic off, so likely nothing refills; confirm the active topics in topics.md first (inferred: I only looked at the one row, not every row).
- Alternative that needs no deletion: set `source: user` to start them (the earlier method), or raise the topic target. Not "retire".
- Feature option (if the user wants retire in-app): add `'retired'` to the status enum and have `open()` skip it; ~15 lines plus test; touches schema, store, summary. Not needed for one-off cleanup.

## Reproduction
Not applicable (features). (e) not reproduced; read from the code and the run log. No tests were run.

## What the plan needs
- Ticket SCP-77, branch `SCP-77_idea-reasons-and-vn-repair` (naming per ROADMAP style: branch `SCP-NN_name`, ticket folder `.claude/tickets/SCP-NN-name/`). Add a ROADMAP.md entry (entries run to line 107) and a docs/design.md History line (last at ~855+).
- Scope: only (e) is code. (a), (d), (b) are done; report them so the user does not pay for them twice. (f) is a data action in the data folder (outside the repo): needs the user's approval and the exact five slugs above.
- Files for (e): src/engine/pipeline/handlers.ts (~:818), optionally branches.ts error messages, tests/pipeline.test.ts (+ helpers), docs/design.md History, docs/mcp.md only if the behaviour is user visible. No seed prompt change needed.
- Test framework: vitest 5 (`npx vitest run <file>`; `yarn test` runs vitest plus the recovery config; Node via fnm per CLAUDE.md). Nearest tests: tests/pipeline.test.ts (choices), tests/ideaBlock.test.ts, tests/humanizer.test.ts:235.
- Also `yarn typecheck`, `yarn lint` as SCP-74's plan lists.

## Risks
- (e): a second model call per failing outline (cost small, outline is ~6000-12000 tokens); do it once so it does not loop. The model may still fail on the same rule; then throw as today (the job retry stays).
- (f): the refill risk above; deleting loses the pitch text unless moved.
- Live build: merged work is not in the user's installed app until rebuilt (REQ-0034 outcome).

## Open questions
- Should (e) also tell the repair prompt the pure-tree rule that the-iron-tide-2 needed (every chapter one way in)? Not enforced by checkBranches today (merges are allowed); the iron-tide rejection was about merged branches, not a validator failure.
- Does the user want the five open generated ideas deleted, moved, or kept (REQ-0034 named different ones)?
- Is any topic other than the my-after-petra one active (refill risk)?
- Does the installed app include SCP-74? (If the user never saw `blockedIdeas` in the UI, rebuild is the action, not code.)
