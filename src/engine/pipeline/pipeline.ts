import { promises as fs } from 'node:fs'
import { parseMd } from '../../shared/md'
import { displayAuthor } from '../../shared/byline'
import { COVER_HEIGHT, COVER_WIDTH, coverGenre, genreClass, writeCoverHtml } from '../publish/cover'
import type { Scheduler } from '../queue/scheduler'
import { advance, chaptersToRewrite, needsResearch, reviewersFor, TERMINAL_STAGES, THREAD_CHECK } from './advance'
import { findMarkers } from '../research/markers'
import type { BookState, ChapterScores, ReviewSummary } from './advance'
import { countBooksInProgress, countInProgress } from './books'
import type { BookStore } from './books'
import { bookRefs } from '../store/series'
import { eligibleTopics, pickNext, registerHandlers } from './handlers'
import { registerLongHandlers } from './longHandlers'
import { registerNonfictionHandlers } from './nonfiction'
import { unmergedNotes as unmergedNotesOf } from './nfcontext'
import { registerHumanizerHandlers } from './humanizerHandlers'
import { FactBase } from '../memory/factbase'
import { registerResearchHandlers } from './researchHandlers'
import { parseScreenplay, runtimeOf } from '../publish/screenplay'
import type { PipelineDeps } from './handlers'
import { lineBlocks } from './lines'
import type { JobStore } from '../queue/jobs'
import type { IdeaFile } from '../store/ideas'

export interface PipelineOptions extends Omit<PipelineDeps, 'requestCover' | 'kick' | 'factbase'> {
  scheduler: Scheduler
  /** Called when something about a book changed that the UI should hear about (a cover finished, ...). */
  bookChanged?: (slug: string) => void
  /** True when Electron main can render cover HTML to PNG (the engine runs as a utilityProcess). */
  coverRenderer: boolean
  /** Interval of the factory tick in ms. Default 5000. */
  tickMs?: number
  /** True when an agent of this role is hired (agents/). The humanizer pass is skipped while there is none. */
  hasAgent(role: string): boolean
}

/**
 * The factory around the books: advances every book after each job, starts new books up to the limit,
 * fills the idea bucket when it runs low, and asks for cover renders.
 */
export class Pipeline {
  private chain: Promise<unknown> = Promise.resolve()
  private timer: NodeJS.Timeout | undefined
  private queuedTick = false
  private stopped = false
  private warned = new Set<string>()
  /** Books with `paused: true` in book.md, refreshed every tick (so a hand edit counts too). */
  readonly pausedBooks = new Set<string>()
  private readonly deps: PipelineDeps

  constructor(private readonly o: PipelineOptions) {
    this.deps = { ...o, factbase: new FactBase(o.books), requestCover: (slug) => this.requestCover(slug), kick: () => this.kick() }
    registerHandlers(o.scheduler, this.deps)
    registerLongHandlers(o.scheduler, this.deps)
    registerResearchHandlers(o.scheduler, this.deps)
    registerNonfictionHandlers(o.scheduler, this.deps)
    registerHumanizerHandlers(o.scheduler, this.deps)
  }

  private get books(): BookStore {
    return this.o.books
  }
  private get jobs(): JobStore {
    return this.o.jobs
  }

  async start(): Promise<void> {
    await this.scanCovers()
    this.kick()
    this.timer = setInterval(() => this.kick(), this.o.tickMs ?? 5000)
    this.timer.unref?.()
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    await this.chain
  }

  /** Runs one factory tick soon. Ticks never overlap, and several requests collapse into one. */
  kick(): void {
    if (this.queuedTick || this.stopped) return
    this.queuedTick = true
    this.chain = this.chain.then(async () => {
      this.queuedTick = false
      try {
        await this.tick()
      } catch (err) {
        this.o.log(`pipeline tick failed: ${(err as Error).message}`)
      }
    })
  }

  /**
   * Continues a failed book: its failed jobs go back to the queue with their attempts reset, and the book
   * returns to the stage it failed in. Runs between ticks. Returns false when the book isn't failed.
   */
  retryBook(slug: string): Promise<boolean> {
    const run = this.chain.then(async () => {
      const b = await this.books.read(slug)
      if (!b || b.data.stage !== 'failed') return false
      const ids = (await this.failedByBook()).get(slug) ?? []
      for (const id of ids) await this.jobs.retry(id)
      const stage = retryStage(b.data.failed_from, ids)
      await this.books.update(slug, (d) => {
        delete d.failed_from
        return { stage, reasons: [] }
      })
      if (b.data.topic) await this.o.topics.adjust(b.data.topic, { inProgress: 1 })
      this.o.emit({ type: 'book.stage', book: slug, stage })
      this.o.log(`book ${slug} retried from ${stage}: ${ids.length ? ids.join(', ') : 'no failed jobs'} back in the queue`)
      return true
    })
    this.chain = run.catch(() => undefined)
    return run.then((ok) => {
      if (ok) this.kick()
      return ok
    })
  }

  /**
   * Gives a rejected or a published book one more round. `rewrite`: the chapters (the given ones, or the ones the round's reviews name,
   * see `chaptersToRewrite`) are rewritten as round r+1, then reviewed again. `review`: the book is reviewed again as round r+1, with
   * no rewrite. `extra_rounds` in book.md goes up by one, so the book may have that round, and the publisher then decides again.
   * A published book without given chapters rewrites only the chapters its last reviews named (pass or revise), and is refused when
   * they named none: a whole published book is never rewritten by accident. Its EPUB and article page stay in out/ until it is
   * published again. Runs between ticks. Returns the error text when the book can't be reopened.
   */
  reopenBook(slug: string, mode: 'rewrite' | 'review', chapters?: number[]): Promise<{ ok: true; stage: string; round: number; chapters: number[] } | { ok: false; error: string }> {
    const run = this.chain.then(async () => {
      const b = await this.books.read(slug)
      if (!b) return { ok: false as const, error: `no book "${slug}"` }
      if (b.data.stage !== 'rejected' && b.data.stage !== 'published') return { ok: false as const, error: `"${slug}" is not a rejected or published book (stage: ${b.data.stage})` }
      const wasPublished = b.data.stage === 'published'
      const state = await this.loadState(slug, new Map())
      if (!state) return { ok: false as const, error: `book "${slug}" can't be read (its format is unknown or it has no outline yet)` }
      const total = state.outlineChapters ?? 0
      const r = b.data.round
      const next = r + 1
      let list: number[] = []
      let tension: number[] = []
      if (mode === 'rewrite') {
        if (chapters?.length) {
          const bad = chapters.filter((n) => !Number.isInteger(n) || n < 1 || n > total)
          if (bad.length) return { ok: false as const, error: `chapters ${bad.join(', ')} are not in the book (it has ${total})` }
          list = [...new Set(chapters)].sort((a, c) => a - c)
        } else if (wasPublished) {
          const keys = state.format.long ? [...reviewersFor(state.format), THREAD_CHECK] : reviewersFor(state.format)
          const named = keys.flatMap((role) => state.reviews.get(`${role}:${r}`)?.chapters ?? []).filter((n) => n >= 1 && n <= total)
          if (!named.length) return { ok: false as const, error: `give the chapters to rewrite (a published book's reviews named none)` }
          list = [...new Set(named)].sort((a, c) => a - c)
        } else {
          const keys = state.format.long ? [...reviewersFor(state.format), THREAD_CHECK] : reviewersFor(state.format)
          const revise = keys.flatMap((role) => {
            const rev = state.reviews.get(`${role}:${r}`)
            return rev && rev.verdict === 'revise' ? [{ role, rev }] : []
          })
          const picked = chaptersToRewrite(state, revise, total)
          list = picked.chapters
          tension = picked.flat
        }
      }
      await this.books.update(slug, (d) => {
        delete d.score
        delete d.scores
        return {
          stage: mode === 'rewrite' ? 'rewriting' : 'reviewing',
          round: next,
          rewrite_chapters: list,
          tension_rewrite: tension,
          extra_rounds: Number(d.extra_rounds ?? 0) + 1,
          reasons: [],
          ...(wasPublished ? { reopened_from: 'published', published_before: typeof d.published === 'string' ? d.published : null } : {})
        }
      })
      if (b.data.topic) await this.o.topics.adjust(b.data.topic, wasPublished ? { done: -1, inProgress: 1 } : { inProgress: 1 })
      const stage = mode === 'rewrite' ? 'rewriting' : 'reviewing'
      this.o.emit({ type: 'book.stage', book: slug, stage })
      this.o.log(`book ${slug} reopened for a ${mode} round ${next}${mode === 'rewrite' ? ` of chapters ${list.join(', ')}` : ''}`)
      return { ok: true as const, stage, round: next, chapters: list }
    })
    this.chain = run.catch(() => undefined)
    return run.then((res) => {
      if (res.ok) this.kick()
      return res
    })
  }

  /**
   * Merges a non-fiction book's research notes the fact base has not taken yet, at any stage (a published book too: its text and
   * references do not change, only `factbase/`). Returns the job id, or null when there is nothing to merge. Throws for a fiction book.
   */
  async refreshFactbase(slug: string): Promise<{ queued: string | null; unmerged: number }> {
    const b = await this.books.read(slug)
    if (!b) throw new Error(`no book "${slug}"`)
    const format = this.o.getFormats().find((f) => f.id === b.data.format)
    if (!format?.nonfiction && b.data.article !== true) throw new Error(`"${slug}" is not a non-fiction book or an article: only those have a fact base`)
    const unmerged = (await unmergedNotesOf(this.deps, slug)).length
    if (unmerged === 0) return { queued: null, unmerged }
    const id = `${slug}--factbase--refresh--manual${Date.now()}`
    await this.jobs.enqueue({ id, task: 'factbase_update', role: 'archivist', book: slug, unit: 'refresh', round: b.data.round, locks: [`bible:${slug}`], requested_by: 'you' })
    this.kick()
    return { queued: id, unmerged }
  }

  /** Pauses or resumes one book: its queued jobs wait while it is paused, jobs already running finish. */
  async setBookPaused(slug: string, paused: boolean): Promise<boolean> {
    if (!(await this.books.read(slug))) return false
    await this.books.update(slug, () => ({ paused }))
    if (paused) this.pausedBooks.add(slug)
    else this.pausedBooks.delete(slug)
    this.o.log(`book ${slug} ${paused ? 'paused' : 'resumed'}`)
    return true
  }

  /** Waits until the ticks asked for so far have run. For tests. */
  async idle(): Promise<void> {
    await this.chain
  }

  // ---- state ----

  async loadState(slug: string, failedByBook: Map<string, string[]>): Promise<BookState | null> {
    const book = await this.books.read(slug)
    if (!book) return null
    const d = book.data
    const format = this.o.getFormats().find((f) => f.id === d.format)
    if (!format) return null
    const outline = await this.books.outline(slug)
    const chapterFiles = await this.books.chapters(slug)
    const chapters = new Map(chapterFiles.map((c) => [c.n, c.round]))
    const total = outline ? outline.chapters.length : 0

    let acts: { n: number; chapters: number[] }[] = format.long ? (await this.books.acts(slug)).map((a) => ({ n: a.n, chapters: a.chapters })) : []
    if (format.long && acts.length === 0 && total > 0) acts = [{ n: 1, chapters: [...Array(total).keys()].map((i) => i + 1) }]
    const actChapters = (n: number) => acts.find((a) => a.n === n)?.chapters ?? []

    const chapterScores = new Map<number, ChapterScores>()
    const reviewResearch = new Map<number, string[]>()
    const checkResearch = new Map<number, string[]>()
    const strings = (v: unknown) => (Array.isArray(v) ? (v as unknown[]).map(String) : [])
    const reviews = new Map<string, ReviewSummary>()
    const actReviewFiles = new Set<string>()
    const perAct = new Map<string, { verdicts: ReviewSummary[]; acts: number[] }>()
    const chapterChecks = new Map<number, ReviewSummary>()
    let outlineReview: ReviewSummary | null = null
    const actReviews = new Set<number>()
    const list = async (dir: string) => {
      try {
        return (await fs.readdir(this.books.file(slug, dir))).filter((f) => f.endsWith('.md'))
      } catch {
        return []
      }
    }
    const nums = (v: unknown) => (Array.isArray(v) ? (v as unknown[]).map(Number).filter(Number.isFinite) : [])
    for (const f of await list('reviews')) {
      const doc = parseMd(await fs.readFile(this.books.file(slug, 'reviews', f), 'utf8'))
      const verdict: 'pass' | 'revise' = doc.data.verdict === 'pass' ? 'pass' : 'revise'
      const kind = String(doc.data.kind ?? '')
      const asked = strings(doc.data.research_jobs)
      if (asked.length && kind === 'review') reviewResearch.set(Number(doc.data.round ?? 0), [...(reviewResearch.get(Number(doc.data.round ?? 0)) ?? []), ...asked])
      if (asked.length && kind === 'chapter-check') checkResearch.set(Number(doc.data.n), asked)
      if (kind === 'outline-review') outlineReview = { verdict, chapters: [] }
      else if (kind === 'chapter-check') {
        chapterChecks.set(Number(doc.data.n), { verdict, chapters: [Number(doc.data.n)] })
        const c = Number((doc.data.scores as Record<string, unknown> | undefined)?.continuity)
        if (Number.isFinite(c)) chapterScores.set(Number(doc.data.n), { ...chapterScores.get(Number(doc.data.n)), continuity: c })
      }
      else if (kind === 'act-review') actReviews.add(Number(doc.data.act))
      else if (typeof doc.data.unit === 'string' && /^act\d+$/.test(doc.data.unit)) {
        const act = Number(doc.data.unit.slice(3))
        actReviewFiles.add(`${doc.data.role}:${act}:${doc.data.round}`)
        const key = `${doc.data.role}:${doc.data.round}`
        const e = perAct.get(key) ?? { verdicts: [], acts: [] }
        // a revise that names no chapters is picked down to the weakest chapters of that act (see chaptersToRewrite)
        const named = nums(doc.data.chapters)
        e.verdicts.push({ verdict, chapters: named, scope: verdict === 'revise' && named.length === 0 ? actChapters(act) : [] })
        e.acts.push(act)
        perAct.set(key, e)
      } else {
        reviews.set(`${doc.data.role}:${doc.data.round}`, { verdict, chapters: nums(doc.data.chapters) })
      }
    }
    for (const [key, e] of perAct) {
      if (new Set(e.acts).size < acts.length) continue // not every act has been reviewed yet
      reviews.set(key, {
        verdict: e.verdicts.some((v) => v.verdict === 'revise') ? 'revise' : 'pass',
        chapters: [...new Set(e.verdicts.flatMap((v) => v.chapters))].sort((a, b) => a - b),
        scope: [...new Set(e.verdicts.flatMap((v) => v.scope ?? []))].sort((a, b) => a - b)
      })
    }

    const settled = new Set<number>()
    const actSummaries = new Set<number>()
    for (const f of await list('summaries')) {
      const m = /^(ch|act)-(\d+)\.md$/.exec(f)
      if (!m) continue
      const doc = parseMd(await fs.readFile(this.books.file(slug, 'summaries', f), 'utf8'))
      if (m[1] === 'act') actSummaries.add(Number(m[2]))
      else if (doc.data.indexed === true) settled.add(Number(m[2]))
    }
    // research: the architect's plan, the writer's prep per chapter, the markers still in the text, and which research jobs are running
    const planText = await this.books.readText(slug, 'research-plan.md')
    const researchPlan = planText
      ? { jobs: ((parseMd(planText).data.questions as { job?: string | null }[] | undefined) ?? []).map((q) => q.job).filter((j): j is string => typeof j === 'string') }
      : null
    const prep = new Map<number, string[]>()
    for (const f of await list('reports')) {
      const m = /^prep-ch-(\d+)\.md$/.exec(f)
      if (!m) continue
      const doc = parseMd(await fs.readFile(this.books.file(slug, 'reports', f), 'utf8'))
      prep.set(Number(m[1]), ((doc.data.questions as { job?: string | null }[] | undefined) ?? []).map((q) => q.job).filter((j): j is string => typeof j === 'string'))
    }
    const markers = new Map<number, string[]>()
    for (const c of chapterFiles) {
      if (c.fixes.includes('res')) continue
      const qs = findMarkers(c.body).map((m) => m.question)
      if (qs.length) markers.set(c.n, qs)
    }
    const researchPending = new Set<string>()
    for (const state of ['queued', 'running'] as const) for (const id of await this.jobs.ids(state)) if (id.startsWith('research--')) researchPending.add(id)
    // non-fiction: late research the fact base has not merged, and the refresh jobs of this book
    const unmergedNotes = format.nonfiction ? (await unmergedNotesOf(this.deps, slug)).length : 0
    const refreshJobs = new Map<string, string>()
    if (format.nonfiction) {
      for (const state of ['queued', 'running', 'done'] as const) for (const id of await this.jobs.ids(state)) if (id.startsWith(`${slug}--factbase--refresh--`)) refreshJobs.set(id, state)
    }
    const factory = this.o.getFactory()
    const genreText = `${d.genre ?? ''} ${d.topic_name ?? ''}`.toLowerCase()
    const adaptation = typeof d.source_book === 'string' && d.source_book !== ''
    const prepEnabled = !adaptation && needsResearch(format) && (format.research_prep || format.nonfiction || factory.research_prep_genres.some((g) => g.trim() && genreText.includes(g.trim().toLowerCase())))
    const tensionDoc = await this.books.readText(slug, 'reports', 'tension.md')
    const tensionData = tensionDoc ? parseMd(tensionDoc).data : {}
    for (const [c, v] of Object.entries((tensionData.tension as Record<string, number> | undefined) ?? {})) {
      if (Number.isFinite(Number(v))) chapterScores.set(Number(c), { ...chapterScores.get(Number(c)), tension: Number(v) })
    }
    const flatChapters = ((tensionData.flat_stretches as [number, number][] | undefined) ?? []).flatMap(([a, b]) => Array.from({ length: Number(b) - Number(a) + 1 }, (_, i) => Number(a) + i))
    const outlineText = await this.books.readText(slug, 'outline.md')
    // the humanizer pass: the format and the book allow it, and a humanizer is hired (else it is skipped, with one line in the log)
    const wantsHumanize = format.humanize !== false && d.humanize !== false
    const hired = this.o.hasAgent('humanizer')
    if (wantsHumanize && !hired && !this.warned.has(`humanizer:${slug}`)) {
      this.warned.add(`humanizer:${slug}`)
      this.o.log(`no humanizer is hired: "${d.title}" (${slug}) goes without the humanizer pass. Hire one (role humanizer) to get it, or set \`humanize: false\` in book.md to silence this.`)
    }
    return {
      slug,
      stage: d.stage,
      round: d.round,
      rewriteChapters: d.rewrite_chapters,
      extraRounds: d.extra_rounds,
      writerFamily: d.writer_family,
      writerAgent: d.writer_agent,
      format,
      quality: this.o.getQuality(),
      hasPitch: (await this.books.pitch(slug)) !== null,
      outlineChapters: outline ? outline.chapters.length : null,
      outlineRound: outlineText ? Number(parseMd(outlineText).data.round ?? 0) : 0,
      acts,
      chapters,
      fixes: new Map(chapterFiles.map((c) => [c.n, c.fixes])),
      totalWords: chapterFiles.reduce((n, c) => n + c.words, 0),
      ...(format.screenplay ? { totalSeconds: chapterFiles.reduce((n, c) => n + runtimeOf([parseScreenplay(c.body)]), 0) } : {}),
      targetWords: typeof d.target_words === 'number' ? d.target_words : undefined,
      chapterWords: new Map(chapterFiles.map((c) => [c.n, c.words])),
      lengthGate: (d.length_gate as { status: string; words?: number } | undefined) ?? null,
      reviews,
      actReviewFiles,
      outlineReview,
      chapterChecks,
      settled,
      actSummaries,
      actReviews,
      repetitionReport: (await this.books.readText(slug, 'reports', 'repetition.md')) !== null,
      chapterScores,
      flatChapters,
      researchPlan,
      researchPending,
      prepEnabled,
      prep,
      markers,
      reviewResearch,
      checkResearch,
      failedJobs: failedByBook.get(slug) ?? [],
      nonfiction: format.nonfiction,
      unmergedNotes,
      refreshJobs,
      factbase: format.nonfiction ? await this.deps.factbase.doneChapters(slug) : new Set<number>(),
      adaptation,
      humanize: wantsHumanize && hired,
      humanized: new Map(chapterFiles.flatMap((c) => (c.humanized === undefined ? [] : [[c.n, c.humanized] as [number, number]])))
    }
  }

  private async failedByBook(): Promise<Map<string, string[]>> {
    const map = new Map<string, string[]>()
    for (const j of await this.jobs.list('failed')) {
      // a research question that could not be answered never fails the book: the writer goes on without the notes
      if (!j.data.book || j.data.task === 'research') continue
      map.set(j.data.book, [...(map.get(j.data.book) ?? []), j.id])
    }
    return map
  }

  /** Applies `advance` to one book. */
  async advanceBook(slug: string, failed?: Map<string, string[]>, depth = 0): Promise<void> {
    const state = await this.loadState(slug, failed ?? (await this.failedByBook()))
    if (!state) return
    const plan = advance(state)
    if (Object.keys(plan.patch).length > 0) {
      const before = state.stage
      await this.books.update(slug, () => plan.patch)
      const stage = plan.patch.stage as string | undefined
      if (stage && stage !== before) {
        this.o.emit({ type: 'book.stage', book: slug, stage })
        if (stage === 'failed') {
          const b = await this.books.read(slug)
          if (b?.data.topic) await this.o.topics.adjust(b.data.topic, { inProgress: -1 })
          this.o.log(`book ${slug} failed: ${(plan.patch.reasons as string[] | undefined)?.join('; ')}`)
        }
      }
    }
    for (const { body, ...job } of plan.jobs) await this.jobs.enqueue(job, body ?? '')
    // a plan that only records something (a gate result) is followed by the next step at once
    if (plan.jobs.length === 0 && Object.keys(plan.patch).length > 0 && depth < 4) await this.advanceBook(slug, failed, depth + 1)
  }

  // ---- the factory tick ----

  async tick(): Promise<void> {
    const failed = await this.failedByBook()
    const only = this.o.onlyIdea?.()
    for (const slug of await this.books.slugs()) {
      const b = await this.books.read(slug)
      if (b?.data.paused === true) this.pausedBooks.add(slug)
      else if (b) this.pausedBooks.delete(slug)
      if (!b || TERMINAL_STAGES.has(b.data.stage)) continue
      if (only && b.data.idea !== only) continue // a single-idea run leaves the other books alone
      await this.advanceBook(slug, failed)
    }
    if (this.o.getFactory().paused) return
    if (only) {
      await this.startBooks(only)
      return
    }
    await this.fillIdeas()
    await this.startBooks()
  }

  /** Books that are neither published, rejected nor failed. A folder whose book.md can't be read right now (being written) counts as in progress. */
  countInProgress(): Promise<number> {
    return countBooksInProgress(this.books)
  }

  private warnOnce(key: string, message: string): void {
    if (this.warned.has(key)) return
    this.warned.add(key)
    this.o.log(`warning: ${message}`)
    this.o.emit({ type: 'engine.warning', message })
  }

  private async pendingJobs(task: string, idea?: string): Promise<number> {
    let n = 0
    for (const state of ['queued', 'running'] as const) for (const j of await this.jobs.list(state)) if (j.data.task === task && (!idea || j.data.idea === idea)) n++
    return n
  }

  private async jobCount(prefix: string): Promise<{ all: number; failed: number }> {
    let all = 0
    for (const s of ['queued', 'running', 'done', 'failed'] as const) all += (await this.jobs.ids(s)).filter((i) => i.startsWith(prefix)).length
    return { all, failed: (await this.jobs.ids('failed')).filter((i) => i.startsWith(prefix)).length }
  }

  /**
   * Failed `eic--start--` jobs, counted per story (the job's `idea`) and, for starts with no story, together.
   * A failure older than the story's last edit does not count: editing the story makes it eligible again. A story that is gone counts nothing.
   */
  private async startFailures(ideas: IdeaFile[]): Promise<{ stories: Map<string, number>; shared: number }> {
    const stories = new Map<string, number>()
    let shared = 0
    const mtime = async (file: string) => (await fs.stat(file).catch(() => null))?.mtimeMs ?? 0
    for (const id of (await this.jobs.ids('failed')).filter((i) => i.startsWith('eic--start--'))) {
      const j = await this.jobs.read('failed', id).catch(() => null)
      if (!j) continue
      const slug = j.data.idea
      if (!slug) {
        shared++
        continue
      }
      const idea = ideas.find((i) => i.slug === slug)
      if (!idea) continue
      if ((await mtime(this.jobs.file('failed', id))) < (await mtime(idea.file))) continue
      stories.set(slug, (stories.get(slug) ?? 0) + 1)
    }
    return { stories, shared }
  }

  private async fillIdeas(): Promise<void> {
    const formats = this.o.getFormats()
    const topics = await this.o.topics.read()
    const open = await this.o.ideas.open()
    const eligible = eligibleTopics(topics, formats)
    if (eligible.length === 0) {
      if (!open.some((i) => i.data.source === 'user')) {
        this.warnOnce('nothing-to-write', 'no topic is active and there is no idea of yours in ideas/. Set `active: yes` for a topic in topics.md, or add an idea file to ideas/.')
      }
      return
    }
    if (open.length >= this.o.getFactory().idea_low_water_mark) return
    if ((await this.pendingJobs('generate_ideas')) > 0) return
    const { all, failed } = await this.jobCount('ideas--generate--')
    if (failed >= 3) {
      this.warnOnce('ideas-failing', 'the idea generator failed 3 times. Not trying again until the failed jobs in jobs/failed/ are removed.')
      return
    }
    await this.jobs.enqueue({ id: `ideas--generate--b${all + 1}--r0`, task: 'generate_ideas', role: 'idea-generator', requested_by: 'engine' })
  }

  private async startBooks(only?: string): Promise<void> {
    const factory = this.o.getFactory()
    // pending first, books second: a start job that finishes in between is then counted as a book (never missed)
    // a single-idea run counts only that idea's start jobs and books: the others never run, so they must not hold it back
    const pending = await this.pendingJobs('start_book', only)
    const open = await countInProgress(this.books, only)
    // books and articles have separate limits: a full set of articles never holds a book back, and the other way round
    const room = { books: open.books < factory.max_books_in_progress, articles: open.articles < factory.max_articles_in_progress }
    if ((!room.books && !room.articles) || pending > 0) return
    const ideas = (await this.o.ideas.list()).filter((i) => !only || i.slug === only)
    // a story whose start failed 3 times is skipped (the others still start); a start with no story (a topic) has one shared count
    const { stories: failedStories, shared: failedShared } = await this.startFailures(ideas)
    const skip = new Set<string>()
    for (const [slug, n] of failedStories) {
      if (n < 3) continue
      skip.add(slug)
      this.warnOnce(`start-failing:${slug}`, `starting the story "${ideas.find((i) => i.slug === slug)?.title ?? slug}" failed ${n} times. It is skipped; the other stories still start. Remove its failed jobs in jobs/failed/ (eic--start--*) or edit the story to try it again.`)
    }
    // a story whose line file or reference is missing does not start (SCP-76); the idea list shows the reason
    for (const [slug, b] of await lineBlocks(this.o.dataDir, ideas)) {
      skip.add(slug)
      this.warnOnce(`line-block:${slug}`, `the story "${ideas.find((i) => i.slug === slug)?.title ?? slug}" does not start: ${b.reason}. Fix: ${b.fix}.`)
    }
    const pick = pickNext(ideas, await this.o.topics.read(), this.o.getFormats(), await bookRefs(this.o.books), room, undefined, skip, !only)
    if (!pick) {
      const topics = await this.o.topics.read()
      if (eligibleTopics(topics, this.o.getFormats()).length > 0) {
        this.warnOnce('targets-reached', 'no new book starts: every active topic has reached its target (books in progress count toward it, and they go on). Raise a target in topics.md or switch on another topic.')
      }
      return
    }
    if (!pick.idea && failedShared >= 3) {
      this.warnOnce('start-failing', 'starting a book (no story, from a topic) failed 3 times. Not trying again until the failed jobs in jobs/failed/ are removed.')
      return
    }
    const { all } = await this.jobCount('eic--start--')
    await this.jobs.enqueue({
      id: `eic--start--n${all + 1}--r0`,
      task: 'start_book',
      role: 'editor-in-chief',
      locks: ['factory:start'],
      // the story's own models (add_story {models}) apply to this job: the book it makes does not exist yet
      ...(pick.idea ? { idea: pick.idea.slug, label: `start "${pick.idea.title}"` } : {}),
      requested_by: pick.idea?.data.source === 'user' ? 'you' : 'engine'
    })
  }

  // ---- covers ----

  async requestCover(slug: string): Promise<void> {
    const b = await this.books.read(slug)
    // an article has no cover
    if (!b || b.data.article === true) return
    if (!this.o.coverRenderer) {
      await this.books.update(slug, () => ({ cover_png: 'pending' }))
      return
    }
    await this.books.update(slug, () => ({ cover_png: 'requested' }))
    this.o.emit({
      type: 'cover.render',
      book: slug,
      htmlPath: this.books.file(slug, 'out', 'cover.html'),
      outPath: this.books.file(slug, 'out', 'cover.png'),
      width: COVER_WIDTH,
      height: COVER_HEIGHT
    })
  }

  /** On start under Electron: render the covers that were left pending. */
  async scanCovers(): Promise<void> {
    if (!this.o.coverRenderer) return
    for (const slug of await this.books.slugs()) {
      const b = await this.books.read(slug)
      if (b && b.data.article !== true && (b.data.cover_png === 'pending' || b.data.cover_png === 'requested') && b.data.stage === 'published') await this.requestCover(slug)
    }
  }

  /** The renderer answered. On success the EPUB is rebuilt with the cover image. */
  async coverRendered(slug: string, ok: boolean, error?: string): Promise<void> {
    const b = await this.books.read(slug)
    if (!b) return
    if (!ok) {
      this.o.log(`cover render for ${slug} failed: ${error ?? 'unknown error'}`)
      await this.books.update(slug, () => ({ cover_png: 'failed' }))
      return
    }
    try {
      await fs.access(this.books.file(slug, 'out', 'cover.png'))
    } catch {
      this.o.log(`cover render for ${slug} said ok but out/cover.png is missing`)
      await this.books.update(slug, () => ({ cover_png: 'failed' }))
      return
    }
    await this.books.buildEpubFile(slug)
    await this.books.update(slug, () => ({ cover_png: 'done' }))
    this.o.bookChanged?.(slug)
    this.o.log(`cover for ${slug} rendered, EPUB rebuilt`)
  }

  /**
   * Draws a published book's cover again: out/cover.html from templates/cover.html and book.md (so a changed
   * template or title shows), then the PNG. The old PNG is removed first, so the EPUB and the reader never show a
   * cover with an old title; they are rebuilt now and again when the new PNG is there.
   */
  async remakeCover(slug: string): Promise<boolean> {
    const b = await this.books.read(slug)
    if (!b || b.data.stage !== 'published') return false
    const d = b.data
    // an article has no cover: its page is written again (a new headline shows)
    if (d.article === true) {
      await this.books.buildArticle(slug)
      return true
    }
    await writeCoverHtml(this.o.dataDir, slug, {
      title: d.title,
      author: displayAuthor(d) ?? 'Unknown',
      genre: coverGenre(d) ?? '',
      year: Number(d.year ?? new Date().getFullYear()),
      genreClass: typeof d.genre_class === 'string' ? d.genre_class : genreClass({ topicName: d.topic_name, format: d.format })
    })
    await fs.rm(this.books.file(slug, 'out', 'cover.png'), { force: true })
    await this.books.buildEpubFile(slug)
    await this.requestCover(slug)
    this.o.log(`remaking the cover of ${slug}`)
    return true
  }

  /** Gives a published book a new title. Its folder, slug and EPUB file name stay; the cover, EPUB and reader are made again. */
  async renameBook(slug: string, title: string): Promise<boolean> {
    const clean = title.replace(/\s+/g, ' ').trim()
    const b = await this.books.read(slug)
    if (!clean || clean.length > 200 || !b || b.data.stage !== 'published') return false
    if (clean !== b.data.title) {
      await this.books.update(slug, () => ({ title: clean, ...(b.data.article === true ? { headline: clean } : {}) }))
      this.o.log(`renamed ${slug}: "${b.data.title}" is now "${clean}"`)
    }
    return this.remakeCover(slug)
  }
}


/**
 * The stage a retried book continues from: the one it failed in, or, for a book that failed before that was
 * recorded, a guess from its failed jobs. `advance` corrects the other stages by itself, but it needs these three.
 */
export function retryStage(failedFrom: unknown, failedJobs: string[]): string {
  if (typeof failedFrom === 'string' && failedFrom && failedFrom !== 'failed') return failedFrom
  const tasks = failedJobs.map((id) => id.split('--')[1] ?? '')
  // round rewrites end in --r<n>; the length-gate (--len) and continuity (--chk) rewrites belong to drafting
  if (failedJobs.some((id) => /--rewrite--.*--r\d+$/.test(id))) return 'rewriting'
  if (tasks.includes('publish')) return 'publishing'
  if (tasks.includes('review')) return 'reviewing'
  return 'drafting'
}
