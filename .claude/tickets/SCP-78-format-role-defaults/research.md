# SCP-78 research: format-level defaults for style notes and model maps

Read from `git show master:<path>` (working tree is on SCP-77_outline-repair). Live data read from C:/Users/Infplane/Scriptorium/config (read only).

## Question
What is stored per book today (style notes, model maps), what global defaults already exist, and what is the smallest design for a role/format-level default (book > format > role > global) that never rewrites an existing book's `models:`?

## Answer
- Role defaults already exist and are live (HUB-47): `config/roles.md` lists an ordered model list per role (writer/architect Opus, humanizer Sonnet then DeepSeek, reviewers Neon, others Hydrogen/paid/acp) and `config/settings.md` `fallbacks` + `fallback_shared` + `last_resort_model` give the shared fallback order. So "model order by role" is NOT per-book work any more. **confirmed** (roles.md read; schemas.ts:146-152; settings.md:10-57).
- Still per book: (a) `role_models` overrides (add_story `models`, set_book_model) - only needed for exceptions; (b) `style` (voice/tone/POV) in the story brief, written into the book's bible/style.md; (c) a "fewer comparisons"-type rule is already global (SCP-72 prompt rule + simile counter SCP-73 in humanizerHandlers.ts:39-64), not per book.
- Missing: nothing at format level for models (formatEntrySchema has no `models`, schemas.ts:225-282 region), and no format-level default `style`. `guidance` per format exists (formats.md, applied via `formatVars` handlers.ts:237) and `prompts/_lines/<line>.md` (SCP-76) gives rules to every agent of a book on a line. So style notes by format can mostly be done with data today (edit `guidance`); the real code gap is (1) `models` per format and (2) fallback of empty brief `style` to a format `style`.

## Path through the code (master)
1. Story tools, `src/engine/mcp/tools.ts`: `add_story` (schema ~575-600, writes `style: a.style ?? ''` at 611 and `models: normModels(a.models)` at 622, only if non-empty), `update_story` (652-720; `models` replaces, `{}` clears; style at 719), `set_book_model` / book tool (~640-650, engine.ts:903-907 writes `role_models`), `set_book_local_fallback` (889), `list_models` returns `roleDefaults` (564-565), a series-level `style` at 781/836. **confirmed**
2. Storage: story (idea) front matter `role_models` (schemas.ts:380-382), copied to the book's `role_models` (schemas.ts:455-460, default `{}`). Style: brief.style -> `bible/style.md` (memory/bible.ts:176), fallback text "(see the format guidance)". **confirmed**
3. Application: `Engine.ideaModel` / `bookModel` (engine.ts:824-842) read `role_models` (3 s cache) -> scheduler passes `bookModels` (scheduler.ts:86, 245) -> `Router.candidates` (router.ts:177-221): order = book models, agent `model`, role list (`registry.roleModelRefs`), then shared fallbacks. Book/agent models count as "chosen" and stay first even in the avoidFamily reshuffle (router.ts:213-219); `noLocalFallback` exempts the book's own list (router.ts:191). A fallback answer that is not in the book's list logs a DEVIATION (SCP-61). **confirmed**
4. Formats: `config/formats.md` (live file, ids bedtime-toddler ... middle-grade, plus fable/script flags), schema `formatEntrySchema` in `src/shared/schemas.ts` (~190-282: flags `juvenile`, `fable`, `picture_book`, `screenplay`, `choices`, `humanize`, `max_rounds`, `reviewers`, `guidance`). Format -> prompt vars at handlers.ts:225-240. **confirmed**
5. Lines: `src/engine/pipeline/lines.ts` + `prompts/_lines/*.md` (live: from-the-news, inspired-by, sequel): rules text for every agent, `refs`, `avoid`. A story names its line via add_story `line`/`lineRef`. This is already a per-kind-of-book style/rules default, but is chosen per book, not by format. **confirmed**
6. UI: Models dialog (`renderer/ui/ModelsDialog.tsx`), AgentPanel shows role defaults (`roleDefaults`, AgentPanel.tsx:16,159; summary.ts:215). No place shows a book's effective model per role or the format default. **confirmed (grep)**

## Reproduction
Not a bug; not applicable.

## What the plan needs (recommended design)
Resolution order: book `role_models` > format `models` > agent `model` > role list > shared fallbacks > last resort. Style: story `style` > format `style` > "(see the format guidance)".
- Schema: add optional `models: record(role -> roleModelValue)` and `style: string` to `formatEntrySchema` (schemas.ts), reuse `roleModelValue` and validation (`checkRoleModels`, tools.ts:110).
- One resolver: new `effectiveRoleModels(book|story, format)` in engine.ts next to `bookModel`/`ideaModel` (824-842); result `{role: {models, source: 'book'|'format'}}`. The scheduler's `bookModels` and `contextTokens` (engine.ts:865) both use it, so there is one place.
- Existing-book safety (choose one, ask user):
  - A (recommended): snapshot at creation. When `add_story` runs (and `start_book`), copy format `models`/`style` into the story/book only for roles/fields that are unset, then they behave exactly like per-book values, are visible in get_book, and later edits of formats.md never touch running or old books. Existing books stay as they are. Small, no migration.
  - B: live fallback in the resolver for books with no entry for that role. Easier to edit centrally, but editing formats.md changes in-flight books and mixes with DEVIATION logging.
- Style default: where `add_story` writes `style: a.style ?? ''` (tools.ts:611), use the format's `style` when empty (only if `format` is given; formats the editor-in-chief picks later fall back at bible time, handlers.ts:852-859).
- MCP: `list_formats`/format tool should show format `models`/`style`; `get_book` add `effectiveModels` with the source; `set_format_defaults` (or edit through the existing config tool, check mcp.md) to avoid hand-editing formats.md.
- UI: show a "from format" / "from role" tag on each role row in the book's model panel; Formats panel gets a models editor. UI is the largest part; MVP can be get_book + config only.
- Tests to extend: `tests/models.test.ts`, `tests/mcp.test.ts` (add_story models), `tests/features.test.ts`, `tests/scheduler.test.ts`, `tests/pipeline.test.ts`, `tests/renderer/store.test.ts`, `tests/migrations.test.ts` (no change expected). New test: format default applied to a new story, unset only; explicit book value wins; existing book untouched; noLocalFallback with a format list.
- Ticket number: next free is SCP-78 (tickets dir ends at SCP-77). **confirmed** (ls .claude/tickets). Size: engine + schema + tools about 1 day (option A), UI another half to one day. Must branch after SCP-77 merges, since handlers.ts/branches.ts are being edited on that branch (this feature touches handlers.ts only if style fallback is done at bible time).

## Risks
- Format `models` snapshot vs live (above). Never rewrite `role_models` history (memory: acp-for-all-2026-11): option A writes only unset roles, and only at creation.
- Format lists count as "chosen" in router.ts:213; decide whether they also exempt from `noLocalFallback` (suggest: yes, same as book list).
- DEVIATION logging (SCP-61) compares to the book list; a snapshotted format list would raise deviations when fallbacks answer. Probably desired but noisy; confirm.
- Fable/picture-book/choice formats are partly flags on one format entry, so "per format" is per entry id, not per genre. Genre (the user's genre-change request) is a different field (`genre`, schemas.ts:~379) and not covered.
- Live data lives in the user's folder: changing formats.md entries is a data edit, not code; formats.md is migrated/seeded from `seed/` (check seed copy too, not read).

## Open questions
1. Snapshot at creation (A) or live fallback (B)?
2. Which formats get defaults first (idea-fable, novella, picture book, VN)? Which style text (e.g. "fewer comparisons", children tone)? Note "fewer comparisons" is already global.
3. Should a line (`prompts/_lines`) be able to carry the same defaults, or only formats?
4. Do role-level style notes exist as a need (style per role such as humanizer)? Not found in the code; today only prompts under prompts/<role>/ do that.
5. UI in scope or MCP/config only?
