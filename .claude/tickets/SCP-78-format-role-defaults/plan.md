---
status: in-progress
request: REQ-0044
repos: [scriptorium]
branch: SCP-78_format-defaults
updated: 2026-12-20
---

# SCP-78: format defaults for models and style notes (snapshot at creation)

Base: `master` after the SCP-77 merge (SCP-77 changes `handlers.ts` only around the outline repair, lines ~815-848, and `branches.ts`; this plan touches `start_book` at ~522-650, which SCP-77 does not touch). Cut `SCP-78_format-defaults` from that master. Research: `research.md` in this folder. Build the narrow reading: data + engine + `get_book` + one read-only row in the app; no formats editor, no new MCP tool.

## Open questions

1. Picture-book models. The two picture books (`the-snail-and-the-salad`, `the-bell-and-the-bicycle`, 2026-10-25) ran every role on `client/claude-code`; that was before the cloud-first model order of 2026-11-26. Recommended (used in the live step below): the same cloud-first map as fables and novellas, plus `child-safety-reviewer` and `read-aloud-reviewer` on Neon. Default if no answer: the recommended map. This only changes the live-step text, not the code.

## Scope

- A format entry in `config/formats.md` may carry two optional keys:
  - `models`: role -> one `provider/model` or an ordered list (same value shape as `role_models`).
  - `style`: free text (voice, tone, point of view), the default `## Style` of a story brief.
- Snapshot (option A). The format's values are copied into a story or book only where the story/book leaves them unset:
  - at `add_story` (and every other path through `Engine.addStory`: app story form, `adapt_book`) when the story names a format;
  - at `update_story` (the same rule, after the owner's change);
  - at `start_book`, once the book's format is final (covers generated ideas and stories whose format the editor-in-chief picked).
  After that the values are ordinary per-book values. A later edit of `formats.md` never reaches a story already snapshotted, a running book or an old book. No code ever writes `role_models` of an existing book (only `set_book_model`, as today). No migration.
- A marker `format_defaults: {format, roles, style}` in the story and book front matter records which roles (and whether the style) came from the format, so the source can be shown.
- One resolver, `Engine.effectiveModels(book)`, next to `bookModel`/`ideaModel` (engine.ts ~815-842), gives per role the list that wins and its source: `book` > `format` > `agent` > `role` > `global`.
- `get_book` returns `effectiveModels`. The app's book info grid (Whiteboard) shows one read-only "Models" row for roles set on the book, tagged `(format)` where they came from the format.
- Style order: story `style` > format `style` > "(see the format guidance)" (the existing bible fallback, unchanged).
- Engine warns once per config load about a format `models` entry that names an unknown role or model (log line, like other config problems); the snapshot still copies it as written (the router already drops unknown or unavailable models).
- Docs: `docs/design.md` (Decisions row + section + History), `docs/mcp.md` (`get_book.effectiveModels`, `add_story`/`update_story` note), `seed/config/formats.md` (header text documents `models` and `style`; no values in the seed, since model refs are machine-specific), `ROADMAP.md` (SCP-78 line).
- Live step (gated, after merge): add `models` and `style` to `idea-fable`, `novella`, `kids-picture-book` in the user's data folder.

## Out of scope (explicit)

- Live fallback (option B): the resolver never reads `formats.md` for a book at run time.
- Defaults on book lines (`prompts/_lines`), role-level style notes, series-level defaults.
- A formats editor in the app, a `set_format_defaults` / `list_formats` MCP tool, a models editor per book in the app (the existing `set_book_model` tool stays the way to change one).
- `no_local_fallback`, `humanize`, `byline` or any other flag as a format default. (Every recent fable and novella sets `no_local_fallback: true` by hand; a format default for it is a possible follow-up, not this ticket.)
- Changing existing books, stories already in `ideas/`, or `role_models` / `models:` history in any book.
- Router behaviour: a snapshotted format list behaves exactly like a hand-set book list (first in order, counts as "chosen" in the avoidFamily reshuffle, exempt from `noLocalFallback`, and a fallback answer writes a DEVIATION, as today for hand-set lists).
- The bible's style fallback chain in the `pitch` handler (`handlers.ts` ~859, `memory/bible.ts:176`): unchanged; the architect already gets the brief, which now holds the format style.
- Genre (the separate genre-change request).

## Files and modules

| File (master) | Change |
|---|---|
| `src/shared/schemas.ts` | `formatEntrySchema` (~194-277): `models: z.record(z.string(), roleModelValue).optional()`, `style: z.string().optional()`. Idea schema (~370-395) and book schema (~430-470): `format_defaults: formatDefaultsSchema.optional()` with `formatDefaultsSchema = z.object({ format: z.string(), roles: z.array(z.string()).default([]), style: z.boolean().default(false) })`. |
| `src/shared/formatDefaults.ts` (new) | Pure helper `applyFormatDefaults` (contract below). No I/O. |
| `src/shared/brief.ts` | `StoryBrief.formatDefaults?: FormatDefaults`; `briefOf` reads `format_defaults`. |
| `src/engine/store/ideas.ts` | `briefFields` (~36, used by `createStory`/`updateStory`) writes `format_defaults`; `updateStory` (~136-150): add `format_defaults: _fd` to the destructured keys so the brief's value replaces the old one. |
| `src/engine/engine.ts` | `addStory` (~1195) and `updateStory` (~1242): call the helper with the story's format before writing. Config load (~452, `formats`): warn about unknown roles/models in format `models`. `setBookModel` (~899-915): remove the role from `book.format_defaults.roles` when it sets or clears that role. New public `effectiveModels(book)` next to `bookModel` (~835). |
| `src/engine/pipeline/handlers.ts` | `start_book` (~522-650): after `fmt` is final, apply the helper to the idea's `role_models`/style before `books.create`, and write the snapshotted style into the book's `brief.md` body. |
| `src/engine/mcp/tools.ts` | `get_book` (~251-258): add `effectiveModels: await engine.effectiveModels(slug)`. Tool descriptions of `add_story` (`models`, `style`, `format`), `update_story` and `get_book` mention the format defaults. |
| `src/shared/protocol.ts`, `src/engine/summary.ts` | `BookSummary.roleModels: Record<string, { models: string[]; source: 'book' \| 'format' }>` built in `bookSummary` (~85-120) from `role_models` + `format_defaults`. `EffectiveModel` type for the resolver. |
| `src/renderer/ui/Whiteboard.tsx` | One read-only "Models" row in the book info grid (next to "Fallback", ~155), only when `roleModels` is not empty. |
| `src/renderer/demo/library.ts` | `roleModels: {}` on demo books (type completeness). |
| Tests | `tests/models.test.ts` (or a new `tests/formatDefaults.test.ts` if models.test has no pure-helper section), `tests/pipeline.test.ts`, `tests/mcp.test.ts`. See Acceptance. |
| Docs | `docs/design.md`, `docs/mcp.md`, `seed/config/formats.md` (header text only), `ROADMAP.md`. |

## Tasks for workers

Two slices, in order (T2 needs T1's types). One implementer can do both.

### T1 Engine and data (schemas, helper, snapshot, resolver, MCP)

Inputs: this plan, `research.md`, master files above.

1. Schema keys as in the table. `format_defaults` is optional; old books and stories without it parse unchanged.
2. `src/shared/formatDefaults.ts`:
   ```ts
   export interface FormatDefaults { format: string; roles: string[]; style: boolean }
   export function applyFormatDefaults(
     fmt: Pick<FormatEntry, 'id' | 'models' | 'style'> | undefined,
     current: { models?: RoleModels; style: string; formatDefaults?: FormatDefaults }
   ): { models?: RoleModels; style: string; formatDefaults?: FormatDefaults }
   ```
   Contract:
   - If `current.formatDefaults` names a different format than `fmt.id` (or `fmt` is undefined), first remove the roles it lists from `models` and clear the style if `style: true` (stale defaults of another format). Roles not in the marker are the owner's and stay.
   - For each role in `fmt.models` whose `models[role]` is missing or empty: copy the value (normalised with `roleModelValueOf(roleModelList(v))`; skip empty) and add the role to `roles`.
   - Style: if `style.trim()` is empty and `fmt.style?.trim()` is set, use it and set `style: true`.
   - `formatDefaults` is returned only when at least one role or the style came from the format; it is `{ format: fmt.id, roles (sorted, unique, including roles already marked for the same format that still hold a value), style }`.
   - Never changes a role that holds an owner value; idempotent (applying twice gives the same result).
3. `Engine.addStory(brief)`: resolve `fmt = this.formats.find(f => f.id === brief.format)` (enabled or not: the owner named it); apply the helper to `{ models: brief.models, style: brief.style, formatDefaults: brief.formatDefaults }` and write the result back into the brief before `ideas.createStory`. No format: unchanged.
4. `Engine.updateStory(slug, brief)`: the MCP `update_story` merges onto the stored brief (tools.ts ~700-720). Rules before calling the helper: when the call gives `models`, drop `formatDefaults.roles` (the new map is the owner's); when it gives `style`, set `formatDefaults.style = false`. Then apply the helper with the (possibly new) format, so an emptied role or style refills from the format. Check the app's `updateStory` command path (engine.ts ~1508) goes through the same method.
5. `start_book` (handlers.ts): after `const fmt = ...` (~593) and before `d.books.create`:
   - `const snap = applyFormatDefaults(fmt, { models: idea?.data.role_models, style: brief-or-parsed style, formatDefaults: idea?.data.format_defaults })`. For the style use `parseBrief(idea.body).style` (works for generated ideas too: a body with no headings is the premise, style empty).
   - `books.create`: `role_models: snap.models` (only when non-empty, as today), `format_defaults: snap.formatDefaults` (only when set).
   - `brief.md`: write `format_defaults` in its front matter (it is a copy of the idea's data, so set it on `kept`), and when the style came from the format at this step (idea style empty, `snap.style` set), append `\n## Style\n\n<style>\n` to the body copied from the idea. Never edit `ideas/<slug>.md` at this step.
   - With no idea (no story picked): apply with `current = { style: '' }`, models only (there is no brief.md).
   - Log one line when something was copied: `start_book: format <id> defaults for <roles>` (+ `and style`).
6. `Engine.setBookModel`: in the same `books.update`, remove `role` from `format_defaults.roles` (drop `format_defaults` when it then has no roles and `style: false`). Existing data without the marker: no change.
7. `Engine.effectiveModels(book: string): Promise<Record<string, { models: string[]; source: 'book' | 'format' | 'agent' | 'role' | 'global' }>>`. Roles: union of `Object.keys(registry.roles.roles)` and the book's `role_models` keys. Per role, the first layer that has models:
   - `role_models[role]` non-empty -> `format` if the role is in `format_defaults.roles`, else `book`;
   - hired agents of the role with a `model` set (from the agents store, in the store's order, resolved with `registry.resolve`, unique) -> `agent`;
   - roles.md lists models for the role (`registry.roles.roles[role]?.models.length`) -> `role`, models = `registry.roleEntries(role)` resolved (`roleModelRefs`);
   - else -> `global`, models = the shared `fallbacks` resolved, then `last_resort_model` if set.
   It reads book.md directly (not the 3 s cache) and never writes. It does not replace `bookModel`/`ideaModel`/`Router.candidates` (scheduling is unchanged because snapshotted values already live in `role_models`).
8. Config load: for each format with `models`, log `formats.md: <id>: unknown role "<r>"` or `unknown model "<ref>" for <r>` (use the same checks as `checkRoleModels` in tools.ts ~110: role known to roles.md/agents, model known to the registry; an unavailable provider is not a warning).
9. `get_book`: `effectiveModels`. Descriptions updated (add_story `models`: "roles you leave out take the format's `models` from config/formats.md, if it has them"; `style`: "empty: the format's `style`").
10. `bookSummary`: `roleModels` from `role_models` + `format_defaults` (lists via `roleModelList`).

Outputs: code above, tests of Acceptance 1-4 green, `yarn typecheck`, `yarn lint`, the full `yarn test` (the suite includes `test:recovery`).

### T2 App row and docs

Inputs: T1 merged on the branch.

1. Whiteboard book info grid: label "Models", value one line per role in `roleModels`: `<role words>: <first model short name>` plus ` +N` when the list has more, plus ` (format)` when `source === 'format'`; a `title` tooltip with the full lists. `data-testid="book-models"`. Nothing shown when `roleModels` is empty. No buttons.
2. Demo data field. No new renderer test (read-only display of an existing summary field; covered by typecheck and the demo library).
3. Docs: `docs/design.md` Decisions row ("SCP-78: format `models` and `style` are copied into a story/book at creation only where unset; `format_defaults` marks them; later formats.md edits never reach existing books"), the formats section, History. `docs/mcp.md`: `get_book.effectiveModels` with the five sources; add_story/update_story behaviour. `seed/config/formats.md`: two bullet lines in the `# Formats` body text (~465) describing `models` and `style`; no values. `ROADMAP.md`: SCP-78 line.

Outputs: the row, docs. `yarn typecheck`, `yarn lint`.

## Acceptance criteria

Per test-discipline: three new tests, extending existing files; no near-duplicates.

| # | Criterion | Proof |
|---|---|---|
| 1 | The helper fills only unset roles and an empty style, keeps owner values, marks what it copied, drops stale defaults of another format, and is idempotent. | New unit test `applyFormatDefaults` (one `it` with a table of three cases: owner writer + format writer/humanizer; empty vs given style; marker for format A applied with format B). In `tests/models.test.ts` or a new `tests/formatDefaults.test.ts`. |
| 2 | `add_story` with a format that has defaults writes them into the story (`role_models`, `## Style`, `format_defaults`) except where the call set them; `start_book` of a story with no format, where the editor-in-chief picks a format with defaults, gives the book `role_models` + `format_defaults` and a `## Style` in `brief.md`, and leaves `ideas/<slug>.md` unchanged. | `tests/pipeline.test.ts`: one test that runs `start_book` with a test formats list whose picked format has `models`/`style` (reuse the helpers' fake editor-in-chief answer). The `add_story` path is the same helper call through `Engine.addStory`; covered by one extra assertion in the existing `tests/mcp.test.ts` add_story `models` test (format given, writer given by the call -> writer stays, humanizer from the format). |
| 3 | `get_book.effectiveModels` tags each role correctly: book, format, agent, role, global; `set_book_model` on a format role turns it into `book`; an existing book without `format_defaults` shows no `format` source even when formats.md has defaults (old books untouched). | `tests/mcp.test.ts`: one test on an engine fixture with a book that has `role_models` (writer by hand, humanizer marked as format), an agent with a `model`, a role with a roles.md list and one without; then `set_book_model` on humanizer; plus a second book with no marker. |
| 4 | Scheduling is unchanged for books without the marker; no migration. | Existing suite green (`tests/scheduler.test.ts`, `tests/migrations.test.ts`, `tests/recovery`), no edits to them. |
| 5 | Formats with unknown roles/models warn on load and still load. | Covered by reading the log in the test of #2's fixture only if cheap; otherwise UNTESTED, checked in the live step (the engine log after start shows no warning for the three formats). |
| 6 | The app shows the Models row read-only. | UNTESTED in code; checked in the live step by the user (book info of a new fable shows `writer: claude-opus-5 +2 (format)`). |

## Live step (gated)

Do only after the branch is merged to master, with Scriptorium stopped (engine and app; `index/engine.lock` absent), on the user's go. Never start Scriptorium or call its API to do it. Back up first: copy `C:/Users/Infplane/Scriptorium/config/formats.md` to `formats.md.bak-scp78`. Then add these keys to the three entries (YAML, two-space indent inside the entry, after `max_rounds`/`reviewers` where present and before `guidance`). No other entry or key changes. Books and stories in the data folder are not touched.

Common map (from the `role_models` the director set by hand on every recent fable and novella, e.g. `who-keeps-the-lights`, `load-bearing`, `the-thirteen-answers`, `the-potters-new-cup`, 2026-12-18/19; matches the 2026-11-26 order: Opus writes/outlines, Sonnet humanizes, Neon reviews, Hydrogen and Luna fall back, no local model):

```yaml
    models:
      editor-in-chief: [acp/antigravity/gemini-4-hydrogen, acp/codex/gpt-6-luna]
      architect: [acp/claude/claude-opus-5, acp/claude/claude-sonnet-5, acp/codex/gpt-6-luna]
      writer: [acp/claude/claude-opus-5, acp/claude/claude-sonnet-5, acp/codex/gpt-6-luna]
      humanizer: [acp/claude/claude-sonnet-5, acp/codex/gpt-6-luna]
      developmental-editor: [acp/antigravity/gemini-4-neon, acp/antigravity/gemini-4-hydrogen, acp/codex/gpt-6-luna]
      line-editor: [acp/antigravity/gemini-4-neon, acp/antigravity/gemini-4-hydrogen, acp/codex/gpt-6-luna]
      copy-editor: [acp/antigravity/gemini-4-neon, acp/antigravity/gemini-4-hydrogen, acp/codex/gpt-6-luna]
      beta-reader: [acp/antigravity/gemini-4-neon, acp/antigravity/gemini-4-hydrogen, acp/codex/gpt-6-luna]
      continuity-checker: [acp/antigravity/gemini-4-neon, acp/antigravity/gemini-4-hydrogen, acp/codex/gpt-6-luna]
      originality-checker: [acp/antigravity/gemini-4-neon, acp/claude/claude-sonnet-5, acp/codex/gpt-6-luna]
      fact-checker: [acp/antigravity/gemini-4-neon, acp/antigravity/gemini-4-hydrogen, acp/codex/gpt-6-luna]
      publisher: [acp/antigravity/gemini-4-hydrogen, acp/codex/gpt-6-luna]
      archivist: [acp/antigravity/gemini-4-hydrogen, acp/codex/gpt-6-luna]
      researcher: [acp/antigravity/gemini-4-hydrogen, acp/codex/gpt-6-luna]
```

`idea-fable`: the common map, and

```yaml
    style: |
      Close third person on the main character, past tense; plain, warm and concrete, with small physical detail and light humour.
      Use few similes and comparisons; prefer concrete description. No sermon and no lecture: the idea shows in what people do.
      No researcher, study or percentage inside the story.
```

(from the style sections of `the-thirteen-answers`, `the-potters-new-cup` and the other fables of 2026-12-18.)

`novella`: the common map, and

```yaml
    style: |
      Close third person, past tense, one point-of-view character per chapter and never two heads in one chapter. Dry, exact and
      concrete; humour from small human facts. Use few similes and comparisons, at most about one per four hundred words; prefer the
      concrete detail, the measurement, the thing itself. No speeches and no lectures: the moral is felt through the choice. No
      therapy-speak.
```

(from `who-keeps-the-lights`, `load-bearing` and the other novellas of 2026-12-19.)

`kids-picture-book` (see Open question 1): the common map plus

```yaml
      child-safety-reviewer: [acp/antigravity/gemini-4-neon, acp/antigravity/gemini-4-hydrogen, acp/codex/gpt-6-luna]
      read-aloud-reviewer: [acp/antigravity/gemini-4-neon, acp/antigravity/gemini-4-hydrogen, acp/codex/gpt-6-luna]
```

and

```yaml
    style: |
      Simple, musical read-aloud prose: very short sentences in everyday words, a little repetition, one refrain a child can join in
      on, gentle humour. Use few similes and comparisons; prefer concrete, everyday words.
```

(from `the-snail-and-the-salad` and `the-bell-and-the-bicycle`, without their illustration-style lines: the art style stays per book.)

Check after the edit (still without starting Scriptorium): the file parses (`npx vitest run` is not needed; a one-off `node -e` that loads it with `parseMdWith(..., formatsSchema)` from the built code, or the repo's config test helper). On the user's next start: the engine log shows no `formats.md:` warning; the next `add_story` with `format: idea-fable` and no `models` gets the map (`get_story`), and `get_book` of its book shows `source: format`. Record the result in the hub run log; until the user has seen a new book with these defaults, the live step is UNTESTED.

## Implementation results (2026-12-20)

- T1 DONE, commit 4b8c1a8. T2 DONE, commit fb30187 (branch `SCP-78_format-defaults`, not pushed, not merged). Live step NOT done (gated).
- Verification: `yarn typecheck` pass, `yarn lint` pass, `yarn test` pass (vitest 61 files / 782 tests; `test:recovery` 1 file / 1 test). The three new tests: `applyFormatDefaults` (tests/models.test.ts), start_book snapshot (tests/pipeline.test.ts), get_book effectiveModels (tests/mcp.test.ts) plus one extra add_story assertion in the existing models test.
- Acceptance 5 (warn on load): UNTESTED (log line only). Acceptance 6 (Models row): UNTESTED in the app.
- Deviations:
  1. `src/renderer/demo/library.ts` (demo `roleModels: {}`) and `tests/renderer/store.test.ts` (`roleModels: {}` in its BookSummary fixture) are in the T1 commit, not T2, so each commit typechecks.
  2. `get_book` already returned `roleModels` as the raw `role_models` map (tools.ts `book()` helper overrides the summary field); kept for compatibility, so MCP `roleModels` differs in shape from `BookSummary.roleModels`.
  3. The unknown role/model warning runs after model discovery finished at start (and on a `formats.md` reload), not inside `loadQualityAndFormats`, because roles, agents and discovered models are not loaded at that point (it would warn falsely).
  4. `FormatDefaults` type and `formatDefaultsSchema` live in `schemas.ts` (re-exported from `formatDefaults.ts`); `roleModelValue` was moved above `formatEntrySchema` for that.
  5. `start_book`: when the style changes at that step the brief.md body is re-rendered with `renderBrief` (section order may normalise); untouched otherwise.
