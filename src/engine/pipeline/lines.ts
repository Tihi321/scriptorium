import { promises as fs } from 'node:fs'
import path from 'node:path'
import { parseMd } from '../../shared/md'
import type { IdeaFile } from '../store/ideas'
import type { TopicRow } from '../store/topics'
import { ideaBlocks } from './ideaBlock'
import type { IdeaBlock } from './ideaBlock'

/**
 * Book lines (SCP-76). A line is a set of rules for a kind of book (data, not code): `prompts/_lines/<line>.md` holds the rules every agent
 * gets for a book on that line, and may name a folder of reference notes (`refs: <folder>`, files `refs/<folder>/<id>.md`). A story or book
 * names its line (`line`) and its reference (`line_ref`) in the frontmatter. Scriptorium knows no line by name.
 */

export interface LineFile {
  id: string
  /** The rules text. */
  body: string
  /** The file as it is on disk (hashed into prompt_version). */
  raw: string
  /** The folder of reference notes under refs/, when the line has them. */
  refs: string | null
  /** `avoid: off` (or `false`) in the line's frontmatter: the reference's avoid list is not told to the agents, not scanned and not enforced at publish (a sequel uses the original's names). */
  avoidOff: boolean
}

export interface RefFile {
  id: string
  /** The reference notes. */
  body: string
  raw: string
  /** Names and terms a book must not use. */
  avoid: string[]
}

/** A line or reference id is a file name: letters, digits, dot, dash and underscore only (no path). */
const safeId = (s: string) => /^[\w][\w.-]*$/.test(s)

async function readMd(file: string): Promise<{ raw: string; data: Record<string, unknown>; body: string } | null> {
  try {
    const raw = await fs.readFile(file, 'utf8')
    const doc = parseMd(raw, file)
    return { raw, data: doc.data, body: doc.body.trim() }
  } catch {
    return null
  }
}

export async function loadLine(dataDir: string, id: string): Promise<LineFile | null> {
  if (!safeId(id)) return null
  const doc = await readMd(path.join(dataDir, 'prompts', '_lines', `${id}.md`))
  if (!doc) return null
  const refs = typeof doc.data.refs === 'string' && doc.data.refs.trim() ? doc.data.refs.trim() : null
  const av = doc.data.avoid
  const avoidOff = av === false || (typeof av === 'string' && ['off', 'false'].includes(av.trim().toLowerCase()))
  return { id, body: doc.body, raw: doc.raw, refs, avoidOff }
}

export async function loadRef(dataDir: string, folder: string, id: string): Promise<RefFile | null> {
  if (!safeId(folder) || !safeId(id)) return null
  const doc = await readMd(path.join(dataDir, 'refs', folder, `${id}.md`))
  if (!doc) return null
  const avoid = Array.isArray(doc.data.avoid) ? doc.data.avoid.map((x) => String(x).trim()).filter(Boolean) : []
  return { id, body: doc.body, raw: doc.raw, avoid }
}

/** What a book on a line gets: the rules, the reference notes and the avoid list. Null for a book with no line. Throws when the files are gone. */
export interface BookLine {
  line: LineFile
  ref: RefFile | null
}

/** The line and reference of a book (`books/<slug>/book.md`), or null when it has no line. */
export async function bookLine(dataDir: string, slug: string): Promise<BookLine | null> {
  const book = await readMd(path.join(dataDir, 'books', slug, 'book.md'))
  const id = typeof book?.data.line === 'string' ? book.data.line.trim() : ''
  if (!id) return null
  const line = await loadLine(dataDir, id)
  if (!line) throw new Error(`the book "${slug}" is on the line "${id}", but prompts/_lines/${id}.md is missing`)
  const refId = typeof book?.data.line_ref === 'string' ? book.data.line_ref.trim() : ''
  let ref: RefFile | null = null
  if (line.refs && refId) {
    ref = await loadRef(dataDir, line.refs, refId)
    if (!ref) throw new Error(`the book "${slug}" names the reference "${refId}", but refs/${line.refs}/${refId}.md is missing`)
  }
  return { line, ref }
}

/** The text a line adds to the system message, after the shared rules and before the persona. */
export function lineSystemText(b: BookLine): string {
  const parts = [`## Rules for this book\n${b.line.body}`]
  if (b.ref) {
    parts.push(`## Reference notes\n${b.ref.body}`)
    if (b.ref.avoid.length && !b.line.avoidOff) parts.push(`Never use these names or terms: ${b.ref.avoid.join(', ')}`)
  }
  return parts.join('\n\n')
}

/** Why a story cannot start on its line (a missing line file, or a line with references and no usable `line_ref`), or null. */
export async function lineBlock(dataDir: string, idea: IdeaFile): Promise<IdeaBlock | null> {
  if (idea.data.status !== 'open') return null
  const id = typeof idea.data.line === 'string' ? idea.data.line.trim() : ''
  if (!id) return null
  const line = await loadLine(dataDir, id)
  if (!line) return { reason: `its line "${id}" has no file prompts/_lines/${id}.md`, fix: 'give it a line that exists, or add the line file (the taleidea sync writes them)' }
  if (!line.refs) return null
  const refId = typeof idea.data.line_ref === 'string' ? idea.data.line_ref.trim() : ''
  if (!refId) return { reason: `its line "${id}" needs a reference (line_ref) from refs/${line.refs}/`, fix: 'set line_ref to a reference of that line' }
  if (!(await loadRef(dataDir, line.refs, refId))) return { reason: `its reference "${refId}" has no file refs/${line.refs}/${refId}.md`, fix: 'set line_ref to a reference that exists' }
  return null
}

/** The open stories that cannot start because of their line, by slug. */
export async function lineBlocks(dataDir: string, ideas: IdeaFile[]): Promise<Map<string, IdeaBlock>> {
  const out = new Map<string, IdeaBlock>()
  for (const i of ideas) {
    const b = await lineBlock(dataDir, i)
    if (b) out.set(i.slug, b)
  }
  return out
}

/** Every blocked open idea: the topic blocks of SCP-74, plus the line blocks (a topic block is shown first). */
export async function allIdeaBlocks(dataDir: string, ideas: IdeaFile[], topics: TopicRow[]): Promise<Map<string, IdeaBlock>> {
  const out = await lineBlocks(dataDir, ideas)
  for (const [slug, b] of ideaBlocks(ideas, topics)) out.set(slug, b)
  return out
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export interface AvoidHit {
  /** Where: "title" or "chapter N". */
  where: string
  chapter: number | null
  term: string
}

/** A deterministic, case-insensitive whole-word scan of the parts for the avoid list. One hit per term and part. */
export function scanAvoid(avoid: string[], parts: { where: string; chapter: number | null; text: string }[]): AvoidHit[] {
  const hits: AvoidHit[] = []
  for (const term of avoid) {
    const t = term.trim()
    if (!t) continue
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(t).replace(/\s+/g, '\\s+')}(?![\\p{L}\\p{N}])`, 'iu')
    for (const p of parts) if (re.test(p.text)) hits.push({ where: p.where, chapter: p.chapter, term: t })
  }
  return hits
}

/** The avoid scan of a book (title and chapters, or only the given chapters), empty for a book with no line or no avoid list. */
export async function bookAvoidHits(
  dataDir: string,
  slug: string,
  book: { title: string },
  chapters: { n: number; title: string; body: string }[],
  onlyChapters?: number[]
): Promise<AvoidHit[]> {
  const bl = await bookLine(dataDir, slug)
  if (!bl?.ref?.avoid.length || bl.line.avoidOff) return []
  const parts: { where: string; chapter: number | null; text: string }[] = chapters
    .filter((c) => !onlyChapters || onlyChapters.includes(c.n))
    .map((c) => ({ where: `chapter ${c.n}`, chapter: c.n, text: `${c.title}\n${c.body}` }))
  if (!onlyChapters) parts.unshift({ where: 'title', chapter: null, text: book.title })
  return scanAvoid(bl.ref.avoid, parts)
}
