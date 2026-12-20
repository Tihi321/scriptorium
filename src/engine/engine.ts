import { promises as fs } from 'node:fs'
import path from 'node:path'
import { emptyBrief } from '../shared/brief'
import { applyFormatDefaults } from '../shared/formatDefaults'
import { displayAuthor } from '../shared/byline'
import type { StoryBrief } from '../shared/brief'
import type { Command, EffectiveModel, EngineEvent, IdeaSummary, ModelDeviation, QuotaWarning, SeriesSummary, SettingsSummary, SnapshotEvent } from '../shared/protocol'
import { parseMdWith } from '../shared/md'
import { factorySchema, formatsSchema, qualitySchema, roleModelList, roleModelValueOf, ROLES, settingsSchema } from '../shared/schemas'
import type { FactoryConfig, FormatDefaults, FormatEntry, QualityConfig, RoleModels, SettingsConfig } from '../shared/schemas'
import { AgentStore } from './agents/agents'
import { Budget } from './budget/spend'
import { LogWriter } from './logs/logs'
import { deleteStoredKey, resolveKey, setStoredKey } from './models/keys'
import { checkBaseUrl, removeCustomEntry, saveCustomEntry } from './models/customProviders'
import { OpenAiCompatClient } from './models/openaiCompat'
import { ClientTaskQueue } from './models/client'
import { ModelRegistry, guessFamily, modelDefaultsOf } from './models/registry'
import type { ListedModel } from './models/openaiCompat'
import type { RegistryOptions } from './models/registry'
import { ModelRouter } from './models/router'
import { isLoopbackUrl, proxyRetryDelayMs, readProxyExhausted } from './models/proxyHealth'
import type { RouterOptions } from './models/router'
import { JobStore } from './queue/jobs'
import { Bible } from './memory/bible'
import { MemoryService } from './memory/service'
import { ResearchService, SearchService } from './research/service'
import type { SearchServiceOptions } from './research/service'
import { BookStore, TERMINAL_BOOK_STAGES } from './pipeline/books'
import { Pipeline } from './pipeline/pipeline'
import { Scheduler } from './queue/scheduler'
import { IdeaStore } from './store/ideas'
import { bookRefs, nextSeriesIndex, SeriesStore } from './store/series'
import type { SeriesFile } from './store/series'
import type { IdeaFile } from './store/ideas'
import { ARTICLE_KIND, TopicsFile } from './store/topics'
import { readMd, writeMd } from './store/atomic'
import { sendEpub, smtpTransport } from './publish/kindle'
import type { TransportFactory } from './publish/kindle'
import { agentSummary, bookSummary, formatSummaries, ideaSummaries, modelSummaries, providerSummaries, roleDefaults, seriesSummaries, serverStatuses, topicSummary } from './summary'
import { allIdeaBlocks } from './pipeline/lines'
import type { WatchEvent } from './store/watcher'

export interface EngineOptions {
  dataDir: string
  emit: (e: EngineEvent) => void
  log?: (message: string) => void
  registry?: RegistryOptions
  router?: RouterOptions
  pollMs?: number
  /** Ask LM Studio and other `discover: true` providers for their models at start. Default true. */
  discover?: boolean
  /** True when Electron main can render cover HTML to PNG. */
  coverRenderer?: boolean
  /** Factory tick interval in ms. Default 5000. */
  tickMs?: number
  /** Builds the mail transport for Send to Kindle. Tests pass a JSON transport. */
  mailTransport?: TransportFactory
  /** Tests: search providers and page fetching for the researcher, instead of the ones in config/providers.md and the network. */
  search?: Pick<SearchServiceOptions, 'providers' | 'fetchPage' | 'fetchImpl'>
}

/** How often `concurrency: auto` providers are asked for their slot count. */
const SLOT_SYNC_MS = 10_000

/** The text below the frontmatter of a config/models.md the engine creates (as in seed/config/models.md). */
const MODELS_MD_BODY = "# Models in the pickers\n\nWhich models the model pickers offer (the agent panel, Role defaults and the default models). The app writes this file from its **Models** panel (the Models button in the top bar): pick a provider, press **Detect models** to list everything it has, and tick the models you want, or add one by its id (with its price for a paid provider). You can also edit it by hand.\n\n- `picked`: models that are not in `providers.md`, ticked from a provider's list or added by id, each with its `provider`, `id`, `context` and the price the provider listed when you picked it (or the one you typed) (`price_in`, `price_out`, `price_cached_in`, USD per 1M tokens). The budget counts them at that price. A paid model is only ticked with a listed price; for one whose price the provider doesn't list (DeepSeek's), add it by id with its price.\n- `hidden`: `provider/model` refs the pickers leave out: models from `providers.md` or found by `discover` that you unticked. A role list in `roles.md` can still name a hidden model.\n- `limits`: per provider, the limits set in the Models panel, over the ones in `providers.md`: `concurrency` (requests at once), `rpm` (per minute) and `rpd` (per day, from midnight UTC). 0 means no limit.\n"

/** The engine core: config, models, budget, agents, jobs and the scheduler, plus the command handler. */
export class Engine {
  readonly registry: ModelRegistry
  /** The model requests of `client` providers, waiting for Claude Code (or another MCP client) to answer them. One per engine: the MCP server is stateless. */
  readonly clientQueue: ClientTaskQueue
  readonly budget: Budget
  readonly router: ModelRouter
  readonly jobs: JobStore
  readonly agents: AgentStore
  readonly logs: LogWriter
  readonly scheduler: Scheduler
  readonly pipeline: Pipeline
  readonly books: BookStore
  readonly topics: TopicsFile
  readonly ideas: IdeaStore
  readonly series: SeriesStore
  readonly bible: Bible
  readonly memory: MemoryService
  readonly research: ResearchService
  readonly search: SearchService
  factory: FactoryConfig = factorySchema.parse({ kind: 'factory' })
  /** `start()` finished: snapshots from now on are complete. */
  private started = false
  /** The last model list each provider gave the Models dialog (`detectModels`), for the prices of the models picked from it. */
  private catalogs = new Map<string, ListedModel[]>()
  quality: QualityConfig = qualitySchema.parse({ kind: 'quality' })
  formats: FormatEntry[] = []
  settings: SettingsConfig = settingsSchema.parse({ kind: 'settings' })
  private knownAgents = new Set<string>()
  /** Where the MCP server listens, once it does. */
  private mcpUrl: string | null = null
  private slotTimer: ReturnType<typeof setInterval> | undefined
  private readonly startedAt = Date.now()
  private readonly log: (m: string) => void
  private readonly emit: (e: EngineEvent) => void

  constructor(private readonly opts: EngineOptions) {
    // every event goes out through here: a stage change also sends the book summary, a finished job wakes the factory
    this.emit = (e) => {
      opts.emit(e)
      if (e.type === 'book.stage') {
        void this.emitBookUpdated(e.book)
        if (e.stage === 'published' || e.stage === 'rejected') void this.releasePins(e.book)
      }
      if (e.type === 'job.done') {
        this.pipeline.kick()
        // a book's job ids start with its slug: the book card shows chapters and words as they grow
        const slug = e.jobId.split('--')[0]
        if (slug && e.jobId.includes('--')) void this.books.read(slug).then((b) => (b ? this.emitBookUpdated(slug) : undefined))
      }
    }
    this.log = opts.log ?? (() => undefined)
    const dir = opts.dataDir
    this.clientQueue = opts.registry?.clientQueue ?? new ClientTaskQueue()
    this.registry = new ModelRegistry(dir, { ...opts.registry, clientQueue: this.clientQueue })
    this.budget = new Budget(dir, {
      onWarn: (message) => {
        this.log(`budget warning: ${message}`)
        this.emit({ type: 'engine.warning', message })
      }
    })
    this.router = new ModelRouter(this.registry, this.budget, opts.router)
    // a request that finds Strata (or LM Studio) not running marks it down for every agent at once, not one agent at a time
    this.router.onProviderDown = (p) => {
      this.log(`models: ${p.id} is down (a request could not reach ${p.baseUrl}), jobs use the next model in their role`)
      this.emit({ type: 'servers', servers: serverStatuses(this.registry) })
      this.scheduler.kick()
    }
    // a provider's daily limit is used up: say so once, and show it in the Models panel
    this.router.onProviderDayFull = (p) => {
      const at = new Date(this.router.limiter.dayResetsAt()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      this.log(`models: ${p.id} used up its requests for today, jobs use the next model in their role until ${at}`)
      this.emit({ type: 'engine.warning', message: `${p.id} used up its requests for today: jobs use their next model until ${at}.` })
      void this.snapshot().then((s) => this.emit(s))
      void this.emitQuota()
      this.scheduler.kick()
    }
    // a model the provider retired or does not know: say so once, with the provider's text; jobs use their next model from now on
    this.router.onModelRetired = (m, message) => {
      this.log(`models: ${m.ref} is retired or unknown at ${m.provider.id}, jobs use the next model in their role until the engine restarts. Provider said: ${message.slice(0, 300)}`)
      this.emit({ type: 'engine.warning', message: `${m.ref} is retired or unknown at its provider: jobs use their next model. Remove it from config/settings.md or config/models.md.` })
      this.scheduler.kick()
    }
    // a model that refuses a plain request (a 400 for a parameter it does not take): jobs use their next model for 10 minutes
    this.router.onModelRefused = (m, message) => {
      this.log(`models: ${m.ref} refused a request at ${m.provider.id} (${message.slice(0, 300)}): jobs use the next model in their role for 10 minutes`)
      this.emit({ type: 'engine.warning', message: `${m.ref} refused a request: jobs use their next model for 10 minutes.` })
      this.scheduler.kick()
    }
    // a model whose usage limit is used up (the proxy's 429 `usage_limit_exceeded`, Codex's "try again at ..."): only that model is set aside until its reset
    this.router.onModelLimited = (m, until, message) => {
      const at = new Date(until).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
      this.log(`models: ${m.ref} hit its usage limit until ${at}: jobs use the next model of their list until then. Provider said: ${message.slice(0, 300)}`)
      this.emit({ type: 'engine.warning', message: `${m.ref} hit its usage limit until ${at}: jobs use their next model until then.` })
      void this.snapshot().then((s) => this.emit(s))
      void this.emitQuota()
      this.scheduler.kick()
    }
    this.jobs = new JobStore(dir)
    this.agents = new AgentStore(dir)
    this.logs = new LogWriter(dir)
    this.scheduler = new Scheduler({
      jobs: this.jobs,
      agents: this.agents,
      router: this.router,
      budget: this.budget,
      logs: this.logs,
      log: (text) => this.log(text),
      getFactory: () => this.factory,
      emit: this.emit,
      pollMs: opts.pollMs,
      onAgentsChanged: () => this.syncAgents(),
      isBookPaused: (book) => this.pipeline.pausedBooks.has(book),
      inScope: (job) => this.jobInScope(job),
      getBookModel: (book, role) => this.bookModel(book, role),
      getIdeaModel: (idea, role) => this.ideaModel(idea, role),
      getNoLocalFallback: (book, idea) => this.noLocalFallback(book, idea),
      onDeviation: (book, d) => this.recordDeviation(book, d)
    })
    this.books = new BookStore(dir)
    this.topics = new TopicsFile(dir, () => void this.emitTopics())
    this.ideas = new IdeaStore(dir)
    this.series = new SeriesStore(dir)
    this.bible = new Bible(this.books)
    this.memory = new MemoryService(dir, this.registry)
    this.search = new SearchService({ registry: this.registry, budget: this.budget, emit: this.emit, log: this.log, keys: opts.registry?.keys, clientQueue: this.clientQueue, ...opts.search })
    this.research = new ResearchService({
      dataDir: dir,
      jobs: this.jobs,
      agents: this.agents,
      getFactory: () => this.factory,
      log: this.log,
      kick: () => this.scheduler.kick(),
      emit: this.emit
    })
    this.pipeline = new Pipeline({
      dataDir: dir,
      books: this.books,
      topics: this.topics,
      ideas: this.ideas,
      series: this.series,
      bible: this.bible,
      memory: this.memory,
      research: this.research,
      search: this.search,
      jobs: this.jobs,
      scheduler: this.scheduler,
      getQuality: () => this.quality,
      contextTokens: (role, book, pick) => this.contextTokens(role, book, pick),
      getFormats: () => this.formats,
      getFactory: () => this.factory,
      getByline: () => this.settings.byline,
      emit: this.emit,
      log: this.log,
      coverRenderer: !!opts.coverRenderer,
      onlyIdea: () => this.onlyIdea(),
      hasAgent: (role) => this.agents.list().some((a) => a.data.role === role),
      bookChanged: (slug) => void this.emitBookUpdated(slug),
      tickMs: opts.tickMs
    })
  }

  get uptimeMs(): number {
    return Date.now() - this.startedAt
  }

  get dataDir(): string {
    return this.opts.dataDir
  }

  async start(): Promise<void> {
    await this.loadFactory()
    await this.checkOnly()
    await this.loadQualityAndFormats()
    await this.loadSettings()
    await this.registry.load()
    this.warnAliases()
    const discovery = this.discoverModels()
    void discovery
    // providers with `concurrency: auto` (Strata) follow the slot count their server reports: asked now and every few seconds,
    // so starting Strata with a "4 at once" or a "one at a time" script needs no change in providers.md
    await this.syncSlots()
    this.slotTimer = setInterval(() => void this.syncSlots(), SLOT_SYNC_MS)
    this.slotTimer.unref?.()
    await this.budget.load()
    // daily request limits count the requests made before this start too
    for (const p of this.registry.providers.values()) this.router.limiter.seedToday(p.id, this.budget.requestsTodayUtc(p.id))
    const rec = await this.jobs.recoverRunning()
    if (rec.requeued.length || rec.dropped.length) {
      this.log(`recovery: ${rec.requeued.length} running job(s) back to queued, ${rec.dropped.length} duplicate(s) dropped`)
    }
    await this.agents.loadAll((file, err) => this.log(`invalid agent file ${file}: ${err.message}`))
    this.knownAgents = new Set(this.agents.list().map((a) => a.id))
    void discovery.then(() => this.warnFormatModels()) // SCP-78: once the discovered models are known
    this.scheduler.start()
    await this.pipeline.start()
    await this.budget.writeSummary().catch(() => undefined)
    this.started = true
  }

  /** Asks `concurrency: auto` servers for their slot count; a higher count frees waiting requests at once. */
  private async syncSlots(): Promise<void> {
    await this.syncProxyHealth()
    let changed
    const wasDown = new Map([...this.registry.providers.values()].map((p) => [p.id, p.down]))
    try {
      changed = await this.registry.syncServerSlots()
    } catch (err) {
      this.log(`could not ask the servers for their slots: ${(err as Error).message}`)
      return
    }
    for (const c of changed.slots) {
      this.log(`models: ${c.provider.id} runs ${c.to} request(s) at once (was ${c.from}), as the server reports`)
      if (c.to > c.from) this.router.limiter.wakeAll(c.provider)
    }
    // the model a server runs changed (Strata restarted with another model): its `loaded` rows follow, the pickers show the new name
    for (const c of changed.served) this.log(`models: ${c.provider.id} now serves ${c.to}${c.from ? ` (was ${c.from})` : ''}`)
    // a server that stops answering is skipped (its jobs go to the next model in the role) until it answers again
    let upOrDown = false
    for (const p of this.registry.providers.values()) {
      if (!wasDown.has(p.id) || wasDown.get(p.id) === p.down) continue
      upOrDown = true
      this.log(p.down ? `models: ${p.id} is down (${p.baseUrl} does not answer, or has no model loaded), jobs use the next model in their role` : `models: ${p.id} answers again`)
    }
    if (changed.slots.length || changed.served.length || upOrDown) {
      this.emit({ type: 'servers', servers: serverStatuses(this.registry) })
      if (changed.served.length && this.started) this.emit(await this.snapshot()) // the models list carries `served`
      this.scheduler.kick()
    }
  }

  /** Loopback providers whose `/healthz` answered, but not in the proxy's shape, this many times in a row (only such answers count; a proxy answer resets it): at 2 not asked again in this engine run. */
  private readonly proxyMisses = new Map<string, number>()
  /** Loopback providers whose `/healthz` did not answer (refused, timed out) or answered with a 5xx: not asked again before this time (ms), then asked again; never given up (SCP-63: the wait doubles per failed ask, 60 s to 5 min). */
  private readonly proxyRetryAt = new Map<string, number>()
  /** Failed asks in a row per provider (unreachable or 5xx); an ok answer resets it. */
  private readonly proxyFailures = new Map<string, number>()
  /** Provider id -> the models its proxy's `/healthz` set aside (SCP-62). */
  private readonly proxySet = new Map<string, Set<string>>()

  /**
   * SCP-62 (4b): asks each OpenAI-compatible provider that is not on this machine and sits on a loopback address (the ACP proxy) for its `/healthz`,
   * and sets aside every chat model of a proxy provider the proxy reports exhausted, until its `exhausted_until`. A provider that is no longer
   * reported has its proxy-set models back; an entry from a real 429 stays until its own time.
   */
  private async syncProxyHealth(): Promise<void> {
    for (const p of this.registry.providers.values()) {
      if (!p.enabled || !p.available || p.kind !== 'openai-compat' || p.onDevice || !isLoopbackUrl(p.baseUrl)) continue
      if ((this.proxyMisses.get(p.id) ?? 0) >= 2) continue
      if ((this.proxyRetryAt.get(p.id) ?? 0) > Date.now()) continue
      const health = await readProxyExhausted(p.baseUrl!)
      if (health.kind === 'not-proxy') {
        this.proxyMisses.set(p.id, (this.proxyMisses.get(p.id) ?? 0) + 1)
        continue
      }
      if (health.kind === 'unreachable') {
        // not started yet, or restarting (hub.ps1): ask again after 60 s, 120 s, 240 s, then every 5 min; its proxy-set entries stay until their own time
        const failures = (this.proxyFailures.get(p.id) ?? 0) + 1
        this.proxyFailures.set(p.id, failures)
        this.proxyRetryAt.set(p.id, Date.now() + proxyRetryDelayMs(failures))
        continue
      }
      const exhausted = health.exhausted
      this.proxyMisses.set(p.id, 0)
      this.proxyRetryAt.delete(p.id)
      this.proxyFailures.delete(p.id)
      const before = this.router.limitedModels().length
      const set = new Set<string>()
      for (const [proxyId, until] of Object.entries(exhausted)) {
        const t = Date.parse(until)
        if (t <= Date.now()) continue
        for (const m of this.registry.models.values()) {
          if (m.provider.id !== p.id || m.embedding || !m.id.startsWith(`${proxyId}/`)) continue
          this.router.setLimited(m, t, `the ACP proxy reports ${proxyId} used up until ${until}`, 'proxy')
          set.add(m.ref)
        }
      }
      for (const ref of this.proxySet.get(p.id) ?? []) if (!set.has(ref)) this.router.clearLimited(ref, 'proxy')
      this.proxySet.set(p.id, set)
      if (this.started && this.router.limitedModels().length < before) {
        this.scheduler.kick()
        void this.snapshot().then((s) => this.emit(s))
      }
    }
    if (this.started) await this.emitQuota()
  }

  private lastQuota = '[]'
  private readonly quotaLogged = new Set<string>()

  /** Sends `{type: 'quota'}` when the warnings changed, and writes one engine log line for a warning that newly names a book. */
  private async emitQuota(): Promise<void> {
    const warnings = await this.quotaWarnings()
    const json = JSON.stringify(warnings)
    if (json === this.lastQuota) return
    this.lastQuota = json
    for (const w of warnings) {
      const key = `${w.kind}|${w.ref}|${w.books.join(',')}`
      if (w.books.length && !this.quotaLogged.has(key)) {
        this.quotaLogged.add(key)
        this.log(`quota: ${w.detail} (books: ${w.books.join(', ')})`)
      }
    }
    this.emit({ type: 'quota', warnings })
  }

  /**
   * SCP-62: the quotas that are used up or nearly: a model set aside for a usage limit, a provider whose daily requests are used up, a provider at
   * 80% of its `rpd`; each with the in-progress books whose queued or running jobs it serves (the model is in the book's list for the job's role,
   * or is the role's first row; for the day kinds, any model of the provider). Subscription providers report no remaining quota: no early warning.
   */
  async quotaWarnings(): Promise<QuotaWarning[]> {
    const local = (t: number) => new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
    const dayEnd = this.router.limiter.dayResetsAt()
    const raw: Omit<QuotaWarning, 'books'>[] = []
    for (const l of this.router.limitedModels()) {
      raw.push({ kind: 'usage-limit', ref: l.model, until: l.until, detail: `${l.model} is set aside for its usage limit until ${local(Date.parse(l.until))}` })
    }
    for (const p of this.registry.providers.values()) {
      if (!p.available || p.kind === 'search' || p.kind === 'client') continue
      const used = this.router.limiter.requestsToday(p.id)
      if (this.router.limiter.dayFull(p)) {
        raw.push({ kind: 'day-full', ref: p.id, until: new Date(dayEnd).toISOString(), detail: `${p.id} used up ${p.rpd ? `its ${p.rpd} requests` : 'its requests'} for today, until ${local(dayEnd)}` })
      } else if (p.rpd && used >= 0.8 * p.rpd) {
        raw.push({ kind: 'day-nearly-full', ref: p.id, until: new Date(dayEnd).toISOString(), detail: `${p.id} used ${used} of its ${p.rpd} requests today; the day starts again at ${local(dayEnd)}` })
      }
    }
    if (raw.length === 0) return []
    // the in-progress books and the models their queued and running jobs may use: the book's list for the role, else the role's first row
    const open = new Map<string, boolean>()
    const served = new Map<string, Set<string>>() // book -> refs
    for (const state of ['queued', 'running'] as const) {
      for (const job of await this.jobs.list(state)) {
        const slug = job.data.book
        if (!slug) continue
        if (!open.has(slug)) {
          const b = await this.books.read(slug)
          open.set(slug, !!b && !TERMINAL_BOOK_STAGES.has(b.data.stage))
        }
        if (!open.get(slug)) continue
        const refs = served.get(slug) ?? new Set<string>()
        for (const r of (await this.bookModel(slug, job.data.role)) ?? []) refs.add(this.registry.resolve(r) ?? r)
        const first = this.registry.roleModelRefs(job.data.role)[0]
        if (first) refs.add(first)
        served.set(slug, refs)
      }
    }
    const order = { 'usage-limit': 0, 'day-full': 1, 'day-nearly-full': 2 }
    return raw
      .map((w) => ({
        ...w,
        books: [...served]
          .filter(([, refs]) => [...refs].some((r) => (w.kind === 'usage-limit' ? r === w.ref : r.startsWith(`${w.ref}/`))))
          .map(([slug]) => slug)
          .sort()
      }))
      .sort((a, b) => order[a.kind] - order[b.kind] || a.ref.localeCompare(b.ref))
  }

  async stop(): Promise<void> {
    if (this.slotTimer) clearInterval(this.slotTimer)
    await this.pipeline.stop()
    await this.scheduler.stop()
    await this.logs.close()
    await this.budget.flush().catch(() => undefined)
    this.memory.close()
  }

  // ---- config ----

  private factoryFile(): string {
    return path.join(this.dataDir, 'config', 'factory.md')
  }

  async loadFactory(): Promise<void> {
    try {
      const text = await fs.readFile(this.factoryFile(), 'utf8')
      this.factory = parseMdWith(text, factorySchema, this.factoryFile()).data
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.log(`config/factory.md: ${(err as Error).message}`)
    }
  }

  async loadQualityAndFormats(): Promise<void> {
    for (const [name, apply] of [
      ['quality', (t: string, f: string) => (this.quality = parseMdWith(t, qualitySchema, f).data)],
      ['formats', (t: string, f: string) => (this.formats = parseMdWith(t, formatsSchema, f).data.formats)]
    ] as const) {
      const file = path.join(this.dataDir, 'config', `${name}.md`)
      try {
        apply(await fs.readFile(file, 'utf8'), file)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.log(`config/${name}.md: ${(err as Error).message}`)
      }
    }
  }

  /** SCP-78: logs a format `models` entry that names a role or a model nothing knows (it is still copied as written; the router drops what it cannot use). */
  private warnFormatModels(): void {
    for (const f of this.formats) {
      for (const [role, v] of Object.entries(f.models ?? {})) {
        if (!(ROLES as readonly string[]).includes(role) && !(role in this.registry.roles.roles) && !this.agents.list().some((a) => a.data.role === role)) {
          this.log(`formats.md: ${f.id}: unknown role "${role}"`)
        }
        for (const ref of roleModelList(v)) if (!this.registry.getModel(ref)) this.log(`formats.md: ${f.id}: unknown model "${ref}" for ${role}`)
      }
    }
  }

  /**
   * Asks the providers with `discover` which models they have (see `ModelRegistry.discover`), then sends the pickers the new list.
   * Runs at start, and again when a key is stored or providers.md changes: a provider that just got its key lists its models then.
   */
  async discoverModels(): Promise<void> {
    if (this.opts.discover === false) return
    try {
      const r = await this.registry.discover()
      for (const d of r) this.log(`models: ${d.provider} ${d.error ? 'discovery failed: ' + d.error : d.served ? `serves ${d.served}` : d.found + ' found'}`)
      if (r.length && this.started) this.emit(await this.snapshot()) // before that, the first snapshot has them
      this.scheduler.kick()
    } catch (err) {
      this.log(`models: discovery failed: ${(err as Error).message}`)
    }
  }

  /** Asks a provider for every model it lists and sends the list to the Models dialog (`models.catalog`). */
  async detectModels(provider: string): Promise<void> {
    const at = new Date().toISOString()
    const local = !!this.registry.providers.get(provider)?.local
    try {
      const listed = await this.registry.catalog(provider)
      this.catalogs.set(provider, listed)
      const models = listed.map((m) => ({
        id: m.id,
        ref: `${provider}/${m.id}`,
        context: m.context,
        priceIn: local ? 0 : m.price?.in,
        priceOut: local ? 0 : m.price?.out,
        pickable: local || !!m.price
      }))
      this.log(`models: ${provider} lists ${models.length} chat model(s)`)
      this.emit({ type: 'models.catalog', provider, models, at })
    } catch (err) {
      this.emit({ type: 'models.catalog', provider, models: [], error: (err as Error).message, at })
    }
  }

  /**
   * Shows models in the pickers or hides them, in config/models.md. Showing a model the engine doesn't know yet adds it to `picked`
   * with the context and price its provider listed; a paid model without a listed price is refused. Hiding a picked model removes it.
   */
  async showModels(refs: string[], shown: boolean): Promise<void> {
    await this.editModelChoices((picked, hidden) => this.applyShowModels(picked, hidden, refs, shown))
  }

  /**
   * Adds a model the provider doesn't list (or that can't be listed: Anthropic, Gemini) to `picked` in config/models.md.
   * A paid provider's model needs both prices, so the budget can count it; a known model is only shown again.
   */
  async addModel(cmd: { provider: string; id: string; priceIn?: number; priceOut?: number; context?: number }): Promise<void> {
    const id = cmd.id.trim()
    const p = this.registry.providers.get(cmd.provider)
    if (!id || !p || p.kind === 'search') return this.log(`addModel: no provider "${cmd.provider}" or an empty id`)
    const price = (v?: number) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined)
    const priceIn = p.local ? 0 : price(cmd.priceIn)
    const priceOut = p.local ? 0 : price(cmd.priceOut)
    if (priceIn === undefined || priceOut === undefined) return this.log(`addModel: ${cmd.provider}/${id} needs its price in and out (USD per 1M tokens, 0 for a free model)`)
    const ref = `${cmd.provider}/${id}`
    await this.editModelChoices((picked, hidden) => {
      hidden.delete(ref)
      if (this.registry.models.has(ref) || picked.some((m) => `${String(m.provider)}/${String(m.id)}` === ref)) return
      const context = typeof cmd.context === 'number' && cmd.context > 0 ? Math.round(cmd.context) : undefined
      picked.push({ provider: cmd.provider, id, family: guessFamily(id), ...(context ? { context } : {}), price_in: priceIn, price_out: priceOut })
      this.log(`models: added ${ref}`)
    })
  }

  /**
   * Sets a provider's limits in `limits` of config/models.md, over providers.md: requests at once (not for a `concurrency: auto`
   * server), per minute and per day (0: no limit). A raised limit frees waiting requests at once.
   */
  async setProviderLimits(cmd: { provider: string; concurrency?: number; rpm?: number; rpd?: number }): Promise<void> {
    const p = this.registry.providers.get(cmd.provider)
    if (!p || p.kind === 'search') return this.log(`setProviderLimits: no provider "${cmd.provider}"`)
    const count = (v: number | undefined, min: number) => (typeof v === 'number' && Number.isFinite(v) && v >= min ? Math.round(v) : undefined)
    const set: Record<string, number> = {}
    const concurrency = p.concurrencyAuto ? undefined : count(cmd.concurrency, 1)
    if (concurrency !== undefined) set.concurrency = concurrency
    const rpm = count(cmd.rpm, 0)
    if (rpm !== undefined) set.rpm = rpm
    const rpd = count(cmd.rpd, 0)
    if (rpd !== undefined) set.rpd = rpd
    if (!Object.keys(set).length) return
    await this.editModelChoices((_picked, _hidden, limits) => {
      limits[p.id] = { ...(limits[p.id] ?? {}), ...set }
      this.log(`models: ${p.id} limits ${Object.entries(set).map(([k, v]) => `${k} ${v || 'none'}`).join(', ')}`)
    })
    const now = this.registry.providers.get(p.id)
    if (now) this.router.limiter.wakeAll(now)
  }

  private providersFile(): string {
    return path.join(this.dataDir, 'config', 'providers.md')
  }

  /**
   * Adds a custom OpenAI-compatible provider (`custom: true`) to config/providers.md, or edits it when `cmd.id` is given, then stores its key
   * in the credential store. An empty key on an edit keeps the stored one. Answers with `provider.saved`.
   */
  async saveCustomProvider(cmd: Extract<Command, { type: 'saveCustomProvider' }>): Promise<void> {
    const at = new Date().toISOString()
    try {
      const apiKey = cmd.apiKey?.trim() || undefined
      const r = await saveCustomEntry(this.providersFile(), { ...cmd, withKey: !!apiKey })
      this.log(`providers: ${r.created ? 'added' : 'changed'} custom provider ${r.id}`)
      if (apiKey) {
        try {
          setStoredKey(r.apiKeyEnv, apiKey)
          this.log(`stored secret ${r.apiKeyEnv}`) // never the value
        } catch (err) {
          this.log(`could not store ${r.apiKeyEnv}: ${(err as Error).message}`)
          this.emit({ type: 'engine.warning', message: `The provider was saved, but its key could not be stored: ${(err as Error).message}` })
        }
      }
      await this.registry.load()
      this.warnAliases()
      this.emit(await this.snapshot())
      this.emit({ type: 'secrets.updated', secretsSet: this.secretsSet() })
      this.emit({ type: 'provider.saved', id: r.id, at })
      this.scheduler.changeModel()
      this.scheduler.kick()
      void this.discoverModels() // a provider that was just added lists its models
    } catch (err) {
      this.log(`saveCustomProvider: ${(err as Error).message}`)
      this.emit({ type: 'provider.saved', error: (err as Error).message, at })
    }
  }

  /**
   * Removes a custom provider: its entry in providers.md, its stored key, its refs in config/models.md (`picked`, `hidden`, `limits`) and its rows in
   * the fallback list of settings.md. Role lists in roles.md that name it stay: they show as unknown models, like any removed model.
   */
  async removeCustomProvider(id: string): Promise<void> {
    const at = new Date().toISOString()
    try {
      const { apiKeyEnv } = await removeCustomEntry(this.providersFile(), id)
      if (deleteStoredKey(apiKeyEnv)) this.log(`deleted secret ${apiKeyEnv}`)
      // the fallback rows and the last resort model of settings.md
      const file = this.settingsFile()
      try {
        const doc = await readMd(file)
        const rows = Array.isArray(doc.data.fallbacks) ? (doc.data.fallbacks as string[]) : []
        const left = rows.filter((r) => !r.startsWith(`${id}/`))
        const lastResort = typeof doc.data.last_resort_model === 'string' && doc.data.last_resort_model.startsWith(`${id}/`)
        if (left.length !== rows.length || lastResort) {
          const next: Record<string, unknown> = { ...doc.data }
          if (left.length > 0) next.fallbacks = left
          if (lastResort) next.last_resort_model = ''
          await writeMd(file, next, doc.body)
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.log(`removeCustomProvider: settings.md: ${(err as Error).message}`)
      }
      await this.loadSettings()
      await this.editModelChoices((picked, hidden, limits) => {
        for (let i = picked.length - 1; i >= 0; i--) if (picked[i]!.provider === id) picked.splice(i, 1)
        for (const ref of [...hidden]) if (ref.startsWith(`${id}/`)) hidden.delete(ref)
        delete limits[id]
      })
      this.catalogs.delete(id)
      this.log(`providers: removed custom provider ${id}`)
      this.warnAliases()
      this.scheduler.changeModel()
      this.emit({ type: 'secrets.updated', secretsSet: this.secretsSet() })
      this.emit({ type: 'provider.saved', id, removed: true, at })
    } catch (err) {
      this.log(`removeCustomProvider: ${(err as Error).message}`)
      this.emit({ type: 'provider.saved', id, error: (err as Error).message, at })
    }
  }

  /** `GET /models` of an address, with the given key (or the stored key of provider `cmd.id`), for the form's Test button. Answers with `provider.tested`. */
  async testCustomProvider(cmd: { baseUrl: string; apiKey?: string; id?: string }): Promise<void> {
    const at = new Date().toISOString()
    try {
      const baseUrl = checkBaseUrl(cmd.baseUrl)
      const env = cmd.id ? this.registry.providers.get(cmd.id)?.apiKeyEnv : undefined
      const apiKey = cmd.apiKey?.trim() || (env ? resolveKey(env) : undefined)
      const client = new OpenAiCompatClient({ id: 'test', baseUrl, apiKey, fetchImpl: this.opts.registry?.fetchImpl })
      const listed = await client.listModelInfo()
      this.emit({ type: 'provider.tested', baseUrl: cmd.baseUrl, ok: true, count: listed.length, at })
    } catch (err) {
      const e = err as Error & { cause?: { code?: string; errors?: { code?: string }[] } }
      // a refused or unknown address only says "fetch failed": add its reason
      const code = e.cause?.code ?? e.cause?.errors?.find((x) => x.code)?.code
      const message = e.message === 'fetch failed' ? `network error: ${e.message}${code ? ` (${code})` : ''}` : e.message
      this.emit({ type: 'provider.tested', baseUrl: cmd.baseUrl, ok: false, error: message, at })
    }
  }

  /** Reads `picked` and `hidden` of config/models.md, lets `change` edit them, writes the file and sends the pickers the result. */
  private async editModelChoices(change: (picked: Record<string, unknown>[], hidden: Set<string>, limits: Record<string, Record<string, number>>) => void): Promise<void> {
    const file = this.registry.modelsFile()
    let doc
    try {
      doc = await readMd(file)
    } catch {
      doc = { data: { kind: 'models' } as Record<string, unknown>, body: MODELS_MD_BODY }
    }
    const picked = Array.isArray(doc.data.picked) ? (doc.data.picked as Record<string, unknown>[]) : []
    const hidden = new Set(Array.isArray(doc.data.hidden) ? (doc.data.hidden as string[]) : [])
    const limits = doc.data.limits && typeof doc.data.limits === 'object' ? (doc.data.limits as Record<string, Record<string, number>>) : {}
    change(picked, hidden, limits)
    await writeMd(file, { ...doc.data, kind: 'models', picked, hidden: [...hidden].sort(), limits }, doc.body || MODELS_MD_BODY)
    await this.registry.load()
    this.emit(await this.snapshot()) // the pickers follow
    this.scheduler.kick()
  }

  private applyShowModels(picked: Record<string, unknown>[], hidden: Set<string>, refs: string[], shown: boolean): void {
    const isPicked = (ref: string) => picked.findIndex((m) => `${String(m.provider)}/${String(m.id)}` === ref)
    for (const ref of new Set(refs)) {
      const slash = ref.indexOf('/')
      const provider = ref.slice(0, slash)
      const id = ref.slice(slash + 1)
      const p = this.registry.providers.get(provider)
      if (slash < 1 || !p) {
        this.log(`showModels: unknown model ${ref}`)
        continue
      }
      if (!shown) {
        const i = isPicked(ref)
        if (i >= 0) picked.splice(i, 1)
        else hidden.add(ref)
        continue
      }
      hidden.delete(ref)
      if (this.registry.models.has(ref) || isPicked(ref) >= 0) continue
      const m = this.catalogs.get(provider)?.find((x) => x.id === id)
      if (!m) {
        this.log(`showModels: ${provider} has not listed ${id} (detect its models first)`)
        continue
      }
      if (!p.local && !m.price) {
        this.log(`showModels: ${ref} has no listed price, so the budget could not count it: add it to providers.md with its price`)
        continue
      }
      picked.push({
        provider,
        id,
        family: guessFamily(id),
        ...(m.context ? { context: m.context } : {}),
        ...(m.maxOutput ? { max_output: m.maxOutput } : {}),
        price_in: p.local ? 0 : m.price!.in,
        price_out: p.local ? 0 : m.price!.out,
        ...(!p.local && m.price!.cachedIn !== undefined ? { price_cached_in: m.price!.cachedIn } : {})
      })
    }
  }

  /** `--only <idea>` on the command line: wins over `only` in factory.md and is never written. */
  onlyOverride?: string

  /** Does the idea named by `only` exist? A missing one is warned about loudly (nothing would ever run), and false is returned. */
  async checkOnly(): Promise<boolean> {
    const only = this.onlyIdea()
    if (!only || (await this.ideas.list()).some((i) => i.slug === only)) return true
    const message = `single-idea run: there is no idea "${only}" in ideas/, so no job will run. Fix \`only\` in config/factory.md (or --only), or clear it.`
    this.log(`WARNING: ${message}`)
    this.emit({ type: 'engine.warning', message })
    return false
  }

  /** The one idea the factory works on (`only`), or undefined for all. */
  onlyIdea(): string | undefined {
    return this.onlyOverride || this.factory.only || undefined
  }

  /** Is the job part of the run? Always, unless `only` is set: then its idea, or its book's idea, must be that idea. */
  async jobInScope(job: { idea?: string | null; book?: string | null }): Promise<boolean> {
    const only = this.onlyIdea()
    if (!only) return true
    if (job.idea) return job.idea === only
    if (job.book) return (await this.books.read(job.book))?.data.idea === only
    return false
  }

  /** Persists `only` in config/factory.md (null clears it). */
  async setOnly(idea: string | null): Promise<void> {
    const file = this.factoryFile()
    let doc
    try {
      doc = await readMd(file)
    } catch {
      doc = { data: { kind: 'factory' } as Record<string, unknown>, body: '' }
    }
    const { only: _drop, ...rest } = doc.data as Record<string, unknown>
    await writeMd(file, idea ? { ...rest, only: idea } : rest, doc.body)
    this.factory = { ...this.factory, only: idea ?? undefined }
    this.pipeline.kick()
  }

  /** Persists pause all in config/factory.md. */
  async setPaused(paused: boolean): Promise<void> {
    const file = this.factoryFile()
    let doc
    try {
      doc = await readMd(file)
    } catch {
      doc = { data: { kind: 'factory' } as Record<string, unknown>, body: '' }
    }
    await writeMd(file, { ...doc.data, paused }, doc.body)
    const changed = this.factory.paused !== paused
    this.factory = { ...this.factory, paused }
    if (changed) this.emit({ type: 'factory.paused', paused })
  }

  /** Changes how many books are worked on at the same time (`max_books_in_progress` in config/factory.md). */
  async setMaxBooksInProgress(n: number): Promise<void> {
    const max = Math.min(20, Math.max(1, Math.round(n) || 1))
    if (max === this.factory.max_books_in_progress) return
    const file = this.factoryFile()
    let doc
    try {
      doc = await readMd(file)
    } catch {
      doc = { data: { kind: 'factory' } as Record<string, unknown>, body: '' }
    }
    await writeMd(file, { ...doc.data, max_books_in_progress: max }, doc.body)
    this.factory = { ...this.factory, max_books_in_progress: max }
    this.pipeline.kick() // a higher limit lets the editor-in-chief start a book now
  }

  /**
   * Assigns an agent to one book in progress, or frees it (`book: null`). The agent then only takes that book's jobs.
   * A writer also becomes the book's writer: the book's next writer jobs go to it, and reviewers avoid its model family.
   */
  async assignBook(agentId: string, book: string | null, exclusive = false): Promise<void> {
    const def = this.agents.get(agentId)
    if (!def) return this.log(`assignBook: no agent "${agentId}"`)
    if (book !== null) {
      const b = await this.books.read(book)
      if (!b || TERMINAL_BOOK_STAGES.has(b.data.stage)) return this.log(`assignBook: "${book}" is not a book in progress`)
      if (def.data.role === 'writer' && b.data.writer_agent !== def.id) {
        const family = this.router.candidates('writer', { agentModel: def.data.model })[0]?.family
        await this.books.update(book, () => ({ author: def.data.name, writer_agent: def.id, ...(family ? { writer_family: family } : {}) }))
        // writer jobs already queued were meant for the old writer
        for (const job of await this.jobs.list('queued')) {
          if (job.data.book === book && job.data.role === 'writer' && job.data.agent_hint !== def.id) {
            await this.jobs.update('queued', job.id, { agent_hint: def.id }).catch(() => undefined) // claimed meanwhile
          }
        }
        this.log(`${def.id} is now the writer of ${book}`)
        await this.emitBookUpdated(book)
      }
    }
    await this.agents.patch(agentId, { pin: book, pin_exclusive: book !== null && exclusive })
    this.emitAgentUpdated(agentId)
    this.scheduler.kick()
  }

  /** Book slug -> its `role_models` (each role as an ordered list), read from book.md and kept for a few seconds (the scheduler asks for every queued job on every tick). */
  private bookModels = new Map<string, { at: number; models: Record<string, string[]>; noLocalFallback: boolean }>()

  /** Story slug -> its `role_models`, for the `start_book` job that makes the story's book (the book does not exist yet). */
  private ideaModels = new Map<string, { at: number; models: Record<string, string[]>; noLocalFallback: boolean }>()

  private static listsOf(raw: RoleModels | undefined): Record<string, string[]> {
    return Object.fromEntries(Object.entries(raw ?? {}).map(([role, v]) => [role, roleModelList(v)] as const))
  }

  private async ideaModel(idea: string, role: string): Promise<string[] | undefined> {
    let hit = this.ideaModels.get(idea)
    if (!hit || Date.now() - hit.at > 3000) {
      const data = (await this.ideas.list()).find((i) => i.slug === idea)?.data
      hit = { at: Date.now(), models: Engine.listsOf(data?.role_models), noLocalFallback: data?.no_local_fallback === true }
      this.ideaModels.set(idea, hit)
    }
    return hit.models[role]?.length ? hit.models[role] : undefined
  }

  private async bookModel(book: string, role: string): Promise<string[] | undefined> {
    let hit = this.bookModels.get(book)
    if (!hit || Date.now() - hit.at > 3000) {
      const data = (await this.books.read(book))?.data
      hit = { at: Date.now(), models: Engine.listsOf(data?.role_models), noLocalFallback: data?.no_local_fallback === true }
      this.bookModels.set(book, hit)
    }
    return hit.models[role]?.length ? hit.models[role] : undefined
  }

  /**
   * SCP-78: the models a job of the book would try per role and where they come from, first layer that has models wins:
   * book (its own `role_models`), format (copied from the format's defaults, see `format_defaults`), agent (a hired agent of the role with a model),
   * role (roles.md) and global (the shared fallbacks, then the last resort). Reads book.md and writes nothing.
   */
  async effectiveModels(book: string): Promise<Record<string, EffectiveModel>> {
    const data = (await this.books.read(book))?.data
    const own = data?.role_models ?? {}
    const marked = new Set(data?.format_defaults?.roles ?? [])
    const roles = new Set([...Object.keys(this.registry.roles.roles), ...Object.keys(own)])
    const out: Record<string, EffectiveModel> = {}
    for (const role of [...roles].sort()) {
      const mine = roleModelList(own[role])
      if (mine.length) {
        out[role] = { models: mine, source: marked.has(role) ? 'format' : 'book' }
        continue
      }
      const agentModels = [...new Set(this.agents.list().filter((a) => a.data.role === role && a.data.model).map((a) => this.registry.resolve(a.data.model!)))]
      if (agentModels.length) {
        out[role] = { models: agentModels, source: 'agent' }
        continue
      }
      if (this.registry.roles.roles[role]?.models.length) {
        out[role] = { models: this.registry.roleModelRefs(role), source: 'role' }
        continue
      }
      const global = this.registry.fallbackRefs().map((r) => this.registry.resolve(r))
      const last = this.registry.lastResort()?.ref
      if (last && !global.includes(last)) global.push(last)
      out[role] = { models: global, source: 'global' }
    }
    return out
  }

  /** SCP-62: `no_local_fallback` of the book, else of the story the job comes from (from the same caches as the book's models). */
  private async noLocalFallback(book: string | null | undefined, idea: string | null | undefined): Promise<boolean> {
    if (book) {
      await this.bookModel(book, '')
      return this.bookModels.get(book)?.noLocalFallback === true
    }
    if (idea) {
      await this.ideaModel(idea, '')
      return this.ideaModels.get(idea)?.noLocalFallback === true
    }
    return false
  }

  /**
   * The context window a prompt of `role` is sized to. Without a book: the first candidate's. With a book, the book's own models count
   * (read from the cache the scheduler fills before it launches a job of the book): `first` is the first candidate's window, `largest` the
   * largest window among the models of the book's list (among all candidates when the book has no list; an unknown window means no cut),
   * so a whole-book prompt is only cut down when no model of the list can take it (SCP-61).
   */
  private contextTokens(role: string, book?: string | null, pick: 'first' | 'largest' = 'first'): number | undefined {
    const own = book ? this.bookModels.get(book)?.models[role] : undefined
    const list = this.router.candidates(role, { bookModels: own?.length ? own : undefined, noLocalFallback: book ? this.bookModels.get(book)?.noLocalFallback === true : false })
    if (pick === 'largest' && list.length > 0) {
      // the models the job may use: the book's list when it has one, else every candidate. A model with no known window can take any prompt.
      const wanted = new Set((own ?? []).map((r) => this.registry.resolve(r) ?? r))
      const usable = own?.length ? list.filter((m) => wanted.has(m.ref)) : list
      if (usable.length > 0) return usable.some((m) => m.context === undefined) ? undefined : Math.max(...usable.map((m) => m.context!))
    }
    return list[0]?.context
  }

  /** SCP-61: a job of the book was answered by a model outside its list: kept in book.md (newest last, at most 20), shown in the book's status and `get_book`. */
  private async recordDeviation(book: string, d: ModelDeviation): Promise<void> {
    await this.books.update(book, (data) => ({ model_deviations: [...((data.model_deviations as ModelDeviation[] | undefined) ?? []), d].slice(-20) }))
    await this.emitBookUpdated(book)
  }

  /** Gives a rejected or published book one more round (see `Pipeline.reopenBook`). Returns the reason when it can't be reopened, else null. */
  async reopenBook(book: string, mode: 'rewrite' | 'review', chapters?: number[]): Promise<string | null> {
    const res = await this.pipeline.reopenBook(book, mode, chapters)
    if (!res.ok) {
      this.log(`reopenBook: ${res.error}`)
      return res.error
    }
    await this.emitBookUpdated(book)
    return null
  }

  /** Merges a non-fiction book's unmerged research notes into its fact base now (see `Pipeline.refreshFactbase`). */
  refreshFactbase(slug: string): Promise<{ queued: string | null; unmerged: number }> {
    return this.pipeline.refreshFactbase(slug)
  }

  /** Sets or removes the model, or the ordered list of models, a book uses for a role. Its running jobs of that role switch at once. */
  private async setBookModel(book: string, role: string, model: string | string[] | null): Promise<void> {
    const b = await this.books.read(book)
    if (!b) return this.log(`setBookModel: no book "${book}"`)
    const list = roleModelList(model)
    const next = { ...b.data.role_models }
    const value = roleModelValueOf(list)
    if (value !== undefined) next[role] = value
    else delete next[role]
    await this.books.update(book, (data) => {
      data.role_models = next
      // SCP-78: a role set by hand is no longer the format's
      const fd = data.format_defaults as FormatDefaults | undefined
      if (fd?.roles?.includes(role)) {
        const roles = fd.roles.filter((r) => r !== role)
        if (roles.length === 0 && !fd.style) delete data.format_defaults
        else data.format_defaults = { ...fd, roles }
      }
    })
    // refill the cache with the new map (the prompt window of a running job reads it at once)
    this.bookModels.set(book, { at: Date.now(), models: Engine.listsOf(next), noLocalFallback: this.bookModels.get(book)?.noLocalFallback ?? b.data.no_local_fallback === true })
    this.log(`book ${book}: ${role} ${list.length ? `uses ${list.join(', ')}` : 'back to its role list'}`)
    this.scheduler.bookModelChanged(book, role, list.length ? list : undefined)
    await this.emitBookUpdated(book)
    this.scheduler.kick()
  }

  /**
   * SCP-62: allows or forbids models on this machine outside the book's own list for its jobs (`no_local_fallback` in book.md). A running job on such a
   * model goes back to the queue; the others rebuild their model list.
   */
  private async setBookLocalFallback(book: string, flag: boolean): Promise<void> {
    const b = await this.books.read(book)
    if (!b) return this.log(`setBookLocalFallback: no book "${book}"`)
    await this.books.update(book, (data) => {
      if (flag) data.no_local_fallback = true
      else delete data.no_local_fallback
    })
    this.bookModels.set(book, { at: Date.now(), models: Engine.listsOf(b.data.role_models), noLocalFallback: flag })
    this.log(`book ${book}: local fallback ${flag ? 'off' : 'on'}`)
    this.scheduler.bookFallbackChanged(book, flag)
    await this.emitBookUpdated(book)
    this.scheduler.kick()
  }

  /**
   * SCP-60: sets (or, empty, removes) the name a book shows as its author. A published book's cover, EPUB and reader are made again
   * (`remakeCover`: the old cover PNG goes, the EPUB is rebuilt now and again when the new PNG is drawn); a book in progress uses it at its publish.
   */
  private async setBookByline(book: string, byline: string): Promise<void> {
    const b = await this.books.read(book)
    if (!b) return this.log(`setBookByline: no book "${book}"`)
    const clean = byline.replace(/\s+/g, ' ').trim().slice(0, 200)
    await this.books.update(book, (data) => {
      if (clean) return { byline: clean }
      delete data.byline
    })
    this.log(`book ${book}: byline ${clean ? `"${clean}"` : 'removed'}`)
    if (b.data.stage === 'published') await this.pipeline.remakeCover(book)
    await this.emitBookUpdated(book)
  }

  /** A published or rejected book has no more jobs: its assigned agents go back to taking any job. */
  private async releasePins(book: string): Promise<void> {
    for (const def of this.agents.list()) {
      if (def.data.pin !== book) continue
      await this.agents.patch(def.id, { pin: null, pin_exclusive: false })
      this.emitAgentUpdated(def.id)
    }
    this.scheduler.kick()
  }

  /** Changes a role default: puts the model first in the role's list in config/roles.md. */
  async setRoleModel(role: string, model: string): Promise<void> {
    const file = path.join(this.dataDir, 'config', 'roles.md')
    const doc = await readMd(file)
    const roles = { ...((doc.data.roles as Record<string, { models?: string[] }> | undefined) ?? {}) }
    const old = roles[role]?.models ?? []
    roles[role] = { ...roles[role], models: [model, ...old.filter((m) => m !== model)] }
    await writeMd(file, { ...doc.data, roles }, doc.body)
    await this.registry.load()
  }

  // ---- file changes ----

  /** True for the change event of the engine's own spend-summary write to config/budget.md: not a config change. */
  async isOwnWrite(e: WatchEvent): Promise<boolean> {
    if (e.rel !== 'config/budget.md' || e.change !== 'change' || this.budget.lastSummaryText === undefined) return false
    try {
      return (await fs.readFile(e.path, 'utf8')) === this.budget.lastSummaryText
    } catch {
      return false
    }
  }

  async handleWatch(e: WatchEvent): Promise<void> {
    try {
      if (e.kind === 'agent') {
        const id = path.basename(e.rel, '.md')
        await this.agents.reloadFile(id)
        this.syncAgents()
        this.emitAgentUpdated(id)
      } else if (e.kind === 'topics') {
        await this.emitTopics()
      } else if (e.kind === 'idea') {
        await this.emitIdeas()
        await this.emitSeries() // a story of a series changed: the series list shows it
      } else if (e.kind === 'series') {
        await this.emitSeries()
      } else if (e.kind === 'config') {
        const name = path.basename(e.rel, '.md')
        if (name === 'providers' || name === 'roles' || name === 'models') {
          await this.registry.load()
          this.warnAliases()
          if (name !== 'providers') this.scheduler.changeModel() // running jobs follow a changed role list
          this.emit(await this.snapshot()) // the pickers show the models and role defaults
          if (name === 'providers') void this.discoverModels()
        }
        else if (name === 'budget') await this.budget.loadCaps()
        else if (name === 'factory') {
          const before = this.factory.paused
          await this.loadFactory()
          if (before !== this.factory.paused) this.emit({ type: 'factory.paused', paused: this.factory.paused })
        } else if (name === 'settings') {
          await this.loadSettings()
          await this.registry.load() // the fallback list and the LM Studio context may have changed
          this.warnAliases()
          this.scheduler.changeModel() // running jobs follow changed default models or their order
        }
        else if (name === 'quality' || name === 'formats') {
          await this.loadQualityAndFormats()
          if (name === 'formats') this.warnFormatModels()
        }
      }
    } catch (err) {
      this.log(`could not reload ${e.rel}: ${(err as Error).message} (keeping the previous version)`)
    }
    this.scheduler.kick()
    if (e.kind !== 'agent') this.pipeline.kick()
  }

  // ---- settings, secrets, agents, topics, books ----

  private settingsFile(): string {
    return path.join(this.dataDir, 'config', 'settings.md')
  }

  async loadSettings(): Promise<void> {
    try {
      this.settings = parseMdWith(await fs.readFile(this.settingsFile(), 'utf8'), settingsSchema, this.settingsFile()).data
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.log(`config/settings.md: ${(err as Error).message}`)
    }
    this.registry.setDefaults(modelDefaultsOf(this.settings))
  }

  /** Aliases already reported, so a reload that changes nothing stays quiet. */
  private aliasWarned = new Set<string>()

  /** Logs once each alias of roles.md that names no row of the fallback list (its model is skipped like an unknown one). */
  private warnAliases(): void {
    const now = new Set(this.registry.unresolvedAliases())
    for (const a of now) if (!this.aliasWarned.has(a)) this.log(`roles.md: "${a}" names no row in the fallback list`)
    this.aliasWarned = now
  }

  settingsSummary(): SettingsSummary {
    const s = this.settings
    return {
      kindleAddress: s.kindle_address,
      fromAddress: s.from_address,
      smtpHost: s.smtp_host,
      smtpPort: s.smtp_port,
      smtpUser: s.smtp_user,
      smtpSecure: s.smtp_secure,
      fallbacks: s.fallbacks,
      fallbackShared: s.fallback_shared,
      lmstudioParallel: s.lmstudio_parallel,
      lmstudioContext: s.lmstudio_context,
      lmstudioTtlMinutes: s.lmstudio_ttl_minutes,
      maxBooksInProgress: this.factory.max_books_in_progress
    }
  }

  /** The only secrets the UI may set: the SMTP password and the key variables named in providers.md. */
  allowedSecrets(): string[] {
    const names = new Set(['SCRIPTORIUM_SMTP_PASSWORD'])
    for (const p of this.registry.providers.values()) if (p.apiKeyEnv) names.add(p.apiKeyEnv)
    return [...names]
  }

  /** The key names the UI may set for providers (every `api_key_env`), for the Settings key select. */
  keyNames(): string[] {
    return this.allowedSecrets().filter((n) => n !== 'SCRIPTORIUM_SMTP_PASSWORD')
  }

  secretsSet(): string[] {
    return this.allowedSecrets().filter((n) => !!resolveKey(n))
  }

  /** Builds the draft reader of a book and sends `draft.ready`. */
  async emitDraft(slug: string): Promise<void> {
    try {
      const { dir, pages } = await this.books.buildDraft(slug)
      const chapters = (await this.books.chapters(slug)).map((c) => ({ n: c.n, title: c.title, words: c.words }))
      this.emit({ type: 'draft.ready', book: slug, dir, pages, notes: await this.books.ownerNotes(slug), chapters, at: Date.now() })
    } catch (err) {
      this.log(`readDraft ${slug}: ${(err as Error).message}`)
    }
  }

  /** Tells the UI that an agent's file changed (model override, paused). */
  emitAgentUpdated(id: string): void {
    const def = this.agents.get(id)
    if (def && this.knownAgents.has(id)) this.emit({ type: 'agent.updated', agent: agentSummary(def, this.scheduler, this.router) })
  }

  /** Emits agent.hired / agent.removed for the differences since the last time. */
  syncAgents(): void {
    const now = new Map(this.agents.list().map((a) => [a.id, a]))
    for (const [id, def] of now) {
      if (!this.knownAgents.has(id)) {
        this.knownAgents.add(id)
        this.emit({ type: 'agent.hired', agent: agentSummary(def, this.scheduler, this.router) })
      }
    }
    for (const id of [...this.knownAgents]) {
      if (!now.has(id)) {
        this.knownAgents.delete(id)
        this.emit({ type: 'agent.removed', agent: id })
      }
    }
  }

  async emitTopics(): Promise<void> {
    this.emit({ type: 'topics.updated', topics: (await this.topics.read()).map(topicSummary) })
    // a topic switched on or off, or a new target, changes which generated ideas are blocked
    await this.emitIdeas()
  }

  /** The owner's open stories and the last used ones, as the UI and MCP list them. */
  async listIdeaSummaries(): Promise<IdeaSummary[]> {
    const [ideas, topics] = [await this.ideas.list(), await this.topics.read()]
    return ideaSummaries(ideas, 10, await allIdeaBlocks(this.dataDir, ideas, topics))
  }

  async emitIdeas(): Promise<void> {
    this.emit({ type: 'ideas.updated', ideas: await this.listIdeaSummaries() })
  }

  /** The series with their books in order, as the UI and MCP list them. */
  async listSeriesSummaries(): Promise<SeriesSummary[]> {
    return seriesSummaries({ series: this.series, books: this.books, ideas: this.ideas })
  }

  async emitSeries(): Promise<void> {
    this.emit({ type: 'series.updated', series: await this.listSeriesSummaries() })
  }

  /** Creates a series from a brief (its title names it). Throws when there is no title. */
  async addSeries(brief: StoryBrief): Promise<SeriesFile> {
    const s = await this.series.create(brief)
    this.log(`series "${s.title}" added (${s.slug})`)
    await this.emitSeries()
    return s
  }

  /** Replaces the brief of a series. Throws when there is no such series. */
  async updateSeries(slug: string, brief: StoryBrief): Promise<SeriesFile> {
    const s = await this.series.update(slug, brief)
    this.log(`series "${s.title}" changed (${s.slug})`)
    await this.emitSeries()
    return s
  }

  /**
   * The brief with its series checked and numbered: a story of a series must name a series that exists, and gets the next free
   * `series_index` unless it keeps the one it has (a story moved to another series is numbered again).
   */
  private async withSeries(brief: StoryBrief, was?: IdeaFile): Promise<StoryBrief> {
    const slug = brief.series?.trim()
    if (!slug) {
      const { series: _s, seriesIndex: _i, ...rest } = brief
      return rest
    }
    if (!(await this.series.get(slug))) throw new Error(`no series "${slug}" (list_series shows the slugs)`)
    const keeps = brief.seriesIndex && (!was || was.data.series === slug)
    const seriesIndex = keeps ? brief.seriesIndex : nextSeriesIndex(slug, await bookRefs(this.books), (await this.ideas.list()).filter((i) => i.slug !== was?.slug))
    return { ...brief, series: slug, seriesIndex }
  }

  /**
   * A newspaper article is written for a section (a topic of kind `article`) with an article format, and nothing else is: a brief that names a
   * book topic with an article format, or a section with a book format, is refused. A story with only a format (no topic) is an article of no section.
   */
  private async checkArticleBrief(brief: StoryBrief): Promise<void> {
    const fmt = brief.format ? this.formats.find((f) => f.id === brief.format) : undefined
    const topic = brief.topic ? (await this.topics.read()).find((t) => t.id === brief.topic) : undefined
    const articleFormats = this.formats.filter((f) => f.enabled && f.article).map((f) => f.id).join(', ') || '(no article format is enabled)'
    if (topic?.kind === ARTICLE_KIND && fmt && !fmt.article) {
      throw new Error(`"${topic.id}" is a newspaper section (kind article): its format must be an article format (${articleFormats}), not "${fmt.id}"`)
    }
    if (fmt?.article && topic && topic.kind !== ARTICLE_KIND) {
      throw new Error(`"${fmt.id}" is an article format, but "${topic.id}" is a ${topic.kind} topic: articles go in a newspaper section (a topic of kind article, e.g. news-technology; list_topics shows them)`)
    }
    if (fmt?.article && brief.sourceBook) throw new Error('an article cannot adapt a book (source_book is for visual novel scripts and screenplays)')
  }

  /** SCP-78: copies the defaults (`models`, `style`) of the brief's format into the brief where it leaves them unset, and marks them in `formatDefaults`. No format: unchanged. */
  private withFormatDefaults(brief: StoryBrief): StoryBrief {
    const fmt = this.formats.find((f) => f.id === brief.format)
    if (!fmt && !brief.formatDefaults) return brief
    const r = applyFormatDefaults(fmt, { models: brief.models, style: brief.style, formatDefaults: brief.formatDefaults })
    const { models: _m, formatDefaults: _fd, ...rest } = brief
    return { ...rest, style: r.style, ...(r.models ? { models: r.models } : {}), ...(r.formatDefaults ? { formatDefaults: r.formatDefaults } : {}) }
  }

  /** Creates a story from a brief. Throws when the brief is empty, or names an article format and a topic that is not a newspaper section (or the other way round). */
  async addStory(brief: StoryBrief): Promise<IdeaFile> {
    await this.checkArticleBrief(brief)
    brief = this.withFormatDefaults(await this.withSeries(brief))
    const idea = await this.ideas.createStory(brief)
    this.log(`story "${idea.title}" added (${idea.slug})`)
    await this.emitIdeas()
    if (idea.data.series) await this.emitSeries()
    this.pipeline.kick()
    return idea
  }

  /**
   * The script writer: a story that adapts a published book into a visual novel script or a screenplay (`format` is an enabled script format: a visual novel, linear or with choices, or a screenplay such as short-film).
   * The story waits until the source is published (it is, here) and a book starts from it like from any story. The title defaults to the source's.
   * Throws when the book does not exist or is not published, the format is not an enabled script format (or is a picture-book format: a picture book is written from a story that fixes it, not adapted), or the same adaptation is already waiting.
   */
  async adaptBook(input: { book: string; format: string; title?: string; notes?: string; models?: RoleModels }): Promise<IdeaFile> {
    const src = await this.books.read(input.book)
    if (!src) throw new Error(`no book "${input.book}" (list_books shows the slugs)`)
    if (src.data.article === true) throw new Error(`"${src.data.title}" is a newspaper article: only a book can be adapted into a script`)
    if (src.data.stage !== 'published') throw new Error(`"${src.data.title}" is not published yet (stage ${src.data.stage}): only a finished book can be adapted`)
    const fmt = this.formats.find((f) => f.enabled && f.id === input.format)
    if (!fmt?.script) {
      const ids = (screen: boolean) => this.formats.filter((f) => f.enabled && f.script && !f.picture_book && !!f.screenplay === screen).map((f) => f.id).join(', ') || '(none enabled)'
      throw new Error(`"${input.format}" is not a script format. Visual novel formats: ${ids(false)}. Screenplay formats: ${ids(true)}`)
    }
    if (fmt.picture_book) {
      throw new Error(`"${fmt.id}" is a picture-book format: adapt_book turns a published book into a visual novel script or a screenplay, not a picture book. Write a picture book from a story that fixes the format: add_story {format: "${fmt.id}"}`)
    }
    if ((await this.ideas.list()).some((i) => i.data.status === 'open' && i.data.source_book === input.book && i.data.format === fmt.id)) {
      throw new Error(`an adaptation of "${src.data.title}" as ${fmt.id} is already waiting for its book`)
    }
    const notes = input.notes?.trim() ?? ''
    const brief: StoryBrief = {
      ...emptyBrief(),
      title: input.title?.trim() || src.data.title,
      premise: `A ${fmt.name.toLowerCase()} ${fmt.screenplay ? 'screenplay' : 'script'} adapted from the owner's published book "${src.data.title}". Keep the book's story, characters, setting and ending.`,
      sections: notes ? [{ heading: 'Notes for the adapter', text: notes }] : [],
      format: fmt.id,
      ...(src.data.genre.trim() ? { genre: src.data.genre.trim() } : {}),
      sourceBook: input.book,
      ...(input.models && Object.keys(input.models).length ? { models: input.models } : {})
    }
    return this.addStory(brief)
  }

  /** Replaces the brief of a story. Throws when there is no such story, or a book was already started from it. */
  async updateStory(slug: string, brief: StoryBrief): Promise<IdeaFile> {
    await this.checkArticleBrief(brief)
    brief = this.withFormatDefaults(await this.withSeries(brief, (await this.ideas.list()).find((i) => i.slug === slug)))
    const idea = await this.ideas.updateStory(slug, brief)
    this.log(`story "${idea.title}" changed (${idea.slug})`)
    await this.emitIdeas()
    await this.emitSeries()
    this.pipeline.kick()
    return idea
  }

  /** The MCP server started (its url) or stopped (null): the snapshot and the UI follow. */
  setMcpUrl(url: string | null): void {
    this.mcpUrl = url
    this.emit({ type: 'mcp.updated', mcp: url ? { url } : null })
  }

  /** Shows a warning in the UI. */
  warn(message: string): void {
    this.log(`warning: ${message}`)
    this.emit({ type: 'engine.warning', message })
  }

  async emitBookUpdated(slug: string): Promise<void> {
    try {
      const book = await bookSummary(this.books, slug, await this.topics.read())
      if (book) this.emit({ type: 'book.updated', book })
    } catch (err) {
      this.log(`book summary for ${slug} failed: ${(err as Error).message}`)
    }
  }

  /** SCP-49: writes out/<slug>-gamebook.epub for a story with choices; says what happened in the log. */
  private async buildGamebook(cmd: { book: string; renumber?: boolean; seed?: string; lang?: string }): Promise<void> {
    const slug = cmd.book
    const book = await this.books.read(slug)
    if (!book) return this.log(`buildGamebook: no book "${slug}"`)
    if (book.data.article === true) return this.log(`buildGamebook: "${slug}" is an article, not a book`)
    if (!(await this.books.branchMap(slug))) return this.log(`buildGamebook: "${slug}" has no choices, so there is no gamebook (the ordinary EPUB is unchanged)`)
    try {
      const out = await this.books.buildEpubFile(slug, { gamebook: { renumber: cmd.renumber, seed: cmd.seed, lang: cmd.lang }, note: (m) => this.log(m) })
      this.log(`gamebook EPUB of "${slug}": ${out}`)
    } catch (err) {
      this.log(`buildGamebook failed for "${slug}": ${(err as Error).message}`)
    }
  }

  /** SCP-50: writes out/<slug>-gamebook.pdf for a story with choices; says what happened in the log. */
  private async buildGamebookPdf(cmd: { book: string; renumber?: boolean; seed?: string; lang?: string }): Promise<void> {
    const slug = cmd.book
    try {
      const out = await this.books.buildGamebookPdf(slug, { renumber: cmd.renumber, seed: cmd.seed, lang: cmd.lang, note: (m) => this.log(m) })
      if (out) this.log(`gamebook PDF of "${slug}": ${out}`)
    } catch (err) {
      this.log(`buildGamebookPdf failed for "${slug}": ${(err as Error).message}`)
    }
  }

  private async sendToKindle(slug: string, gamebook = false): Promise<void> {
    const fail = (error: string) => this.emit({ type: 'kindle.sent', book: slug, ok: false, error })
    const book = await this.books.read(slug)
    if (!book) return fail(`no book "${slug}"`)
    const s = this.settingsSummary()
    if (!s.kindleAddress || !s.fromAddress) return fail('set the Kindle address and the sender address in the settings first')
    if (!this.opts.mailTransport && !s.smtpHost) return fail('set the SMTP server in the settings first')
    const epubPath = this.books.file(slug, 'out', gamebook ? `${slug}-gamebook.epub` : `${slug}.epub`)
    if (book.data.article === true) return fail('an article has no EPUB: it is a web page (out/article.html)')
    if (!(await fs.access(epubPath).then(() => true, () => false))) return fail(gamebook ? 'this book has no gamebook EPUB yet (build it first)' : 'this book has no EPUB yet')
    try {
      const transport = (this.opts.mailTransport ?? smtpTransport)(s, resolveKey('SCRIPTORIUM_SMTP_PASSWORD'))
      await sendEpub(transport, s, { title: book.data.title, author: displayAuthor(book.data) ?? 'Unknown', slug: gamebook ? `${slug}-gamebook` : slug, epubPath })
      this.log(`sent ${slug} to ${s.kindleAddress}`)
      this.emit({ type: 'kindle.sent', book: slug, ok: true })
    } catch (err) {
      fail(String((err as Error).message ?? err).slice(0, 300))
    }
  }

  // ---- commands ----

  async handleCommand(cmd: Command): Promise<void> {
    switch (cmd.type) {
      case 'ping':
        this.emit({ type: 'pong', id: cmd.id, at: new Date().toISOString() })
        return
      case 'snapshot':
        this.emit(await this.snapshot())
        return
      case 'checkServers':
        await this.syncSlots()
        this.emit({ type: 'servers', servers: serverStatuses(this.registry) }) // even when nothing changed, so the button stops waiting
        return
      case 'hire': {
        if (!(ROLES as readonly string[]).includes(cmd.role) && !(cmd.role in this.registry.roles.roles)) {
          this.log(`hire: unknown role ${cmd.role}`)
          return
        }
        const def = await this.agents.hire({ role: cmd.role, name: cmd.name, model: cmd.model })
        this.log(`hired ${def.id}`)
        this.syncAgents()
        this.scheduler.kick()
        return
      }
      case 'fire':
        await this.scheduler.fire(cmd.agent, !!cmd.now)
        return
      case 'pause':
        await this.agents.patch(cmd.agent, { paused: true })
        this.emitAgentUpdated(cmd.agent)
        this.scheduler.kick()
        return
      case 'resume':
        await this.agents.patch(cmd.agent, { paused: false })
        this.emitAgentUpdated(cmd.agent)
        this.scheduler.kick()
        return
      case 'stop':
        this.scheduler.stopAgent(cmd.agent)
        return
      case 'assignBook':
        await this.assignBook(cmd.agent, cmd.book, cmd.exclusive)
        return
      case 'pauseAll':
        await this.setPaused(true)
        return
      case 'resumeAll':
        await this.setPaused(false)
        this.scheduler.kick()
        return
      case 'stopNow':
        // Pause first, so aborted jobs don't start again at once.
        await this.setPaused(true)
        this.scheduler.stopAll('stopNow')
        return
      case 'setModel': {
        if (cmd.model !== null && !this.registry.getModel(cmd.model)) {
          this.log(`setModel: unknown model ${cmd.model}`)
          return
        }
        if (cmd.agent) {
          await this.agents.patch(cmd.agent, { model: cmd.model })
          this.emitAgentUpdated(cmd.agent)
          // the job it works on now changes too: a request in flight on another model starts again on the new one
          const moved = this.scheduler.changeModel({ agent: cmd.agent })
          if (moved) this.log(`agent ${cmd.agent}: model changed in ${moved} running job(s)`)
        } else if (cmd.role && cmd.model !== null) {
          await this.setRoleModel(cmd.role, cmd.model)
          this.scheduler.changeModel({ role: cmd.role })
          this.emit(await this.snapshot()) // the new role default for the pickers
        }
        this.scheduler.kick()
        return
      }
      case 'rate': {
        const rating = Math.round(cmd.rating)
        if (!(rating >= 1 && rating <= 5) || !(await this.books.read(cmd.book))) {
          this.log(`rate: bad book "${cmd.book}" or rating ${cmd.rating}`)
          return
        }
        await this.books.update(cmd.book, () => ({ rating, rating_note: cmd.note?.trim() || null }))
        await this.emitBookUpdated(cmd.book)
        return
      }
      case 'readDraft':
        await this.emitDraft(cmd.book)
        return
      case 'addBookNote': {
        const text = cmd.text.trim()
        const book = await this.books.read(cmd.book)
        if (!text || !book) {
          this.log(`addBookNote: no book "${cmd.book}" or an empty note`)
          return
        }
        await this.books.addOwnerNote(cmd.book, text, cmd.chapter ?? null)
        if (cmd.rewrite && cmd.chapter) {
          const ch = (await this.books.chapters(cmd.book)).find((c) => c.n === cmd.chapter)
          if (ch) {
            const unit = `ch${String(ch.n).padStart(2, '0')}`
            // the round stays the chapter's own, so the pipeline's view of the book doesn't change
            await this.jobs.enqueue(
              { id: `${cmd.book}--rewrite--${unit}--note${Date.now()}`, task: 'rewrite_chapter', role: 'writer', book: cmd.book, unit, round: ch.round, agent_hint: book.data.writer_agent, requested_by: 'you' },
              text
            )
            this.log(`book ${cmd.book}: chapter ${ch.n} will be rewritten with your note`)
            this.scheduler.kick()
          }
        }
        await this.emitDraft(cmd.book)
        return
      }
      case 'pauseBook':
        if (!(await this.pipeline.setBookPaused(cmd.book, cmd.paused))) this.log(`pauseBook: no book "${cmd.book}"`)
        else {
          await this.emitBookUpdated(cmd.book)
          this.scheduler.kick()
        }
        return
      case 'retryBook':
        if (!(await this.pipeline.retryBook(cmd.book))) this.log(`retryBook: "${cmd.book}" is not a failed book`)
        else await this.emitBookUpdated(cmd.book)
        return
      case 'setBookModel':
        return this.setBookModel(cmd.book, cmd.role, cmd.model)
      case 'setBookLocalFallback':
        return this.setBookLocalFallback(cmd.book, cmd.noLocalFallback)
      case 'setBookByline':
        return this.setBookByline(cmd.book, cmd.byline)
      case 'reopenBook':
        await this.reopenBook(cmd.book, cmd.mode, cmd.chapters)
        return
      case 'regenerateCover':
        if (!(await this.pipeline.remakeCover(cmd.book))) this.log(`regenerateCover: "${cmd.book}" is not a published book`)
        else await this.emitBookUpdated(cmd.book)
        return
      case 'renameBook':
        if (!(await this.pipeline.renameBook(cmd.book, cmd.title))) this.log(`renameBook: "${cmd.book}" is not a published book, or the title "${cmd.title}" is empty or too long`)
        else await this.emitBookUpdated(cmd.book)
        return
      case 'setTopicActive':
        if (!(await this.topics.setActive(cmd.id, cmd.active))) this.log(`setTopicActive: unknown topic ${cmd.id}`)
        else this.pipeline.kick()
        return
      case 'addTopic': {
        const id = await this.topics.add({ name: cmd.name, kind: cmd.kind, target: cmd.target, active: cmd.active })
        if (!id) this.log(`addTopic: bad name "${cmd.name}" or kind "${cmd.kind}"`)
        else this.pipeline.kick()
        return
      }
      case 'addIdea': {
        const text = cmd.text.trim()
        if (!text) return
        const firstLine = text.split('\n')[0]!.trim()
        const title = firstLine.length > 70 ? firstLine.slice(0, 67).trimEnd() + '...' : firstLine
        await this.ideas.create({ title, pitch: text, topic: cmd.topic ?? null, source: 'user' })
        await this.emitIdeas()
        this.pipeline.kick()
        return
      }
      case 'addStory':
        try {
          await this.addStory(cmd.brief)
        } catch (err) {
          this.log(`addStory: ${(err as Error).message}`)
        }
        return
      case 'adaptBook':
        try {
          await this.adaptBook({ book: cmd.book, format: cmd.format, title: cmd.title, notes: cmd.notes })
        } catch (err) {
          this.warn(`adaptBook: ${(err as Error).message}`)
        }
        return
      case 'addSeries':
        try {
          await this.addSeries(cmd.brief)
        } catch (err) {
          this.log(`addSeries: ${(err as Error).message}`)
        }
        return
      case 'updateSeries':
        try {
          await this.updateSeries(cmd.series, cmd.brief)
        } catch (err) {
          this.log(`updateSeries: ${(err as Error).message}`)
        }
        return
      case 'updateStory':
        try {
          await this.updateStory(cmd.idea, cmd.brief)
        } catch (err) {
          this.log(`updateStory: ${(err as Error).message}`)
        }
        return
      case 'saveSettings': {
        const file = this.settingsFile()
        let doc
        try {
          doc = await readMd(file)
        } catch {
          doc = { data: { kind: 'settings' } as Record<string, unknown>, body: '' }
        }
        const port = Number.isFinite(cmd.smtpPort) && cmd.smtpPort > 0 ? Math.round(cmd.smtpPort) : 587
        const s = this.settings
        // the fallback list: trimmed, no duplicates, each a provider/model, at least one row (else the old list stays)
        const rows = cmd.fallbacks ? [...new Set(cmd.fallbacks.map((r) => r.trim()).filter((r) => r.includes('/')))] : []
        const fallbacks = rows.length > 0 ? rows : undefined
        // the keys of before SCP-19 are gone once the list is saved
        for (const old of ['default_paid_model', 'default_strata_model', 'default_lmstudio_model', 'model_order']) delete doc.data[old]
        await writeMd(
          file,
          {
            ...doc.data,
            kind: 'settings',
            kindle_address: cmd.kindleAddress.trim(),
            from_address: cmd.fromAddress.trim(),
            smtp_host: cmd.smtpHost.trim(),
            smtp_port: port,
            smtp_user: cmd.smtpUser.trim(),
            smtp_secure: !!cmd.smtpSecure,
            fallbacks: fallbacks ?? s.fallbacks,
            fallback_shared: cmd.fallbackShared ?? s.fallback_shared,
            lmstudio_parallel: Math.min(16, Math.max(1, Math.round(cmd.lmstudioParallel ?? s.lmstudio_parallel) || 1)),
            lmstudio_context: Math.max(2048, Math.round(cmd.lmstudioContext ?? s.lmstudio_context) || 32768),
            lmstudio_ttl_minutes: Math.max(1, Math.round(cmd.lmstudioTtlMinutes ?? s.lmstudio_ttl_minutes) || 60)
          },
          doc.body
        )
        if (cmd.maxBooksInProgress !== undefined) await this.setMaxBooksInProgress(cmd.maxBooksInProgress)
        await this.loadSettings()
        await this.registry.load()
        this.warnAliases()
        this.scheduler.changeModel() // running jobs follow a changed fallback list or its order
        this.scheduler.kick()
        this.emit(await this.snapshot()) // the role defaults shown in the pickers follow the new aliases
        return
      }
      case 'detectModels':
        await this.detectModels(cmd.provider)
        return
      case 'showModels':
        await this.showModels(cmd.refs, cmd.shown)
        return
      case 'addModel':
        await this.addModel(cmd)
        return
      case 'setProviderLimits':
        await this.setProviderLimits(cmd)
        return
      case 'saveCustomProvider':
        await this.saveCustomProvider(cmd)
        return
      case 'removeCustomProvider':
        await this.removeCustomProvider(cmd.id)
        return
      case 'testCustomProvider':
        await this.testCustomProvider(cmd)
        return
      case 'setSecret': {
        if (!this.allowedSecrets().includes(cmd.name)) {
          this.log(`setSecret: "${cmd.name}" is not a name the app may store`)
          return
        }
        if (!cmd.value) return
        try {
          setStoredKey(cmd.name, cmd.value)
          this.log(`stored secret ${cmd.name}`) // never the value
        } catch (err) {
          this.log(`could not store ${cmd.name}: ${(err as Error).message}`)
        }
        await this.registry.load() // a provider key may have appeared
        this.emit({ type: 'secrets.updated', secretsSet: this.secretsSet() })
        this.scheduler.kick()
        void this.discoverModels() // and with it the models that provider lists
        return
      }
      case 'sendToKindle':
        await this.sendToKindle(cmd.book, cmd.gamebook === true)
        break
      case 'buildGamebook':
        await this.buildGamebook(cmd)
        return
      case 'buildGamebookPdf':
        await this.buildGamebookPdf(cmd)
        return
      case 'askResearcher': {
        // from the "Ask researcher" box: tied to a book (its notes), an idea (shared notes) or general (shared notes)
        const book = cmd.book && (await this.books.read(cmd.book)) ? cmd.book : null
        if (cmd.book && !book) this.log(`askResearcher: no book "${cmd.book}", the answer goes to the shared notes`)
        const r = await this.research.ask({ question: cmd.question, book, idea: cmd.idea, askedBy: 'you', purpose: book ? `asked by you for the book ${book}` : cmd.idea ? `asked by you for the idea ${cmd.idea}` : 'asked by you, for the whole library' })
        if (r.status === 'limit') this.emit({ type: 'engine.warning', message: `the book ${book} reached its research limit, the question was not asked` })
        else if (r.status === 'empty') this.log('askResearcher: the question is empty')
        else this.log(`askResearcher: ${r.status} (${r.id ?? 'no job'})`)
        return
      }
      case 'coverRendered':
        await this.pipeline.coverRendered(cmd.book, cmd.ok, cmd.error)
        return
      default:
        this.log(`command "${(cmd as { type: string }).type}" is not implemented yet`)
    }
  }

  async snapshot(): Promise<SnapshotEvent> {
    const topics = await this.topics.read()
    const books: SnapshotEvent['books'] = []
    for (const slug of await this.books.slugs()) {
      const b = await bookSummary(this.books, slug, topics)
      if (b) books.push(b)
    }
    return {
      type: 'snapshot',
      dataDir: this.dataDir,
      uptimeMs: Date.now() - this.startedAt,
      paused: this.factory.paused,
      agents: this.agents.list().map((a) => agentSummary(a, this.scheduler, this.router)),
      books,
      topics: topics.map(topicSummary),
      ideas: await this.listIdeaSummaries(),
      series: await this.listSeriesSummaries(),
      formats: formatSummaries(this.formats),
      models: modelSummaries(this.registry),
      providers: providerSummaries(this.registry, this.router.limiter),
      roleDefaults: roleDefaults(this.registry),
      servers: serverStatuses(this.registry),
      limitedModels: this.router.limitedModels(),
      quotaWarnings: await this.quotaWarnings(),
      spend: this.budget.snapshot(),
      running: this.scheduler.runningJobs(),
      settings: this.settingsSummary(),
      secretsSet: this.secretsSet(),
      keyNames: this.keyNames(),
      mcp: this.mcpUrl ? { url: this.mcpUrl } : null,
      at: new Date().toISOString()
    }
  }
}
