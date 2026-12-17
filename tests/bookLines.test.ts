import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { bookAvoidHits, lineBlock, scanAvoid } from '../src/engine/pipeline/lines'
import { buildMessages } from '../src/engine/pipeline/prompts'
import { IdeaStore } from '../src/engine/store/ideas'
import type { IdeaFile } from '../src/engine/store/ideas'
import type { JobContext } from '../src/engine/queue/scheduler'
import { emptyBrief, briefOf } from '../src/shared/brief'
import { parseMd } from '../src/shared/md'
import { makePipelineEnv, waitFor } from './helpers'
import type { TestEnv } from './helpers'

const dirs: string[] = []
let env: TestEnv | undefined
afterEach(async () => {
  await env?.cleanup()
  env = undefined
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
})

const put = async (dir: string, rel: string, text: string) => {
  await mkdir(path.dirname(path.join(dir, rel)), { recursive: true })
  await writeFile(path.join(dir, rel), text)
}
/** A data folder with one writer prompt, the rules and a line with a reference. */
async function lineFolder(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'scrip-lines-'))
  dirs.push(dir)
  await put(dir, 'prompts/_rules.md', '---\nkind: prompt\nrole: all\ntask: rules\n---\nShared rules.\n')
  await put(dir, 'prompts/writer/draft.md', '---\nkind: prompt\nrole: writer\ntask: draft\n---\nWrite {{title}}.\n')
  await put(dir, 'prompts/_lines/seq.md', '---\nkind: prompt\nrole: all\ntask: line\nline: seq\nrefs: notes\n---\nUse the original characters.\n')
  await put(dir, 'refs/notes/one.md', '---\navoid:\n  - Mr Darcy\n  - Pemberley\n---\nStyle notes of the source.\n')
  await put(dir, 'books/with/book.md', '---\nkind: book\nline: seq\nline_ref: one\n---\n')
  await put(dir, 'books/without/book.md', '---\nkind: book\n---\n')
  return dir
}
const ctxFor = (book: string | undefined, used: string[]) =>
  ({ job: { book }, agent: { persona: 'A persona.' }, usedTemplate: (t: string) => (used.push(t), 'v') }) as unknown as JobContext
const idea = (data: Record<string, unknown>): IdeaFile => ({ slug: 's', file: 's.md', title: 's', body: '', createdMs: 1, data: { kind: 'idea', status: 'open', source: 'user', ...data } }) as unknown as IdeaFile

describe('SCP-76: book lines', () => {
  it('reads line and line_ref from a story, keeps them on edit', async () => {
    expect(briefOf({ line: ' seq ', line_ref: 'one' }, 'A tale.')).toMatchObject({ line: 'seq', lineRef: 'one' })
    const dir = await mkdtemp(path.join(os.tmpdir(), 'scrip-lines-'))
    dirs.push(dir)
    const store = new IdeaStore(dir)
    const made = await store.createStory({ ...emptyBrief(), title: 'T', premise: 'P', line: 'seq', lineRef: 'one' })
    expect(made.data).toMatchObject({ line: 'seq', line_ref: 'one' })
    const edited = await store.updateStory(made.slug, { ...emptyBrief(), title: 'T', premise: 'P2', line: 'seq', lineRef: 'two' })
    expect(parseMd(await readFile(edited.file, 'utf8')).data).toMatchObject({ line: 'seq', line_ref: 'two' })
  })

  it('puts the line rules, reference notes and avoid list between the rules and the persona; other jobs are unchanged', async () => {
    const dir = await lineFolder()
    const used: string[] = []
    const plain = await buildMessages(dir, ctxFor('without', used), 'writer', 'draft', { title: 'X' })
    const noBook = await buildMessages(dir, ctxFor(undefined, used), 'writer', 'draft', { title: 'X' })
    expect(plain.messages[0]!.content).toBe('Shared rules.\n\n## Your persona\nA persona.')
    expect(noBook.messages).toEqual(plain.messages)
    const lined = await buildMessages(dir, ctxFor('with', used), 'writer', 'draft', { title: 'X' })
    expect(lined.messages[0]!.content).toBe(
      'Shared rules.\n\n## Rules for this book\nUse the original characters.\n\n## Reference notes\nStyle notes of the source.\n\nNever use these names or terms: Mr Darcy, Pemberley\n\n## Your persona\nA persona.'
    )
    // the line and reference texts are part of the template text that gives prompt_version
    expect(used[2]).toContain('Style notes of the source.')
    // `avoid: off` on the line keeps the reference notes but drops the avoid line and the scan (a sequel uses the original's names)
    await put(dir, 'prompts/_lines/seq.md', '---\nkind: prompt\nrole: all\ntask: line\nline: seq\nrefs: notes\navoid: off\n---\nUse the original characters.\n')
    const off = (await buildMessages(dir, ctxFor('with', used), 'writer', 'draft', { title: 'X' })).messages[0]!.content
    expect(off).toContain('Style notes of the source.')
    expect(off).not.toContain('Never use these names')
    expect(await bookAvoidHits(dir, 'with', { title: 'Mr Darcy' }, [])).toEqual([])
    expect(used[0]).not.toContain('Use the original characters.')
  })

  it('does not start a story whose line file or reference is missing', async () => {
    const dir = await lineFolder()
    expect(await lineBlock(dir, idea({ line: 'seq', line_ref: 'one' }))).toBeNull()
    expect(await lineBlock(dir, idea({}))).toBeNull()
    expect((await lineBlock(dir, idea({ line: 'gone' })))!.reason).toMatch(/prompts\/_lines\/gone\.md/)
    expect((await lineBlock(dir, idea({ line: 'seq' })))!.reason).toMatch(/needs a reference/)
    expect((await lineBlock(dir, idea({ line: 'seq', line_ref: 'nope' })))!.reason).toMatch(/refs\/notes\/nope\.md/)
  })

  it('scans for whole words, case-insensitively', () => {
    const hits = scanAvoid(['Mr Darcy', 'Pem'], [
      { where: 'title', chapter: null, text: 'A walk' },
      { where: 'chapter 2', chapter: 2, text: 'Then mr  DARCY, left. Pemberley stood.' }
    ])
    expect(hits).toEqual([{ where: 'chapter 2', chapter: 2, term: 'Mr Darcy' }])
  })

  it('copies the line to book.md, and a word of the avoid list makes the originality review revise and the book fail', async () => {
    const e = await makePipelineEnv({ format: 'bedtime-toddler', factory: { max_attempts: 2 } })
    env = e
    await put(e.dir, 'prompts/_lines/seq.md', '---\nkind: prompt\nrole: all\ntask: line\nline: seq\nrefs: notes\n---\nUse the original characters.\n')
    await put(e.dir, 'refs/notes/one.md', '---\navoid:\n  - hay\n---\nNotes.\n')
    await e.engine.addStory({ ...emptyBrief(), title: 'The Hay Sequel', premise: 'A fox.', format: 'bedtime-toddler', line: 'seq', lineRef: 'one' })
    const slug = await waitFor(async () => (await readdir(path.join(e.dir, 'books')))[0], 30000, 'the book')
    const book = await waitFor(async () => {
      const d = parseMd(await readFile(path.join(e.dir, 'books', slug, 'book.md'), 'utf8').catch(() => '---\n---\n')).data
      return d.stage === 'rejected' ? d : null
    }, 110000, 'the book to be rejected')
    expect(book).toMatchObject({ line: 'seq', line_ref: 'one' })
    expect((book.reasons as string[]).join(' ')).toMatch(/forbid: hay/)
    const reviews = path.join(e.dir, 'books', slug, 'reviews')
    const first = parseMd(await readFile(path.join(reviews, 'book-originality-checker-r0.md'), 'utf8'))
    expect(first.data).toMatchObject({ verdict: 'revise', verdict_raw: 'pass' })
    expect(first.body).toContain('uses "hay"')
  }, 120000)
})
