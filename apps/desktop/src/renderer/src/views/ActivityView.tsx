/** The activity log: what the app did, and what it had git do, as it happened. */
import { Fragment, useEffect, useRef, useState } from 'react'
import { Eraser, Search } from 'lucide-react'
import type { ActivityEntry, ActivityScope } from '@shared/activity'
import { activityRepoOptions, activityText } from '@shared/activity'
import { toolTooltipPreview } from '@shared/agentChat'
import { copyText } from '@renderer/state/actions/repository'
import { useActivity } from '@renderer/state/activityStore'
import { useApp, type Tab } from '@renderer/state/appStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { EmptyState, SegmentedControl } from '@renderer/ui/Misc'
import { fullDateTime } from '@renderer/util/format'
import { cx } from '@renderer/util/cx'
import { samePath } from '@renderer/util/paths'
import '../styles/activity.css'

const NONE: ActivityEntry[] = []
const clock = (at: number): string => new Date(at).toLocaleTimeString('en-GB', { hour12: false })

export function ActivityView() {
  const tabs = useApp((state) => state.tabs)
  const activityRepoPath = useApp((state) => state.activityRepoPath)
  const setActivityRepoPath = useApp((state) => state.setActivityRepoPath)
  const loggedRepoPaths = useActivity((state) => state.repoPaths)
  const loadRepos = useActivity((state) => state.loadRepos)
  const setViewing = useActivity((state) => state.setViewing)

  const openRepoTabs = tabs.filter((tab): tab is Extract<Tab, { kind: 'repo' }> => tab.kind === 'repo')
  const repoOptions = activityRepoOptions(openRepoTabs, loggedRepoPaths)
  const selectedOption =
    (activityRepoPath ? repoOptions.find((option) => samePath(option.repoPath, activityRepoPath)) : undefined) ??
    (openRepoTabs.length > 0 ? repoOptions.find((option) => samePath(option.repoPath, openRepoTabs[openRepoTabs.length - 1].repoPath)) : undefined) ??
    repoOptions[0]
  const repoPath = selectedOption?.repoPath

  const [chosen, setChosen] = useState<ActivityScope>(repoPath ? 'repository' : 'application')
  const scope: ActivityScope = chosen === 'bot' ? 'bot' : chosen === 'repository' && repoPath ? 'repository' : 'application'
  const entries = useActivity((state) => {
    if (scope === 'application') return state.application
    if (scope === 'bot') return state.bot
    if (!repoPath) return NONE
    if (state.repositories[repoPath]) return state.repositories[repoPath]!
    const matched = Object.entries(state.repositories).find(([key]) => samePath(key, repoPath))
    return matched?.[1] ?? NONE
  })
  const load = useActivity((state) => state.load)
  const clear = useActivity((state) => state.clear)
  const [filter, setFilter] = useState('')
  const [errorsOnly, setErrorsOnly] = useState(false)
  const [expandedId, setExpandedId] = useState<number | null>(null)

  useEffect(() => {
    setViewing(true)
    void loadRepos()
    return () => setViewing(false)
  }, [loadRepos, setViewing])

  useEffect(() => {
    void load(scope, scope === 'repository' ? repoPath : undefined)
  }, [scope, repoPath, load])

  // The newest is last: the list stays at its end as lines come in, unless the reader has scrolled up.
  const list = useRef<HTMLDivElement | null>(null)
  const atEnd = useRef(true)
  useEffect(() => {
    if (atEnd.current && list.current) list.current.scrollTop = list.current.scrollHeight
  }, [entries])
  const onScroll = () => {
    const element = list.current
    if (element) atEnd.current = element.scrollHeight - element.scrollTop - element.clientHeight < 32
  }

  const words = filter.trim().toLowerCase()
  const shown = entries.filter((entry) => {
    if (errorsOnly && entry.ok) return false
    if (!words) return true
    return `${entry.label} ${entry.detail} ${entry.error}`.toLowerCase().includes(words)
  })
  const failed = shown.filter((entry) => !entry.ok).length

  return (
    <div className="og-activity" data-testid="activity-view">
      <div className="og-activity__bar">
        <SegmentedControl
          label="Activity log of"
          value={scope}
          onChange={setChosen}
          options={[
            { value: 'application', label: 'Application' },
            { value: 'repository', label: 'Repository' },
            { value: 'bot', label: 'Bots' },
          ]}
        />
        {scope === 'repository' && repoOptions.length > 0 && (
          <select
            className="og-select og-activity__repo"
            aria-label="Repository"
            data-testid="activity-repo-select"
            value={repoPath ?? ''}
            onChange={(event) => setActivityRepoPath(event.target.value)}
          >
            {repoOptions.map((option) => (
              <option key={option.repoPath} value={option.repoPath} title={option.repoPath}>
                {option.label}
              </option>
            ))}
          </select>
        )}
        <div className="og-activity__search-wrap">
          <Search className="og-activity__search-icon" aria-hidden />
          <input
            className="og-input og-activity__search"
            placeholder="Filter the log…"
            aria-label="Filter the activity log"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          />
        </div>
        <Button
          size="sm"
          variant={errorsOnly ? 'primary' : 'default'}
          aria-pressed={errorsOnly}
          onClick={() => setErrorsOnly((value) => !value)}
          data-testid="activity-errors-only"
        >
          Errors only
        </Button>
        <span className="og-faint og-truncate" data-testid="activity-summary">
          {words || errorsOnly ? `${shown.length} of ${entries.length} lines` : `${entries.length} lines`}
          {failed > 0 ? `, ${failed} failed` : ''}
        </span>
        <IconButton
          icon={Eraser}
          label="Clear the log"
          tip="Clear this log"
          size="sm"
          onClick={() => void clear(scope, scope === 'repository' ? repoPath : undefined)}
          data-testid="activity-clear"
        />
        <Button size="sm" onClick={() => void copyText(activityText(shown), 'Log')} data-testid="activity-copy">
          Copy
        </Button>
      </div>
      <div className="og-activity__list" ref={list} onScroll={onScroll} data-testid="activity-list">
        {entries.length === 0 && <EmptyState title="Nothing in the log yet">What the app does from now on is listed here as it happens.</EmptyState>}
        {entries.length > 0 && shown.length === 0 && <EmptyState title={errorsOnly && !words ? 'No errors in this log' : 'Nothing matches the filter'} />}
        {shown.map((entry) => {
          const expandable = entry.detail !== '' || entry.error !== ''
          const expanded = expandedId === entry.id && expandable
          return (
            <Fragment key={entry.id}>
              <div
                className={cx('og-activity__row', !entry.ok && 'og-activity__row--failed', expandable && 'og-activity__row--expandable')}
                data-testid="activity-entry"
                data-ok={entry.ok ? 'true' : 'false'}
                data-tip={fullDateTime(entry.at)}
                onClick={() => {
                  if (expandable) setExpandedId((current) => (current === entry.id ? null : entry.id))
                }}
              >
                <span className="og-activity__time mono">{clock(entry.at)}</span>
                <span className="og-activity__label">{entry.label}</span>
                <span className="og-activity__detail og-truncate" data-tip={entry.detail ? toolTooltipPreview(entry.detail) : undefined}>
                  {entry.detail}
                </span>
                <span className="og-activity__error og-truncate" data-tip={entry.error || undefined}>
                  {entry.error}
                </span>
                <span className="og-activity__ms">{Math.max(1, Math.round(entry.durationMs))} ms</span>
              </div>
              {expanded && (
                <>
                  {entry.detail !== '' && (
                    <pre className="og-activity__detail-full selectable" data-testid="activity-detail-full">
                      {entry.detail}
                    </pre>
                  )}
                  {entry.error !== '' && (
                    <pre className="og-activity__error-full selectable" data-testid="activity-error-detail">
                      {entry.error}
                    </pre>
                  )}
                </>
              )}
            </Fragment>
          )
        })}
      </div>
    </div>
  )
}
