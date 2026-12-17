# Changelog

## 2026-12-17 SCP-76: book lines

A story or book can name a line (`line`) and a reference (`line_ref`); every agent then gets that line's rules, the reference notes and, unless the line says `avoid: off`, a list of names never to use, enforced by a fixed scan in the originality review and at publish.

Repo `scriptorium`, branch `SCP-76_book-lines` (from `master`):

- `src/engine/pipeline/lines.ts` (new): loads `prompts/_lines/<line>.md` (keys `refs`, `avoid: off`) and `refs/<folder>/<id>.md` (`avoid:` list); builds the system text; start check (`lineBlock`, `allIdeaBlocks`); whole-word, case-insensitive avoid scan (`scanAvoid`, `bookAvoidHits`). Ids are file names only (no paths).
- `src/engine/pipeline/prompts.ts`: `buildMessages` adds `## Rules for this book`, `## Reference notes` and the avoid line between the shared rules and the persona for a job on a book with a line; line and ref text count in `prompt_version`. Jobs without a line are unchanged (tested byte for byte).
- `src/shared/brief.ts`, `src/shared/schemas.ts`, `src/engine/store/ideas.ts`: `line` and `line_ref` read, validated and kept on edit.
- `src/engine/pipeline/handlers.ts`: `start_book` copies both fields to `book.md` and skips line-blocked stories; the originality-checker review forces `revise` on avoid hits (one problem per hit, chapters named); `publish` rejects a book that still has hits.
- `src/engine/pipeline/pipeline.ts`: line-blocked stories are skipped with a one-time warning naming the fix.
- `src/engine/engine.ts`, `src/engine/mcp/tools.ts`: idea list, `factory_status.blockedIdeas` and `list_stories` show line blocks beside SCP-74's topic blocks; `add_story` takes `line` and `lineRef`.
- `seed/prompts/_rules.md` (+ `src/engine/store/seedHistory.ts` by `seed:hashes`): the originality rule gains "unless the rules for this book below allow it". An unedited data-folder copy is upgraded at the next engine start; an edited copy is left alone.
- `docs/design.md`, `docs/mcp.md`: Decisions row, History line, folder layout, `add_story` fields, `blockedIdeas` wording.
- `tests/bookLines.test.ts` (new, 5 tests).

Deviations from the plan:
- `avoid: off` line key added in review: a sequel uses the source work's refs but must use the original's names (Taleidea's validate also scans inspired-by only).
- A book whose line or ref file disappears after start fails its job loudly instead of running without the rules.
- Publish guard added so remaining hits block publishing even when `must_pass` omits the originality checker.
- Long books: an act review scans that act's chapters; the title is scanned on whole-book reviews.

Verification:
- `tsc --noEmit -p tsconfig.node.json` and `-p tsconfig.web.json`: pass.
- `eslint .`: pass.
- `vitest run`: 61 files, 778 tests pass; recovery config: 1 test passes.
- Not run: the app or `yarn headless` (not started on the owner's PC); a real book written on a line (needs the owner's go and the synced files from TAL-0069).

Follow-ups:
- `scripts/seed-hashes.mjs` writes LF into a CRLF repo (discoveries.md).
- The data folder needs `story-kit sync-scriptorium` from taleidea (TAL-0069) before any line can be used.

Commit status: uncommitted.
