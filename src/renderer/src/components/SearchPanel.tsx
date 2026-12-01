import { useEffect, useMemo, useRef, useState } from 'react'
import { SEARCH_PAGE_SIZE, applyMatchCase, type FileSearchResult, type SearchFileOptions, type SearchFlags, type SearchMatch, type SearchReplacement } from '../../../shared/ipc'
import { useI18n } from '../lib/i18n'
import { SearchFlagsToggle } from './SearchFlagsToggle'

interface SearchPanelProps {
  active: boolean
  searchPaths: string[]
  draft: SearchFileOptions['draft']
  readOnly: boolean
  onOpenResult: (path: string, matchIndex: number, query: string, flags: SearchFlags) => void
  onReplaceResult: (request: SearchReplacement) => Promise<number>
  onError: (error: unknown) => void
}

function ReplaceIcon(): React.JSX.Element {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M12.5 1v5.5M10 3H8a2 2 0 0 0-2 2v2m-2-2 2 2 2-2"
        stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="13.9" cy="4.8" r="1.4" stroke="currentColor" strokeWidth="1.2" />
      <path fill="currentColor" fillRule="evenodd"
        d="M3.5 8.5h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1Zm4.2 2a2.2 2.2 0 1 0 0 3l-.7-.7a1.2 1.2 0 1 1 0-1.6l.7-.7Z" />
    </svg>
  )
}

function SearchExcerpt({ match, replacement, preserveCase }: {
  match: SearchMatch
  replacement: string
  preserveCase: boolean
}): React.JSX.Element {
  const { text, highlightStart, highlightEnd } = match
  const matched = text.slice(highlightStart, highlightEnd)
  return (
    <span className="search-text">
      {text.slice(0, highlightStart)}
      {replacement ? (
        <><del>{matched}</del><ins>{preserveCase ? applyMatchCase(replacement, match.matchCase) : replacement}</ins></>
      ) : <mark>{matched}</mark>}
      {text.slice(highlightEnd)}
    </span>
  )
}

export function SearchPanel({ active, searchPaths, draft, readOnly, onOpenResult, onReplaceResult, onError }: SearchPanelProps): React.JSX.Element {
  const { t } = useI18n()
  const searchInputRef = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const [revision, setRevision] = useState(0)
  const [flags, setFlags] = useState<SearchFlags>({})
  const [offsets, setOffsets] = useState<Record<string, number>>({})
  const [replaceOpen, setReplaceOpen] = useState(true)
  const [replacement, setReplacement] = useState('')
  const [preserveCase, setPreserveCase] = useState(false)
  const [replacing, setReplacing] = useState(false)
  const replacingRef = useRef(false)
  const [report, setReport] = useState<{ count: number; files: number; errors: string[] } | null>(null)
  const trimmed = query.trim()
  const search = useMemo(() => ({ trimmed, flags, searchPaths, draft, offsets, revision }),
    [trimmed, flags, searchPaths, draft, offsets, revision])
  const [response, setResponse] = useState<{ search: typeof search; files: FileSearchResult[] } | null>(null)
  const results = response?.search === search ? response.files : []
  const showReplace = replaceOpen && !readOnly

  useEffect(() => {
    if (active) searchInputRef.current?.focus()
  }, [active])

  useEffect(() => {
    if (!active || !search.trimmed || !search.searchPaths.length) return
    let current = true
    const timer = window.setTimeout(async () => {
      try {
        const perPath = await Promise.all(search.searchPaths.map(path =>
          window.api.searchFiles(path, search.trimmed, search.flags, { draft: search.draft, offsets: search.offsets })
        ))
        if (!current) return
        // Overlapping search paths can return the same file.
        const unique = new Map(perPath.flat().map(file => [file.path, file]))
        const files = [...unique.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
        const emptyPages = files.filter(file => file.totalMatches > 0 && !file.matches.length)
        if (emptyPages.length) {
          setOffsets(previous => ({
            ...previous,
            ...Object.fromEntries(emptyPages.map(file => [
              file.path, Math.floor((file.totalMatches - 1) / SEARCH_PAGE_SIZE) * SEARCH_PAGE_SIZE
            ]))
          }))
          return
        }
        setResponse({ search, files })
      } catch (error) {
        if (!current) return
        setResponse({ search, files: [] })
        onError(error)
      }
    }, 300)
    return () => {
      current = false
      window.clearTimeout(timer)
    }
  }, [active, search, onError])

  async function replace(files: FileSearchResult[], matchIndex?: number): Promise<void> {
    if (readOnly || replacingRef.current || response?.search !== search) return
    replacingRef.current = true
    setReplacing(true)
    setReport(null)
    const summary = { count: 0, files: 0, errors: [] as string[] }
    try {
      for (const file of files) {
        if (!file.totalMatches) continue
        try {
          const count = await onReplaceResult({
            path: file.path, contentHash: file.contentHash, query: trimmed, flags, replacement, preserveCase, matchIndex
          })
          summary.count += count
          if (count) summary.files += 1
        } catch (error) {
          summary.errors.push(file.path + ' — ' + (error instanceof Error ? error.message : String(error)))
        }
      }
    } finally {
      setReport(summary)
      setOffsets(previous => ({ ...previous })) // Refresh snapshots and keep the current result page.
      replacingRef.current = false
      setReplacing(false)
    }
  }

  return (
    <div className="search-panel" hidden={!active}>
      <fieldset className="search-bar" disabled={replacing}>
        {!readOnly && (
          <button className="search-disclosure" aria-expanded={showReplace}
            aria-controls={showReplace ? 'sidebar-replacement' : undefined}
            aria-label={t('search.toggleReplace')} title={t('search.toggleReplace')}
            onClick={() => setReplaceOpen(!showReplace)} />
        )}
        <div className="search-fields">
          <div className="search-field-row">
            <div className="search-field search-options">
              <input ref={searchInputRef} className="search-input" aria-label={t('search.placeholder')}
                placeholder={t('tabs.search')} value={query} spellCheck={false}
                onChange={event => {
                  setQuery(event.target.value)
                  setOffsets({})
                  setReport(null)
                }} />
              <SearchFlagsToggle flags={flags} onToggle={key => {
                setFlags(prev => ({ ...prev, [key]: !prev[key] }))
                setOffsets({})
                setReport(null)
              }} />
            </div>
            <button className="search-field-action refresh-search" aria-label={t('search.refresh')}
              title={t('search.refresh')} onClick={() => setRevision(previous => previous + 1)}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M20 3v5h-5M20 8A8 8 0 1 0 20 16" />
              </svg>
            </button>
          </div>
          {showReplace && (
            <div className="search-field-row search-replacement" id="sidebar-replacement">
              <div className="search-field">
                <input className="search-input" value={replacement} aria-label={t('search.replaceWith')}
                  placeholder={t('find.replace')} onChange={event => setReplacement(event.target.value)} spellCheck={false} />
                <button className="preserve-case" aria-pressed={preserveCase}
                  aria-label={t('search.preserveCase')} title={t('search.preserveCase')}
                  onClick={() => setPreserveCase(value => !value)}>AB</button>
              </div>
              <button className="search-field-action replace-all" aria-label={t('find.replaceAll')} title={t('find.replaceAll')}
                disabled={!results.some(file => file.totalMatches > 0)} onClick={() => void replace(results)}>
                <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                  <path d="M2 2v5h4M2 7l4-4M4 18h11v-7H4zM7 9h10v6" stroke="currentColor"
                    strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
                  <g fill="currentColor" fontFamily="sans-serif" fontWeight="600">
                    <text x="8" y="7" fontSize="9">ab</text>
                    <text x="5" y="16.5" fontSize="7">ac</text>
                  </g>
                </svg>
              </button>
            </div>
          )}
        </div>
      </fieldset>
      <div className="sidebar-scroll">
        {replacing && <div className="search-report" role="status">{t('search.replacing')}</div>}
        {report && (
          <div className="search-report" role="status">
            {t('search.replaced', { count: report.count, files: report.files })}
            {report.errors.map(error => <div key={error}>{error}</div>)}
          </div>
        )}
        {searchPaths.length === 0 ? (
          <div className="tree-empty">{t('search.noScope')}</div>
        ) : !trimmed ? (
          <div className="tree-empty">{t('search.noQuery')}</div>
        ) : response?.search !== search ? (
          <div className="tree-empty">…</div>
        ) : results.length === 0 ? (
          <div className="tree-empty">{t('search.noResults')}</div>
        ) : (
          <div className="search-results">
            {results.map(result => {
              const start = offsets[result.path] ?? 0
              return (
                <div key={result.path} className="search-file">
                  <div className="search-result-row">
                    <button className="search-file-header" title={result.path}
                      onClick={() => onOpenResult(result.path, result.matches[0]?.globalIndex ?? -1, trimmed, flags)}>
                      <span className="tree-icon">📄</span>
                      <span className="search-file-name">{result.name}</span>
                      {result.nameMatch && <span className="search-badge">{t('search.nameBadge')}</span>}
                      <span className="search-count" title={t('search.matches', { n: result.totalMatches })}>
                        {showReplace ? result.totalMatches : t('search.matches', { n: result.totalMatches })}
                      </span>
                    </button>
                    {showReplace && result.totalMatches > 0 && (
                      <button className="search-action replace-file" disabled={replacing}
                        aria-label={t('search.replaceFile')} title={t('search.replaceFile')}
                        onClick={() => void replace([result])}>
                        <ReplaceIcon />
                      </button>
                    )}
                  </div>
                  {result.matches.map(match => (
                    <div className="search-result-row" key={match.globalIndex}>
                      <button className="search-hit" title={match.text}
                        onClick={() => onOpenResult(result.path, match.globalIndex, trimmed, flags)}>
                        <span className="search-line">{match.line}</span>
                        <SearchExcerpt match={match} replacement={showReplace ? replacement : ''} preserveCase={preserveCase} />
                      </button>
                      {showReplace && (
                        <button className="search-action replace-hit" disabled={replacing}
                          aria-label={t('find.replace')} title={t('find.replace')}
                          onClick={() => void replace([result], match.globalIndex)}>
                          <ReplaceIcon />
                        </button>
                      )}
                    </div>
                  ))}
                  {result.totalMatches > SEARCH_PAGE_SIZE && (
                    <div className="search-pagination">
                      <button aria-label={t('search.previousPage')} disabled={replacing || start === 0}
                        onClick={() => setOffsets({ ...offsets, [result.path]: start - SEARCH_PAGE_SIZE })}>‹</button>
                      <span>{start + 1}–{start + result.matches.length} / {result.totalMatches}</span>
                      <button aria-label={t('search.nextPage')} disabled={replacing || start + SEARCH_PAGE_SIZE >= result.totalMatches}
                        onClick={() => setOffsets({ ...offsets, [result.path]: start + SEARCH_PAGE_SIZE })}>›</button>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
