import { describe, expect, it } from 'vitest'
import type { AgentSummary, BookSummary, EngineEvent, SnapshotEvent } from '../../src/shared/protocol'
import {
  HANDOVER_FADE_MS,
  bookColor,
  budgetLevel,
  budgetPct,
  deviationTooltip,
  limitedLines,
  handoverAlpha,
  providerOf,
  stageColumn
} from '../../src/renderer/store/model'
import { agentsPerBook, countByProvider, countByRole, countStates, createOfficeStore, isDimmed } from '../../src/renderer/store/store'
import { jobToText, mergeJobs, parseLog } from '../../src/renderer/store/logModel'
import { buildShelves, emptiestFirst, groupTopics } from '../../src/renderer/store/shelves'
import { ROOMS, breakCapacity, breakSpot, placeDesks, roomForRole } from '../../src/renderer/office/layout'

const T0 = 1_000_000

function agentSummary(id: string, name: string, role: string, o: Partial<AgentSummary> = {}): AgentSummary {
  return { id, name, role, model: null, resolvedModel: null, pin: null, pinExclusive: false, paused: false, state: 'idle', ...o }
}

export function bookSummary(slug: string, o: Partial<BookSummary> = {}): BookSummary {
  return {
    slug,
    title: slug,
    author: 'Mara',
    topic: { id: 'jfic', name: 'Bedtime' },
    kind: 'juvenile-fiction',
    format: 'bedtime-toddler',
    medium: 'book',
    headline: null,
    standfirst: null,
    articlePage: null,
    stage: 'drafting',
    paused: false,
    modelDeviations: [],
    roleModels: {},
    noLocalFallback: false,
    chaptersWritten: 1,
    chaptersPlanned: 1,
    targetWords: 500,
    round: 0,
    reasons: [],
    team: [],
    steps: [],
    words: 450,
    year: 2026,
    score: null,
    scores: {},
    costUsd: 0,
    rating: null,
    ratingNote: null,
    coverPng: null,
    coverVersion: null,
    coverState: null,
    epub: null,
    readerDir: null,
    readerPages: [],
    publishedAt: null,
    ...o
  }
}

function snapshot(extra: Partial<SnapshotEvent> = {}): EngineEvent {
  return {
    type: 'snapshot',
    dataDir: 'd',
    uptimeMs: 1,
    paused: false,
    agents: [
      agentSummary('w1', 'Mara', 'writer', { resolvedModel: 'deepseek/deepseek-flash' }),
      agentSummary('w2', 'Tobias', 'writer', { resolvedModel: 'deepseek/deepseek-flash' }),
      agentSummary('e1', 'Otto', 'line-editor', { model: 'lmstudio/qwen', resolvedModel: 'lmstudio/qwen' }),
      agentSummary('a1', 'Milo', 'archivist', { paused: true })
    ],
    books: [bookSummary('fox-book', { title: 'Fox Book' })],
    topics: [],
    ideas: [],
    series: [],
    formats: [],
    models: [],
    providers: [],
    roleDefaults: {},
    servers: [],
    limitedModels: [],
    quotaWarnings: [],
    spend: { today: 1.6, month: 6, dailyCap: 2, monthlyCap: 30 },
    running: [],
    settings: { kindleAddress: '', fromAddress: '', smtpHost: '', smtpPort: 587, smtpUser: '', smtpSecure: false, fallbacks: ['deepseek/deepseek-flash', 'strata/qwen3.8-flash-next', 'lmstudio/gemma-4-e4b-it-ultra-uncensored-heretic'], fallbackShared: false, lmstudioParallel: 4, lmstudioContext: 32768, lmstudioTtlMinutes: 60, maxBooksInProgress: 3 },
    secretsSet: [],
    keyNames: [],
    mcp: null,
    at: 'now',
    ...extra
  }
}

function agentState(agent: string, role: string, state: Extract<EngineEvent, { type: 'agent.state' }>['state'], book?: string, task?: string): EngineEvent {
  return { type: 'agent.state', agent, role, state, book, task }
}

describe('counts', () => {
  it('groups states into working, waiting and idle, and breaks them down by role and provider', () => {
    const store = createOfficeStore()
    store.getState().applyEvent(snapshot(), T0)
    store.getState().applyEvent(agentState('w1', 'writer', 'working', 'fox-book', 'draft ch-1'), T0)
    store.getState().applyEvent(agentState('w2', 'writer', 'waiting-provider', 'fox-book'), T0)
    store.getState().applyEvent(agentState('e1', 'line-editor', 'reviewing', 'fox-book'), T0)
    const agents = Object.values(store.getState().agents)
    expect(countStates(agents)).toEqual({ working: 2, waiting: 1, idle: 1, total: 4 })
    expect(countByRole(agents).writer).toEqual({ working: 1, waiting: 1, idle: 0, total: 2 })
    const byProvider = countByProvider(agents)
    expect(byProvider.deepseek?.total).toBe(2)
    expect(byProvider.lmstudio?.working).toBe(1)
    expect(byProvider.default?.idle).toBe(1)
  })

  it('shows a paused agent as paused, which counts as idle', () => {
    const store = createOfficeStore()
    store.getState().applyEvent(snapshot(), T0)
    expect(store.getState().agents.a1?.state).toBe('paused')
    expect(countStates(Object.values(store.getState().agents)).idle).toBe(4)
  })

  it('learns the model from job.started and spend', () => {
    const store = createOfficeStore()
    store.getState().applyEvent(snapshot(), T0)
    store.getState().applyEvent({ type: 'job.started', jobId: 'j', agent: 'a1', task: 'update bible', model: 'lmstudio/nail' }, T0)
    expect(providerOf(store.getState().agents.a1?.model)).toBe('lmstudio')
  })

  it('shows which local servers are off, and stops "checking" when the engine answers', () => {
    const store = createOfficeStore()
    store.getState().applyEvent(snapshot({ servers: [{ id: 'strata', down: true, slots: 1 }, { id: 'lmstudio', down: false, slots: 4 }] }), T0)
    expect(store.getState().servers.find((s) => s.id === 'strata')?.down).toBe(true)
    store.getState().setCheckingServers(true)
    store.getState().applyEvent({ type: 'servers', servers: [{ id: 'strata', down: false, slots: 4 }, { id: 'lmstudio', down: false, slots: 4 }] }, T0)
    expect(store.getState().servers.every((s) => !s.down)).toBe(true)
    expect(store.getState().checkingServers).toBe(false)
  })

  it('follows a fallback to another model, and a web search does not count as the model', () => {
    const store = createOfficeStore()
    store.getState().applyEvent(snapshot(), T0)
    store.getState().applyEvent({ type: 'job.started', jobId: 'j', agent: 'a1', task: 'research', model: 'strata/qwen3.8-flash-next-low' }, T0)
    store.getState().applyEvent({ type: 'job.model', jobId: 'j', agent: 'a1', model: 'lmstudio/gemma-4-e4b-it-ultra-uncensored-heretic' }, T0)
    expect(store.getState().agents.a1?.model).toBe('lmstudio/gemma-4-e4b-it-ultra-uncensored-heretic')
    expect(store.getState().jobs.j?.model).toBe('lmstudio/gemma-4-e4b-it-ultra-uncensored-heretic')
    store.getState().applyEvent({ type: 'spend', provider: 'wikipedia', model: 'search', tokensIn: 0, tokensOut: 0, costUsd: 0, agent: 'a1' }, T0)
    expect(store.getState().agents.a1?.model).toBe('lmstudio/gemma-4-e4b-it-ultra-uncensored-heretic')
    expect(store.getState().jobs.j?.model).toBe('lmstudio/gemma-4-e4b-it-ultra-uncensored-heretic')
  })
})

describe('handover fade', () => {
  it('stays opaque while active, then fades out over the fade time after done', () => {
    const store = createOfficeStore()
    store.getState().applyEvent(snapshot(), T0)
    store.getState().applyEvent({ type: 'handover', from: 'w1', to: 'e1', label: 'review ch-1', jobId: 'j1' }, T0)
    const active = store.getState().handovers[0]!
    expect(handoverAlpha(active, T0 + 60_000)).toBe(1)
    store.getState().applyEvent({ type: 'handover', from: 'w1', to: 'e1', label: 'review ch-1', jobId: 'j1', done: true }, T0 + 1000)
    const done = store.getState().handovers[0]!
    expect(store.getState().handovers).toHaveLength(1)
    expect(done.startedAt).toBe(T0)
    expect(handoverAlpha(done, T0 + 1000)).toBe(1)
    expect(handoverAlpha(done, T0 + 1000 + HANDOVER_FADE_MS / 2)).toBeCloseTo(0.5)
    expect(handoverAlpha(done, T0 + 1000 + HANDOVER_FADE_MS)).toBe(0)
  })

  it('drops faded handovers when the next one arrives', () => {
    const store = createOfficeStore()
    store.getState().applyEvent(snapshot(), T0)
    store.getState().applyEvent({ type: 'handover', from: 'you', to: 'w1', label: 'a', jobId: 'j1' }, T0)
    store.getState().applyEvent({ type: 'handover', from: 'you', to: 'w1', label: 'a', jobId: 'j1', done: true }, T0)
    store.getState().applyEvent({ type: 'handover', from: 'you', to: 'w2', label: 'b', jobId: 'j2' }, T0 + HANDOVER_FADE_MS + 1)
    expect(store.getState().handovers.map((h) => h.key)).toEqual(['j2'])
  })

  it('gives up on a handover that never gets its done event', () => {
    const h = { key: 'k', from: 'a', to: 'b', label: 'x', startedAt: T0 }
    expect(handoverAlpha(h, T0 + 1_000)).toBe(1)
    expect(handoverAlpha(h, T0 + 10 * 60_000)).toBe(0)
  })
})

describe('book highlight', () => {
  it('dims every agent that is not on the highlighted book', () => {
    const store = createOfficeStore()
    store.getState().applyEvent(snapshot(), T0)
    store.getState().applyEvent(agentState('w1', 'writer', 'working', 'fox-book'), T0)
    store.getState().applyEvent(agentState('w2', 'writer', 'working', 'other-book'), T0)
    const { agents } = store.getState()
    expect(isDimmed(agents.w1!, null)).toBe(false)
    store.getState().toggleHighlightBook('fox-book')
    expect(store.getState().highlightBook).toBe('fox-book')
    expect(isDimmed(agents.w1!, 'fox-book')).toBe(false)
    expect(isDimmed(agents.w2!, 'fox-book')).toBe(true)
    expect(isDimmed(agents.e1!, 'fox-book')).toBe(true)
    store.getState().toggleHighlightBook('fox-book')
    expect(store.getState().highlightBook).toBeNull()
  })

  it('counts the agents on each book and gives each book a stable colour', () => {
    const store = createOfficeStore()
    store.getState().applyEvent(snapshot(), T0)
    store.getState().applyEvent(agentState('w1', 'writer', 'working', 'fox-book'), T0)
    store.getState().applyEvent(agentState('e1', 'line-editor', 'reviewing', 'fox-book'), T0)
    expect(agentsPerBook(Object.values(store.getState().agents))).toEqual({ 'fox-book': 2 })
    expect(bookColor('fox-book')).toBe(bookColor('fox-book'))
    expect(bookColor('fox-book')).toMatch(/^#[0-9a-f]{6}$/)
    expect(bookColor('fox-book')).not.toBe(bookColor('moon-book'))
    expect(store.getState().books['fox-book']?.color).toBe(bookColor('fox-book'))
  })

  it('moves a book across the whiteboard on book.stage, and maps stage names to columns', () => {
    const store = createOfficeStore()
    store.getState().applyEvent(snapshot(), T0)
    store.getState().applyEvent({ type: 'book.stage', book: 'fox-book', stage: 'editing' }, T0)
    expect(store.getState().books['fox-book']?.stage).toBe('editing')
    expect(['new', 'outline', 'drafting', 'review-2', 'published', 'rejected', 'weird'].map(stageColumn)).toEqual(['idea', 'outline', 'drafting', 'editing', 'published', 'rejected', 'other'])
    expect(['pitch', 'research', 'rewriting', 'length-fix', 'humanizing'].map(stageColumn)).toEqual(['idea', 'outline', 'editing', 'editing', 'editing'])
  })
})

describe('budget', () => {
  it('computes percentages and the 80% warning level', () => {
    expect(budgetPct(1, 2)).toBe(50)
    expect(budgetPct(1, 0)).toBe(0)
    expect(budgetLevel(79.9)).toBe('ok')
    expect(budgetLevel(80)).toBe('warn')
    expect(budgetLevel(100)).toBe('over')
  })

  it('adds spend events to today and the month, and replaces them from a snapshot', () => {
    const store = createOfficeStore()
    store.getState().applyEvent(snapshot(), T0)
    store.getState().applyEvent({ type: 'spend', provider: 'deepseek', model: 'deepseek-flash', tokensIn: 10, tokensOut: 5, costUsd: 0.1, agent: 'w1' }, T0)
    const { spend } = store.getState()
    expect(spend.today).toBeCloseTo(1.7)
    expect(spend.month).toBeCloseTo(6.1)
    expect(budgetLevel(budgetPct(spend.today, spend.dailyCap))).toBe('warn')
    store.getState().applyEvent(snapshot({ spend: { today: 0, month: 1, dailyCap: 2, monthlyCap: 30 } }), T0)
    expect(store.getState().spend.today).toBe(0)
  })
})

describe('live job log', () => {
  it('collects streamed tokens and the result per job', () => {
    const store = createOfficeStore()
    store.getState().applyEvent(snapshot(), T0)
    store.getState().applyEvents(
      [
        { type: 'job.started', jobId: 'j1', agent: 'w1', task: 'draft ch-1', book: 'fox-book', model: 'deepseek/deepseek-flash' },
        { type: 'handover', from: 'you', to: 'w1', label: 'draft ch-1', jobId: 'j1' },
        { type: 'job.token', jobId: 'j1', agent: 'w1', text: 'Once ' },
        { type: 'job.token', jobId: 'j1', agent: 'w1', text: 'upon a time' },
        { type: 'job.done', jobId: 'j1', agent: 'w1', ok: true, result: 'books/fox-book/chapters/ch-1.md' }
      ],
      T0
    )
    const job = store.getState().jobs.j1!
    expect(job.output).toBe('Once upon a time')
    expect(job.ok).toBe(true)
    expect(job.requestedBy).toBe('you')
    expect(job.destination).toBe('books/fox-book/chapters/ch-1.md')
    expect(store.getState().jobsByAgent.w1).toEqual(['j1'])
    expect(store.getState().jobsByBook['fox-book']).toEqual(['j1'])
  })

  it('caps very long streamed output', () => {
    const store = createOfficeStore()
    store.getState().applyEvent({ type: 'job.started', jobId: 'j', agent: 'w1', task: 't' }, T0)
    for (let i = 0; i < 30; i++) store.getState().applyEvent({ type: 'job.token', jobId: 'j', agent: 'w1', text: 'x'.repeat(10_000) }, T0)
    expect(store.getState().jobs.j!.output.length).toBeLessThanOrEqual(121_000)
  })
})

const LOG = `
## 2026-10-05T10:00:00+02:00 job \`fox--draft--ch-01--r0\`

- requested by: editor-in-chief-edith-marlowe
- task: draft (role writer), book fox, unit ch-01, round 0
- agent: writer-mara-quill, first model: deepseek/deepseek-flash, prompt version a1b2, attempt 1
### Context
- bible/characters (412 tokens)
- outline (233 tokens)
### Output

_model deepseek/deepseek-flash_

Once upon a time.

### Result
Written to books/fox/chapters/ch-01.md. 1 call(s), 2100 in (0 cached) / 640 out tokens, 0.000812 USD, 12.4 s

## 2026-10-05T10:05:00+02:00 job \`fox--review--ch-01--r0\`

- requested by: engine
- task: review (role line-editor), book fox, round 0
- agent: writer-mara-quill, first model: deepseek/deepseek-flash, prompt version a1b2, attempt 1
### Output
### Result
Failed (attempt 1 of 3): 429. Retrying in 2 s.
`

describe('log parsing', () => {
  it('parses the blocks the scheduler writes', () => {
    const jobs = parseLog(LOG)
    expect(jobs).toHaveLength(2)
    const j = jobs[0]!
    expect(j.jobId).toBe('fox--draft--ch-01--r0')
    expect(j.requestedBy).toBe('editor-in-chief-edith-marlowe')
    expect(j.task).toBe('draft ch-01')
    expect(j.book).toBe('fox')
    expect(j.agent).toBe('writer-mara-quill')
    expect(j.model).toBe('deepseek/deepseek-flash')
    expect(j.context).toEqual([
      { name: 'bible/characters', tokens: 412 },
      { name: 'outline', tokens: 233 }
    ])
    expect(j.output).toContain('Once upon a time.')
    expect(j.destination).toBe('books/fox/chapters/ch-01.md')
    expect(j.tokensIn).toBe(2100)
    expect(j.tokensOut).toBe(640)
    expect(j.costUsd).toBeCloseTo(0.000812)
    expect(j.seconds).toBe(12.4)
    expect(j.ok).toBe(true)
    expect(jobs[1]!.ok).toBe(false)
    expect(jobToText(j)).toContain('draft ch-01')
  })

  it('lets live data win over history for the same job', () => {
    const [h] = parseLog(LOG)
    const merged = mergeJobs([h!], [{ jobId: h!.jobId, agent: 'writer-mara-quill', task: 'draft ch-01', startedAt: 5, context: [], output: 'live text that is longer than the history text, which is short. '.repeat(3) }])
    expect(merged).toHaveLength(1)
    expect(merged[0]!.output).toContain('live text')
    expect(merged[0]!.context).toHaveLength(2)
  })
})

describe('office layout', () => {
  it('puts roles in their rooms and gives every agent its own desk', () => {
    expect(roomForRole('archivist')).toBe('archive')
    expect(roomForRole('child-safety-reviewer')).toBe('children')
    expect(roomForRole('read-aloud-reviewer')).toBe('children')
    expect(roomForRole('publisher')).toBe('print')
    const agents = Array.from({ length: 12 }, (_, i) => ({ id: `w${i}`, role: 'writer' }))
    const placed = placeDesks(agents)
    expect(placed.size).toBe(12)
    const spots = new Set([...placed.values()].map((p) => `${Math.round(p.x)},${Math.round(p.y)}`))
    expect(spots.size).toBe(12)
    expect(breakSpot(0)).not.toEqual(breakSpot(1))
    // the break room holds every starter agent idle at once, each on its own spot inside the room
    const room = ROOMS.find((r) => r.id === 'break')!
    expect(breakCapacity()).toBeGreaterThanOrEqual(35)
    const idle = Array.from({ length: breakCapacity() }, (_, i) => breakSpot(i))
    expect(new Set(idle.map((s) => `${Math.round(s.x)},${Math.round(s.y)}`)).size).toBe(idle.length)
    for (const s of idle) {
      expect(s.x - 12).toBeGreaterThanOrEqual(room.x)
      expect(s.x + 12).toBeLessThanOrEqual(room.x + room.w)
      expect(s.y - 30).toBeGreaterThanOrEqual(room.y)
      expect(s.y + 13).toBeLessThanOrEqual(room.y + room.h) // the role label under the feet
    }
    expect(breakSpot(breakCapacity())).not.toEqual(breakSpot(0))
  })
})

describe('library and protocol events', () => {
  it('replaces and removes agents from agent.hired and agent.removed, and follows factory.paused', () => {
    const store = createOfficeStore()
    store.getState().applyEvent(snapshot(), T0)
    store.getState().applyEvent({ type: 'agent.hired', agent: agentSummary('w3', 'Nina', 'writer', { resolvedModel: 'deepseek/deepseek-flash' }) }, T0)
    expect(store.getState().agentOrder).toContain('w3')
    expect(store.getState().agents.w3?.model).toBe('deepseek/deepseek-flash')
    expect(store.getState().agents.w3?.override).toBeNull()
    // a changed model or pause comes as agent.updated; an unknown agent is ignored
    store.getState().applyEvent({ type: 'agent.updated', agent: agentSummary('w3', 'Nina', 'writer', { model: 'strata/qwen3.8-flash-next', resolvedModel: 'strata/qwen3.8-flash-next' }) }, T0)
    expect(store.getState().agents.w3).toMatchObject({ override: 'strata/qwen3.8-flash-next', model: 'strata/qwen3.8-flash-next' })
    store.getState().applyEvent({ type: 'agent.updated', agent: agentSummary('ghost', 'Ghost', 'writer') }, T0)
    expect(store.getState().agents.ghost).toBeUndefined()
    store.getState().selectAgent('w3')
    store.getState().applyEvent({ type: 'agent.removed', agent: 'w3' }, T0)
    expect(store.getState().agents.w3).toBeUndefined()
    expect(store.getState().selectedAgent).toBeNull()
    store.getState().applyEvent({ type: 'factory.paused', paused: true }, T0)
    expect(store.getState().allPaused).toBe(true)
  })

  it('keeps the override apart from the resolved model, so "back to role default" can be offered', () => {
    const store = createOfficeStore()
    store.getState().applyEvent(snapshot(), T0)
    expect(store.getState().agents.e1).toMatchObject({ override: 'lmstudio/qwen', model: 'lmstudio/qwen' })
    expect(store.getState().agents.w1).toMatchObject({ override: null, model: 'deepseek/deepseek-flash' })
  })

  it('tracks book.updated, ratings and the Kindle result', () => {
    const store = createOfficeStore()
    store.getState().applyEvent(snapshot(), T0)
    store.getState().applyEvent({ type: 'book.updated', book: bookSummary('fox-book', { stage: 'published', rating: 4, ratingNote: 'nice' }) }, T0)
    expect(store.getState().books['fox-book']?.summary?.rating).toBe(4)
    expect(store.getState().books['fox-book']?.stage).toBe('published')
    store.getState().markKindleSending('fox-book')
    expect(store.getState().kindle['fox-book']?.state).toBe('sending')
    store.getState().applyEvent({ type: 'kindle.sent', book: 'fox-book', ok: false, error: 'bad password' }, T0)
    expect(store.getState().kindle['fox-book']).toEqual({ state: 'error', error: 'bad password' })
    store.getState().applyEvent({ type: 'kindle.sent', book: 'fox-book', ok: true }, T0)
    expect(store.getState().kindle['fox-book']?.state).toBe('ok')
  })

  it('builds shelves for active topics and topics with books, and orders topics emptiest first', () => {
    const topic = (id: string, active: boolean, done: number, target: number) => ({ id, section: 's', name: id, kind: 'fiction', active, target, done, inProgress: 0 })
    const topics = [topic('a', true, 3, 4), topic('b', true, 0, 4), topic('c', false, 0, 4), topic('d', false, 1, 4)]
    const books = [
      bookSummary('x', { stage: 'published', topic: { id: 'a', name: 'a' } }),
      bookSummary('y', { stage: 'published', topic: { id: 'd', name: 'd' } }),
      bookSummary('z', { stage: 'rejected', topic: { id: 'c', name: 'c' } }),
      bookSummary('w', { stage: 'published', topic: { id: 'gone', name: 'Gone' } })
    ]
    const shelves = buildShelves(topics, books)
    expect(shelves.map((s) => s.id)).toEqual(['a', 'b', 'd', 'gone'])
    expect(shelves.find((s) => s.id === 'b')?.books).toHaveLength(0)
    expect(emptiestFirst(topics).map((t) => t.id)).toEqual(['b', 'c', 'd', 'a'])

    // an adaptation (no topic) stands on its source's topic shelf, right after the source; a topic-less picture book on its type shelf; no "Other" shelf
    const more = [
      ...books,
      bookSummary('x-vn', { title: 'x', stage: 'published', topic: null, format: 'visual-novel', sourceBook: { slug: 'x', title: 'x' } }),
      bookSummary('v', { title: 'v', stage: 'published', topic: null, format: 'kids-picture-book' })
    ]
    const withTypes = buildShelves(topics, more)
    expect(withTypes.map((s) => s.id)).toEqual(['a', 'b', 'd', 'gone', 'type-picture'])
    expect(withTypes[0]!.books.map((x) => x.slug)).toEqual(['x', 'x-vn'])
    expect(withTypes.some((s) => s.id === '_other')).toBe(false)
    expect(buildShelves(topics, more, { groupBy: 'type', hideEmpty: true }).map((s) => s.id)).toEqual(['type-vn', 'type-picture'])
  })
  it('groups topics by section, emptiest first, and filters them', () => {
    const topic = (id: string, section: string, name: string, kind: string, active: boolean, done: number, target: number, inProgress = 0) => ({ id, section, name, kind, active, target, done, inProgress })
    const topics = [
      topic('f1', 'Fiction', 'Fantasy / Cozy', 'fiction', false, 0, 5),
      topic('f2', 'Fiction', 'Mystery / Cozy', 'fiction', true, 2, 5, 1),
      topic('h1', 'History', 'Ancient / Rome', 'nonfiction', false, 0, 5),
      topic('h2', 'History', 'History of Books & Printing', 'nonfiction', false, 0, 5),
      topic('c1', 'Children', 'Bedtime', 'juvenile-fiction', true, 5, 5)
    ]
    const groups = groupTopics(topics)
    // the emptiest section first (History: nothing done), the full one last
    expect(groups.map((g) => g.section)).toEqual(['History', 'Fiction', 'Children'])
    expect(groups[1]!.topics.map((t) => t.id)).toEqual(['f1', 'f2']) // inside a section too
    expect(groups[1]).toMatchObject({ active: 1, done: 2, target: 10, inProgress: 1, open: true })
    expect(groups[0]).toMatchObject({ active: 0, done: 0, open: false })
    // a filter keeps topics with every word, in name, section, kind or id, and opens the sections it finds
    expect(groupTopics(topics, { query: 'cozy' }).flatMap((g) => g.topics.map((t) => t.id)).sort()).toEqual(['f1', 'f2'])
    const found = groupTopics(topics, { query: 'printing history' })
    expect(found.map((g) => g.topics.map((t) => t.id))).toEqual([['h2']])
    expect(found[0]!.open).toBe(true)
    expect(groupTopics(topics, { query: 'juvenile' }).map((g) => g.section)).toEqual(['Children'])
    expect(groupTopics(topics, { activeOnly: true }).flatMap((g) => g.topics.map((t) => t.id)).sort()).toEqual(['c1', 'f2'])
    expect(groupTopics(topics, { query: 'zzz' })).toEqual([])
  })
})

describe('book info', () => {
  it('lists every deviation in the Fallback tooltip, newest first, with time, role, job, model and reason', () => {
    const dev = (n: number, model: string, reason: string) => ({ at: `2026-11-1${n}T10:00:00Z`, job: `job-${n}`, role: 'line-editor', model, wanted: ['acp/a'], reason })
    const tip = deviationTooltip([dev(1, 'lmstudio/old', 'reason one'), dev(2, 'strata/mid', 'reason two'), dev(3, 'lmstudio/new', 'reason three')])
    const lines = tip.split('\n')
    expect(lines).toHaveLength(4)
    expect(lines[0]).toBe('3 fallbacks, newest first:')
    expect(lines[1]).toContain('lmstudio/new')
    expect(lines[1]).toContain('line editor (job-3)')
    for (const r of ['reason one', 'reason two', 'reason three']) expect(tip).toContain(r)
  })

  it('lists the models set aside for a usage limit with their reset, and drops one after its time', () => {
    const list = [
      { model: 'acp/late', until: '2026-11-17T10:00:00Z', message: 'x'.repeat(200) },
      { model: 'acp/soon', until: '2026-11-16T10:00:00Z', message: 'used up' }
    ]
    const before = limitedLines(list, Date.parse('2026-11-16T09:00:00Z'))
    expect(before.map((l) => l.split(' ')[0])).toEqual(['acp/soon', 'acp/late'])
    expect(before[0]).toContain('used up')
    expect(before[1]!.length).toBeLessThan(260)
    expect(limitedLines(list, Date.parse('2026-11-16T11:00:00Z'))).toHaveLength(1)
  })
})
