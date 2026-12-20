# Changelog

## 2026-12-20 SCP-78: format defaults for models and style (snapshot at creation)

Outcome: a format in `config/formats.md` may carry `models` and `style`; they are copied into a story/book only where unset, marked in `format_defaults`, and shown via `get_book.effectiveModels` and a read-only Models row. Live data step not done (gated).

### scriptorium (branch `SCP-78_format-defaults`, from origin/master aad7010)

- `src/shared/schemas.ts`: optional `models`/`style` on format entries; optional `format_defaults {format, roles, style}` on idea and book; `roleModelValue` moved above `formatEntrySchema`.
- `src/shared/formatDefaults.ts` (new): pure `applyFormatDefaults` (fills unset roles and empty style, drops another format's marker, idempotent).
- `src/shared/brief.ts`: `StoryBrief.formatDefaults`, read by `briefOf`.
- `src/engine/store/ideas.ts`: story front matter writes/replaces `format_defaults`.
- `src/engine/engine.ts`: `addStory`/`updateStory` apply the format defaults; `setBookModel` removes the role from the marker; new `effectiveModels(book)` (book > format > agent > role > global); `warnFormatModels` logs unknown roles/models after model discovery and on formats.md reload.
- `src/engine/pipeline/handlers.ts`: `start_book` snapshots defaults once the format is final into `book.md` and `brief.md` (style appended to brief.md only; `ideas/<slug>.md` untouched); one log line.
- `src/engine/mcp/tools.ts`: `get_book.effectiveModels`; `update_story` clears marker roles/style when the call gives models/style; tool descriptions.
- `src/shared/protocol.ts`, `src/engine/summary.ts`: `BookSummary.roleModels` with source `book|format`; `EffectiveModel` type.
- `src/renderer/ui/Whiteboard.tsx`: read-only "Models" row (`data-testid="book-models"`), hidden when empty.
- `src/renderer/demo/library.ts`, `tests/renderer/store.test.ts`: `roleModels: {}`.
- Docs: `docs/design.md`, `docs/mcp.md`, `seed/config/formats.md` (header text only), `ROADMAP.md`.
- Tests: `tests/models.test.ts` (helper table test), `tests/pipeline.test.ts` (start_book snapshot), `tests/mcp.test.ts` (effectiveModels sources + one add_story assertion).

### Deviations

- Demo/test `roleModels: {}` landed in the T1 commit so each commit typechecks.
- MCP `get_book.roleModels` keeps its old raw `role_models` shape (compatibility); `effectiveModels` is the new view.
- Format warnings run after model discovery / on reload, not inside `loadQualityAndFormats` (roles, agents and models are not loaded yet there).
- `FormatDefaults` type lives in `schemas.ts`, re-exported from `formatDefaults.ts`.
- When `start_book` adds the format style, `brief.md` body is re-rendered with `renderBrief` (section order may normalise).

### Verification

- `yarn typecheck`: pass. `yarn lint`: pass. `yarn test`: vitest 61 files / 782 tests pass; `test:recovery` 1/1 pass (run by the implementer; diff reviewed by implement).
- Not run: Acceptance 5 (load warning, log only), Acceptance 6 (Models row in the real app), the gated live step on the user's data folder.

### Follow-ups

- Live step (gated): add `models`/`style` to `idea-fable`, `novella`, `kids-picture-book` in the user's formats.md after merge.
- Possible: `no_local_fallback` as a format default; style edited in the app while marked stays marked as the format's (see discoveries.md).

Commit status: committed on branch (4b8c1a8, fb30187), not merged, not pushed.

## Polish round 1: format style reaches generated-idea books

- Finding: `start_book` writes the format style into `brief.md` for a generated idea too, but `books.brief()` returned null for `source: generated`, so no agent saw it.
- Fix (`src/engine/pipeline/books.ts`, `brief()`): for a generated source, return an empty brief carrying only `style` (null when there is no style). Why this and not bible/style.md: a story's style reaches the agents only through `brief()` (`briefPromptText`), so the format style takes the same route; bible/style.md is the architect's own output and is not seeded from the owner's style. The null stays for everything else, because a generated idea's premise, plot and characters are model-written, not the owner's, and must not be treated as fixed ("keep its title, characters...").
- Test: `tests/pipeline.test.ts`, one test on `BookStore.brief()` (generated with style gives style only; generated without gives null; user brief unchanged).

## Live step 2026-12-20

- Merged to master as b4360eb (no-ff), pushed (aad7010..b4360eb). On master: typecheck pass, vitest 61 files / 783 tests, test:recovery 1 test.
- Scriptorium not running, `index/engine.lock` absent. Backup: `C:/Users/Infplane/Scriptorium/config/formats.md.bak-scp78`.
- `formats.md` diff: +20 lines in `novella` (14 roles, style), +20 in `kids-picture-book` (16 roles incl. child-safety-reviewer and read-aloud-reviewer, style), +19 in `idea-fable` (14 roles, style); each block sits just before `guidance`. Nothing else changed; LF endings kept.
- Validation (`.claude/temp/validate-scp78.ts`, merged master `parseMdWith` + `formatsSchema`): 26 formats parse; style length 300 / 387 / 212; every role is in `ROLES` and in `config/roles.md`; all 5 model refs appear in the live config (providers.md lists luna, hydrogen, sonnet; opus and neon are not in providers.md, they come from discovery and appear in roles.md and budget.md).
- UNTESTED: real Scriptorium start, the unknown role/model warning log, a new book showing `source: format` in the Models row.
