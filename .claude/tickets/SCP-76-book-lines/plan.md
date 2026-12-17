---
status: done
request: none
repos: [scriptorium]
branch: SCP-76_book-lines
updated: 2026-12-17
---

# SCP-76: book lines (per-book rules and reference notes)

Owner request (2026-12-17): Scriptorium must follow Taleidea's content rules when writing a book for a special line: inspired-by a famous book, a sequel to a public-domain book, or fiction built on a real news event. The rules themselves live in the taleidea repo (`docs/content-rules.md`, TAL-0069) and reach the data folder through `story-kit sync-scriptorium`. Scriptorium stays generic: it knows "lines" and "refs" as data, never Taleidea's ids in code.

Branch: `SCP-76_book-lines` from `master`. Follow the repo CLAUDE.md (docs/design.md Decisions table and History, `yarn seed:hashes` after seed prompt edits).

## Data (written by the taleidea sync, read here)

- `prompts/_lines/<line>.md`: frontmatter `kind: prompt`, `role: all`, `task: line`, `line: <id>`, optional `refs: <folder>`. Body = rules every agent gets for a book on that line.
- `refs/<folder>/<id>.md`: frontmatter `avoid:` (list of names and terms a book must not use), body = reference notes (style notes of a source book, or a factual summary of an event).
- Idea and book frontmatter: `line: <id>` and `line_ref: <id>`.

## Tasks

1. **Brief fields.** `line` and `line_ref` are read from an idea's frontmatter (`briefOf` in `src/shared/brief.ts`), kept when an idea is edited (the field list in `src/engine/store/ideas.ts`), and copied to the book's `book.md` when the book starts, the way `byline` is (around `src/engine/pipeline/handlers.ts` 600-625). MCP `add_story` accepts both (and `docs/mcp.md` lists them).
2. **Start check.** A story whose `line` has no `prompts/_lines/<line>.md`, or whose line declares `refs` and has no `line_ref` or no `refs/<folder>/<line_ref>.md`, does not start; the reason is shown the way SCP-74's idea-start warning shows one.
3. **Prompts.** `buildMessages` (`src/engine/pipeline/prompts.ts`): for a job on a book with a line, the system message becomes the rules, then `## Rules for this book` (line body), then `## Reference notes` (ref body, when there is a ref) and `Never use these names or terms: ...` (the avoid list), then the persona. The line and ref file texts go into `usedTemplate`, so `prompt_version` changes when they change. Jobs without a book or without a line are byte-for-byte unchanged. Find how a job names its book (job frontmatter) and read `book.md` through the existing store.
4. **Avoid scan.** A deterministic, case-insensitive whole-word scan of the book text (title included) for the avoid list runs with the originality-checker review. Any hit makes that review `revise` with one `problems` entry per hit (chapter and term) and the chapters named, whatever the model said. If hits remain when the review rounds run out, the book does not pass silently: use the existing path for a book that fails its quality gate. No scan for books without a line or with an empty list.
5. **Global rules.** `seed/prompts/_rules.md`: the originality line gains "unless the rules for this book below allow it" (a public-domain sequel uses the original characters). Run `yarn seed:hashes`. Check how the data folder's unedited `_rules.md` is upgraded from the seed (seedHistory) and say so in the result.
6. **Docs.** docs/design.md: a Decisions row and History line for book lines; the shared-files section lists `prompts/_lines/` and `refs/`.
7. **Tests** (few, no duplicates): brief parse and copy to book.md; buildMessages with and without a line; the avoid scan forcing revise; the start check refusing a missing line file.

## Done when

- All tasks above, `yarn lint`, typecheck and `yarn test` (the repo's test scripts) pass.
- Scriptorium is not started on the owner's PC and the owner's data folder (`C:\Users\Infplane\Scriptorium`) is not written by this ticket; tests use temp folders.

## Result (implementer, 2026-12-17)

- [x] 1. Brief fields: `StoryBrief.line` / `lineRef` (`briefOf`), `briefFields` and the kept-field list in `ideas.ts`, `ideaSchema` and `bookSchema` (`line`, `line_ref`), copied to `book.md` in `start_book` (and `brief.md` through the idea frontmatter), MCP `add_story {line, lineRef}`, `docs/mcp.md`.
- [x] 2. Start check: `lineBlock` / `lineBlocks` / `allIdeaBlocks` in `src/engine/pipeline/lines.ts`. `startBooks` (pipeline.ts) and the `start_book` job skip the blocked stories; reason shown by `factory_status.blockedIdeas`, `list_stories` (`blocked`), the idea bucket (`listIdeaSummaries`) and a `warnOnce` log line. Deviation: the SCP-74 `ideaBlock` stays topic-only and generated-only; line blocks apply to every open story (also the owner's). A topic block wins when both apply.
- [x] 3. Prompts: `buildMessages` reads `books/<job.book>/book.md` (`line`, `line_ref`); system = rules, `## Rules for this book`, `## Reference notes`, `Never use these names or terms: ...`, persona. Line and ref raw texts go into `usedTemplate`. Jobs without a book or line are unchanged (tested byte for byte). Deviation: a book whose line or ref file is missing at job time throws (job fails loudly) instead of running without the rules. The avoid line is shown only with a reference (the avoid list lives in the ref).
- [x] 4. Avoid scan: `scanAvoid` / `bookAvoidHits` (whole word, case-insensitive, whitespace in a term matches any whitespace). In the `review` handler for `originality-checker`: any hit forces `revise`, one problem per hit, chapters named (long books: only the act's chapters; title only on a whole-book review). Hits left when rounds run out: the publisher rejects (extra guard in `publish`, independent of `must_pass`). The seed originality prompts are unchanged (the line rules reach the checker through the system message).
- [x] 5. `seed/prompts/_rules.md` originality line gains "unless the rules for this book below allow it"; `yarn seed:hashes` run (`node scripts/seed-hashes.mjs`), new hash `9cd43d27c47e45fa` added after `91823dcc63208d30`. The data folder's `_rules.md` is upgraded at the next engine start by `migrateSeedPrompts`: an unedited copy matches the old hash and is replaced; an edited copy stays (the owner adds the words by hand). Nothing was written to the data folder.
- [x] 6. Docs: `docs/design.md` Decisions row "Book lines (SCP-76)", History line, folder layout lists `prompts/_lines/` and `refs/<folder>/`.
- [x] 7. Tests: `tests/bookLines.test.ts` (5 tests: brief parse and keep on edit; buildMessages with and without line; start check; scan; one pipeline run: copy to book.md, scan forces revise, book rejected).

Verification: `tsc --noEmit` both tsconfigs, `eslint .`, `vitest run` (61 files, 778 tests) and the recovery config (1 test) all pass. Run through `fnm exec --using default node <module>` because `yarn` and `npx` are not found by fnm exec here.
