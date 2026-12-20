/** Stories with choices: the reader picks what happens at the end of a chapter, and each choice leads to a later chapter. */

export interface Choice {
  text: string
  /** The chapter this choice leads to. */
  to: number
}

export interface BranchChapter {
  n: number
  title: string
  summary: string
  /** The choices at the end of the chapter. None: the chapter is an ending. */
  choices?: Choice[]
  /** For an ending: a few words on how it ends. */
  ending?: string
  /** An adaptation: the chapters of the source book this chapter is made from. */
  source_chapters?: number[]
}

/** At most this many choices end a chapter. */
export const MAX_CHOICES = 3

/**
 * Cleans the chapter map of a story with choices and checks it can be read: a choice leads to a later chapter
 * (bad ones are dropped), a chapter without choices is an ending, every chapter is reached from chapter 1,
 * there are at least two endings and at least one real choice. Throws with the reason when the map is broken.
 */
export function checkBranches(chapters: BranchChapter[]): BranchChapter[] {
  const count = chapters.length
  const out = chapters.map((c): BranchChapter => {
    const seen = new Set<number>()
    const choices: Choice[] = []
    for (const ch of c.choices ?? []) {
      const to = Math.round(Number(ch.to))
      const text = String(ch.text ?? '').replace(/\s+/g, ' ').trim()
      if (!text || !Number.isFinite(to) || to <= c.n || to > count || seen.has(to)) continue
      seen.add(to)
      choices.push({ text, to })
    }
    const { choices: _c, ending: _e, ...rest } = c
    return choices.length ? { ...rest, choices: choices.slice(0, MAX_CHOICES) } : { ...rest, ending: c.ending?.trim() || 'an ending' }
  })
  const reached = new Set([1])
  for (const c of out) if (reached.has(c.n)) for (const ch of c.choices ?? []) reached.add(ch.to)
  const lost = out.filter((c) => !reached.has(c.n)).map((c) => c.n)
  if (lost.length) throw new Error(`no choice leads to chapter(s) ${lost.join(', ')}: every chapter but the first must be reached by a choice from an earlier chapter`)
  const endings = out.filter((c) => !c.choices).map((c) => c.n)
  if (endings.length < 2) throw new Error(`the story with choices needs at least two endings (chapters without choices), but only chapter(s) ${endings.join(', ') || 'none'} have none`)
  if (!out.some((c) => (c.choices?.length ?? 0) >= 2)) {
    const single = out.filter((c) => c.choices).map((c) => c.n)
    throw new Error(`the story with choices has no chapter that ends with two or more choices (chapter(s) ${single.join(', ')} have only one)`)
  }
  return out
}

/** True when the outline's chapters carry choices (a story with choices). */
export const isBranching = (chapters: BranchChapter[]) => chapters.some((c) => (c.choices?.length ?? 0) > 0)

/** The chapters a reader can pass through before chapter `n` (every chapter with a path to it). */
export function ancestors(chapters: BranchChapter[], n: number): Set<number> {
  const found = new Set<number>()
  const todo = [n]
  while (todo.length) {
    const at = todo.pop()!
    for (const c of chapters) {
      if (!found.has(c.n) && c.choices?.some((ch) => ch.to === at)) {
        found.add(c.n)
        todo.push(c.n)
      }
    }
  }
  return found
}

/** The choices that lead into chapter `n`. */
export function waysIn(chapters: BranchChapter[], n: number): { from: number; text: string }[] {
  return chapters.flatMap((c) => (c.choices ?? []).filter((ch) => ch.to === n).map((ch) => ({ from: c.n, text: ch.text })))
}

/** Added to a story-with-choices rewrite prompt whose data folder has no `CHOICES:` rule in `_choices.md` (the seed has it). */
export const CHOICES_RULE =
  'If the notes ask you to change what a choice says, end your answer with a line `CHOICES:` and then one line per choice, in the same order: `- <new wording> -> <chapter number>`. Keep where each choice leads. Write nothing after it.'

/**
 * A rewritten chapter of a story with choices may end with a `CHOICES:` line and one line per choice, `- <new wording> -> <chapter>`:
 * the editors asked for the choice to be worded differently. Returns the text without that block, and the choices it held (null when
 * there was no block, or when it holds no readable line). The block is always cut off the text.
 */
export function splitChoicesBlock(text: string): { body: string; choices: Choice[] | null } {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  let at = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^\s*[*_#> ]*CHOICES\s*:[*_ ]*$/i.test(lines[i]!)) {
      at = i
      break
    }
  }
  if (at < 0) return { body: text, choices: null }
  const choices: Choice[] = []
  for (const line of lines.slice(at + 1)) {
    const m = /^\s*(?:[-*\u2022]|\d+[.)])?\s*(.+?)\s*(?:->|\u2192|=>)\s*(?:chapter\s*)?(\d+)\s*\.?\s*$/i.exec(line)
    if (m) choices.push({ text: m[1]!.replace(/^["'\u201c]+|["'\u201d]+$/g, '').replace(/\s+/g, ' ').trim(), to: Number(m[2]) })
  }
  return { body: lines.slice(0, at).join('\n').replace(/\s+$/, ''), choices: choices.length ? choices : null }
}

/** The body of outline.md under its frontmatter: the chapters (with their choices, for a story with choices), in acts for a long book. */
export function renderOutlineBody(chapters: BranchChapter[], acts: { title: string; chapters: number[] }[] | undefined, withChoices: boolean): string {
  return (
    '\n' +
    (acts
      ? acts.map((a) => `## ${a.title}\n\n${a.chapters.map((n) => `${n}. **${chapters[n - 1]!.title}**: ${chapters[n - 1]!.summary}`).join('\n')}`).join('\n\n')
      : chapters.map((c) => `${c.n}. **${c.title}**: ${c.summary}${c.source_chapters?.length ? ` (from source chapter ${c.source_chapters.join(', ')})` : ''}${withChoices ? `\n   - ${endLine(c)}` : ''}`).join('\n')) +
    '\n'
  )
}

/** One line on how a chapter ends: its choices, or that it is an ending. For outlines and the text reviewers read. */
export function endLine(c: Pick<BranchChapter, 'choices' | 'ending'>): string {
  return c.choices?.length ? `Choices: ${c.choices.map((ch) => `"${ch.text}" (to chapter ${ch.to})`).join('; ')}` : `An ending: ${c.ending || 'the story ends here'}`
}

/** What the writer needs to know about one chapter of a story with choices. */
export function chapterPlace(chapters: BranchChapter[], n: number): { ways_in: string; ways_out: string } {
  const c = chapters.find((x) => x.n === n)
  const ins = waysIn(chapters, n)
  return {
    ways_in: n === 1 ? 'This is chapter 1: every reader starts here.' : `Readers come into this chapter from: ${ins.map((i) => `chapter ${i.from}, after choosing "${i.text}"`).join('; ')}.`,
    ways_out: c?.choices?.length
      ? `This chapter ends with a choice. The reader will pick one of: ${c.choices.map((ch) => `"${ch.text}"`).join(', ')}.`
      : `This chapter is an ending (${c?.ending || 'the story ends here'}).`
  }
}
