---
status: done
branch: SCP-75_cover-kicker-user-topics
updated: 2026-12-01
---

# SCP-75: cover genre line for user topics

Request (owner, through Taleidea TAL-0012, 2026-12-01): a user-prompt topic's text must not be the cover kicker; change the mapping in code.

Reading: the cover's `{{genre}}` and the EPUB `dc:subject` were `topic_name ?? genre`. A topic the owner types (`TopicStore.add`, id `my-` + slug) is often a premise, so 21 published books showed "After Petra thrown soother over the mountains, ..." on the cover.

## Design

- `coverGenre(d)` in `src/engine/publish/cover.ts`: `genre` for a `my-*` topic, else `topic_name ?? genre`.
- Used by the publish step (`handlers.ts`), `remakeCover` (`pipeline.ts`) and `buildEpubFile` subject (`books.ts`).
- Not changed: the article section line (`buildArticle`, `topic_name ?? ''`), `genreClass` (keyword match on the topic name), prompt variables.

## Files

`src/engine/publish/cover.ts`, `src/engine/pipeline/handlers.ts`, `src/engine/pipeline/pipeline.ts`, `src/engine/pipeline/books.ts`, `tests/art.test.ts`, `ROADMAP.md`, `docs/design.md`.

## Verification

`yarn typecheck`, `yarn lint`, `yarn test` (60 files, 773 tests, plus recovery). Not run: the app.
