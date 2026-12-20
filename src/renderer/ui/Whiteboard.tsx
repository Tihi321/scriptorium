import { useMemo, useState } from 'react'
import { STAGE_COLUMNS, deviationTooltip, stageColumn, type BookView } from '../store/model'
import { useAgentList, useOffice } from '../store/hooks'
import { agentsPerBook, officeStore } from '../store/store'
import { typeBadge } from '../store/bookTypes'
import { sendCommand } from '../api'

const TERMINAL = new Set(['published', 'rejected', 'failed'])
const PUBLISHED_CAP = 6

export function Whiteboard() {
  const books = useOffice((s) => s.books)
  const highlight = useOffice((s) => s.highlightBook)
  const formats = useOffice((s) => s.formats)
  const [showAll, setShowAll] = useState(false)
  const agents = useAgentList()
  const perBook = useMemo(() => agentsPerBook(agents), [agents])
  const columns = useMemo(() => {
    const out: Record<string, BookView[]> = {}
    for (const b of Object.values(books)) (out[stageColumn(b.stage)] ??= []).push(b)
    // newest published first
    out.published?.sort((a, b) => (b.summary?.publishedAt ?? '').localeCompare(a.summary?.publishedAt ?? ''))
    return out
  }, [books])
  const names = [...STAGE_COLUMNS, ...(columns.other ? (['other'] as const) : [])]
  const visible = (col: string): BookView[] => {
    const list = columns[col] ?? []
    if (col !== 'published' || showAll || list.length <= PUBLISHED_CAP) return list
    const shown = list.slice(0, PUBLISHED_CAP)
    const pinned = highlight ? list.find((b) => b.slug === highlight) : undefined
    return pinned && !shown.includes(pinned) ? [...shown, pinned] : shown
  }
  const chipTitle = (b: BookView): string => {
    const s = b.summary
    const parts = [b.title]
    if (s) parts.push(formats.find((f) => f.id === s.format)?.name ?? s.format)
    if (s?.sourceBook) parts.push(`adapted from ${s.sourceBook.title}`)
    return `${parts.join(', ')} (${b.stage}). Click to highlight its agents.`
  }
  return (
    <div className="card whiteboard" data-testid="whiteboard">
      <h3>
        Whiteboard <span>{Object.keys(books).length} books</span>
      </h3>
      {names.map((col) => (
        <div className="board-col" key={col}>
          <div className="col-title">
            {col} ({columns[col]?.length ?? 0})
          </div>
          {visible(col).map((b) => {
            const badge = b.summary ? typeBadge(b.summary.format) : null
            return (
              <button
                key={b.slug}
                className={`book-chip${highlight === b.slug ? ' active' : ''}`}
                onClick={() => officeStore.getState().toggleHighlightBook(b.slug)}
                title={chipTitle(b)}
                data-testid={`book-${b.slug}`}
              >
                <span className="swatch" style={{ background: b.color }} />
                <span className="name">{b.title}</span>
                {badge && <span className={`wb-badge t-${badge.choices ? 'choices' : badge.group}`}>{badge.text}</span>}
                <span className="dim">{b.summary?.paused ? 'paused' : perBook[b.slug] ? `${perBook[b.slug]} on it` : ''}</span>
              </button>
            )
          })}
          {col === 'published' && (columns.published?.length ?? 0) > PUBLISHED_CAP && (
            <button className="wb-more" onClick={() => setShowAll((v) => !v)} data-testid="board-more-published">
              {showAll ? 'Show fewer' : `Show all ${columns.published!.length}`}
            </button>
          )}
        </div>
      ))}
      {highlight && books[highlight] && <BookInfo book={books[highlight]} onIt={perBook[highlight] ?? 0} />}
      {highlight && (
        <div className="row spread wrap">
          <button onClick={() => officeStore.getState().setTerminal(true, 'book')}>Book log</button>
          {books[highlight] && !['published', 'idea', 'new'].includes(books[highlight].stage) && (
            <button onClick={() => officeStore.getState().openDraft(highlight)} title="Read what is written so far, and leave notes for the writers" data-testid="read-draft">
              Read draft
            </button>
          )}
          {books[highlight] && !TERMINAL.has(books[highlight].stage) && (
            <button
              onClick={() => sendCommand({ type: 'pauseBook', book: highlight, paused: !books[highlight]!.summary?.paused })}
              title="Paused: this book's jobs wait and the agents work on the other books. Running jobs finish."
              data-testid="pause-book"
            >
              {books[highlight].summary?.paused ? 'Resume book' : 'Pause book'}
            </button>
          )}
          {books[highlight]?.stage === 'failed' && (
            <button
              onClick={() => sendCommand({ type: 'retryBook', book: highlight })}
              title="Put the failed jobs back in the queue and continue the book"
              data-testid="retry-book"
            >
              Retry
            </button>
          )}
          <button onClick={() => officeStore.getState().toggleHighlightBook(null)}>Clear highlight</button>
        </div>
      )}
    </div>
  )
}

/** Where a highlighted book stands: stage, chapters and words so far, and why it failed. */
function BookInfo({ book, onIt }: { book: BookView; onIt: number }) {
  const agents = useOffice((s) => s.agents)
  const nameOf = (id: string) => agents[id]?.name ?? id
  const quota = useOffice((s) => s.quotaWarnings)
  const b = book.summary
  if (!b) return <div className="dim book-info">{book.title}: {book.stage}</div>
  const pct = (n: number, of: number) => (of > 0 ? ` (${Math.round((n / of) * 100)}%)` : '')
  return (
    <div className="kv book-info" data-testid="book-info">
      <span>Stage</span>
      <span>
        {b.stage}
        {b.round ? `, review round ${b.round}` : ''}
        {b.paused ? ' (paused)' : ''}
      </span>
      <span>Chapters</span>
      <span>{b.chaptersPlanned !== null ? `${b.chaptersWritten} of ${b.chaptersPlanned} written${pct(b.chaptersWritten, b.chaptersPlanned)}` : `${b.chaptersWritten} written, no outline yet`}</span>
      <span>Words</span>
      <span>
        {b.words.toLocaleString('en-US')} of about {b.targetWords.toLocaleString('en-US')}
        {pct(b.words, b.targetWords)}
      </span>
      <span>Format</span>
      <span>{b.format}{b.topic ? `, ${b.topic.name}` : ''}</span>
      {b.sourceBook && (
        <>
          <span>Adapted from</span>
          <span data-testid="info-adapted-from">{b.sourceBook.title}</span>
        </>
      )}
      {b.author && (
        <>
          <span>Writer</span>
          <span>{b.author}</span>
        </>
      )}
      <span>Agents</span>
      <span>{onIt ? `${onIt} on it now` : 'none right now'}</span>
      <span>Cost</span>
      <span>{b.costUsd.toFixed(3)} USD</span>
      {b.reasons.length > 0 && (
        <>
          <span>{b.stage === 'failed' ? 'Failed' : 'Why'}</span>
          <span className={b.stage === 'failed' ? 'err' : ''}>{b.reasons.join('; ')}</span>
        </>
      )}
      {b.modelDeviations.length > 0 && (
        <>
          <span>Fallback</span>
          <span className="err" data-testid="book-deviation" title={deviationTooltip(b.modelDeviations)}>
            {(() => {
              const last = b.modelDeviations[b.modelDeviations.length - 1]!
              const n = b.modelDeviations.filter((d) => d.role === last.role && d.model === last.model).length
              return `${last.role.replace(/-/g, ' ')} ran on ${last.model} (${n} time${n === 1 ? '' : 's'})`
            })()}
          </span>
        </>
      )}
      {quota.some((w) => w.books.includes(b.slug)) && (
        <>
          <span>Quota</span>
          <span className="warn" data-testid="book-quota">
            {quota.filter((w) => w.books.includes(b.slug)).map((w) => (
              <div key={`${w.kind}-${w.ref}`}>{w.detail}</div>
            ))}
          </span>
        </>
      )}
      {b.noLocalFallback && (
        <>
          <span>Local fallback</span>
          <span data-testid="book-no-local">off: own models and cloud fallbacks only</span>
        </>
      )}
      {Object.keys(b.roleModels).length > 0 && (
        <>
          <span>Models</span>
          <span data-testid="book-models" title={Object.entries(b.roleModels).map(([role, m]) => `${role}: ${m.models.join(', ')}${m.source === 'format' ? ' (format)' : ''}`).join('\n')}>
            {Object.entries(b.roleModels).map(([role, m]) => (
              <div key={role}>
                {role.replace(/-/g, ' ')}: {m.models[0]!.split('/').pop()}
                {m.models.length > 1 ? ` +${m.models.length - 1}` : ''}
                {m.source === 'format' ? ' (format)' : ''}
              </div>
            ))}
          </span>
        </>
      )}
      {b.team.length > 0 && (
        <>
          <span>Team</span>
          <span data-testid="book-team">
            {b.team.map((t) => (
              <div key={t.agent} title={`${t.models.join(', ')}; ${t.costUsd.toFixed(3)} USD`}>
                {nameOf(t.agent)} <span className="dim">({t.role.replace(/-/g, ' ')}, {t.jobs} job{t.jobs === 1 ? '' : 's'})</span>
              </div>
            ))}
          </span>
        </>
      )}
      {b.steps.length > 0 && (
        <>
          <span>Last steps</span>
          <span>
            {b.steps.map((st, i) => (
              <div key={i} className="dim" title={st.model}>
                {st.task.replace(/_/g, ' ')}
                {st.unit && st.unit !== 'book' ? ` ${st.unit}` : ''} by {nameOf(st.agent)}
              </div>
            ))}
          </span>
        </>
      )}
    </div>
  )
}
