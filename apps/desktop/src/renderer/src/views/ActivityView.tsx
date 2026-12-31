/** The activity log: what the app did, and what it had git do, as it happened. */
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { Eraser, FileCode2, Search } from 'lucide-react'
import type { ActivityEntry, ActivityScope } from '@shared/activity'
import { activityRepoOptions, activityText } from '@shared/activity'
import { toolTooltipPreview } from '@shared/agentChat'
import { BotAiExchangeInspectorModal } from '@renderer/components/BotAiExchangeInspector'
import { api } from '@renderer/api/client'
import { copyText } from '@renderer/state/actions/repository'
import {
  DEFAULT_ACTIVITY_SCROLL,
  activityLogKey,
  activityScrollKey,
  resolveActivityScope,
  useActivity,
} from '@renderer/state/activityStore'
import { useApp, type Tab } from '@renderer/state/appStore'
import { useBots } from '@renderer/state/botStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { EmptyState, SegmentedControl } from '@renderer/ui/Misc'
import { fullDateTime } from '@renderer/util/format'
import { cx } from '@renderer/util/cx'
import { samePath } from '@renderer/util/paths'
import '../styles/activity.css'

const NONE: ActivityEntry[] = []
const clock = (at: number): string => new Date(at).toLocaleTimeString('en-GB', { hour12: false })
const loadAiExchange = (exchangeId: string) => api.bots.getAiExchange(exchangeId)
const loadExchangeCacheDiagnosis = (exchangeId: string) => api.bots.getExchangeCacheDiagnosis(exchangeId)
const copyInspectorText = (text: string, label: string) => void copyText(text, label)

export function ActivityView() {
  const tabs = useApp((state) => state.tabs)
  const activityRepoPath = useApp((state) => state.activityRepoPath)
  const setActivityRepoPath = useApp((state) => state.setActivityRepoPath)
  const loggedRepoPaths = useActivity((state) => state.repoPaths)
  const reposLoaded = useActivity((state) => state.reposLoaded)
  const loadRepos = useActivity((state) => state.loadRepos)
  const setViewing = useActivity((state) => state.setViewing)

  const chosenScope = useActivity((state) => state.scope)
  const setScope = useActivity((state) => state.setScope)
  const filter = useActivity((state) => state.filter)
  const setFilter = useActivity((state) => state.setFilter)
  const errorsOnly = useActivity((state) => state.errorsOnly)
  const toggleErrorsOnly = useActivity((state) => state.toggleErrorsOnly)
  const expandedId = useActivity((state) => state.expandedId)
  const toggleExpandedId = useActivity((state) => state.toggleExpandedId)
  const selectedBotId = useActivity((state) => state.selectedBotId)
  const setSelectedBotId = useActivity((state) => state.setSelectedBotId)
  const inspector = useActivity((state) => state.inspector)
  const openInspector = useActivity((state) => state.openInspector)
  const updateInspectorUi = useActivity((state) => state.updateInspectorUi)
  const closeInspector = useActivity((state) => state.closeInspector)
  const setScrollState = useActivity((state) => state.setScrollState)

  const openRepoTabs = tabs.filter((tab): tab is Extract<Tab, { kind: 'repo' }> => tab.kind === 'repo')
  const repoOptions = activityRepoOptions(openRepoTabs, loggedRepoPaths)
  const selectedOption =
    (activityRepoPath ? repoOptions.find((option) => samePath(option.repoPath, activityRepoPath)) : undefined) ??
    (openRepoTabs.length > 0 ? repoOptions.find((option) => samePath(option.repoPath, openRepoTabs[openRepoTabs.length - 1].repoPath)) : undefined) ??
    repoOptions[0]
  const repoPath = selectedOption?.repoPath

  const scope: ActivityScope = resolveActivityScope(chosenScope, Boolean(repoPath))
  const logKey = activityLogKey(scope, repoPath)
  const scrollKey = activityScrollKey(scope, repoPath, selectedBotId)
  const isLogLoaded = useActivity((state) => Boolean(state.loadedLogs[logKey]))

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

  // Remember whether the currently open inspector was restored on mount (vs freshly clicked),
  // so a restored exchange that was deleted/cleared while away closes gracefully.
  const restoredInspectorIdRef = useRef<string | null>(inspector.exchangeId)

  const bots = useBots((state) => state.bots)
  const botsLoaded = useBots((state) => state.loaded)

  useEffect(() => {
    if (scope === 'bot' && !botsLoaded) {
      void useBots.getState().hydrate()
    }
  }, [scope, botsLoaded])

  const botOptions = useMemo(() => {
    if (scope !== 'bot') return []
    const botsById = new Map(bots.map((b) => [b.id, b]))
    const seen = new Map<string, string>()
    for (const entry of entries) {
      if (!entry.botId) continue
      if (!seen.has(entry.botId)) {
        const known = botsById.get(entry.botId)
        if (known) {
          const parent = known.parentBotId ? botsById.get(known.parentBotId) : null
          seen.set(
            entry.botId,
            known.parentBotId
              ? `${known.name} (sub-bot of ${parent?.name ?? known.parentBotId})`
              : known.name,
          )
        } else {
          const prefix = entry.detail.split(' · ')[0]?.trim()
          seen.set(entry.botId, prefix && entry.aiExchangeId ? prefix : entry.botId)
        }
      }
    }
    return [...seen.entries()].map(([id, label]) => ({ id, label }))
  }, [scope, entries, bots])

  useEffect(() => {
    if (scope !== 'bot' && inspector.exchangeId !== null) closeInspector()
  }, [scope, inspector.exchangeId, closeInspector])

  // Reconcile stale repository selection once logged repo paths have loaded.
  useEffect(() => {
    if (!reposLoaded || !activityRepoPath) return
    if (!repoOptions.some((option) => samePath(option.repoPath, activityRepoPath))) {
      setActivityRepoPath(selectedOption?.repoPath ?? null)
    }
  }, [reposLoaded, activityRepoPath, repoOptions, selectedOption, setActivityRepoPath])

  // Reconcile stale bot filter once bot entries have loaded.
  useEffect(() => {
    if (scope !== 'bot' || !selectedBotId) return
    if (!isLogLoaded && entries.length === 0) return
    if (!botOptions.some((b) => b.id === selectedBotId)) {
      setSelectedBotId('')
    }
  }, [scope, isLogLoaded, entries.length, botOptions, selectedBotId, setSelectedBotId])

  useEffect(() => {
    setViewing(true)
    void loadRepos()
    return () => setViewing(false)
  }, [loadRepos, setViewing])

  useEffect(() => {
    void load(scope, scope === 'repository' ? repoPath : undefined)
  }, [scope, repoPath, load])

  const words = filter.trim().toLowerCase()
  const scopedEntries =
    scope === 'bot' && selectedBotId ? entries.filter((entry) => entry.botId === selectedBotId) : entries
  const shown = scopedEntries.filter((entry) => {
    if (errorsOnly && entry.ok) return false
    if (!words) return true
    return `${entry.label} ${entry.detail} ${entry.error}`.toLowerCase().includes(words)
  })
  const failed = shown.filter((entry) => !entry.ok).length

  // Preserve scroll offset & live-follow anchor per scope/log across unmount/remount and switches.
  // Restore before paint once scoped entries have loaded/rendered; only auto-follow when atEnd is true.
  const list = useRef<HTMLDivElement | null>(null)
  const needsRestoreRef = useRef(true)
  const lastScrollKeyRef = useRef(scrollKey)
  const programmaticScrollTopRef = useRef<number | null>(null)

  if (lastScrollKeyRef.current !== scrollKey) {
    lastScrollKeyRef.current = scrollKey
    needsRestoreRef.current = true
    programmaticScrollTopRef.current = null
  }

  useLayoutEffect(() => {
    const element = list.current
    if (!element) return
    const saved = useActivity.getState().scrollByLog[scrollKey] ?? DEFAULT_ACTIVITY_SCROLL
    if (needsRestoreRef.current) {
      if (
        !isLogLoaded &&
        (shown.length === 0 || (!saved.atEnd && element.scrollHeight - element.clientHeight < saved.scrollTop))
      ) {
        return
      }
      element.scrollTop = saved.atEnd ? element.scrollHeight : saved.scrollTop
      programmaticScrollTopRef.current = element.scrollTop
      needsRestoreRef.current = false
      const frame = requestAnimationFrame(() => {
        programmaticScrollTopRef.current = null
      })
      return () => cancelAnimationFrame(frame)
    }
    if (saved.atEnd) {
      element.scrollTop = element.scrollHeight
      programmaticScrollTopRef.current = element.scrollTop
      const frame = requestAnimationFrame(() => {
        programmaticScrollTopRef.current = null
      })
      return () => cancelAnimationFrame(frame)
    }
    return undefined
  }, [scrollKey, isLogLoaded, entries, shown.length])

  const onScroll = () => {
    const element = list.current
    if (!element || needsRestoreRef.current) return
    if (
      programmaticScrollTopRef.current !== null &&
      Math.abs(element.scrollTop - programmaticScrollTopRef.current) <= 1
    ) {
      programmaticScrollTopRef.current = null
      return
    }
    programmaticScrollTopRef.current = null
    const maxScroll = Math.max(0, element.scrollHeight - element.clientHeight)
    const atEnd = maxScroll - element.scrollTop < 32
    setScrollState(scrollKey, { scrollTop: element.scrollTop, atEnd })
  }

  const inspectExchangeId = scope === 'bot' ? inspector.exchangeId : null

  return (
    <div className="og-activity" data-testid="activity-view">
      <div className="og-activity__bar">
        <SegmentedControl
          label="Activity log of"
          value={scope}
          onChange={setScope}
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
        {scope === 'bot' && botOptions.length > 0 && (
          <select
            className="og-select og-activity__repo"
            aria-label="Bot"
            data-testid="activity-bot-select"
            value={selectedBotId}
            onChange={(event) => setSelectedBotId(event.target.value)}
          >
            <option value="">All bots</option>
            {botOptions.map((option) => (
              <option key={option.id} value={option.id} title={option.id}>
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
          onClick={toggleErrorsOnly}
          data-testid="activity-errors-only"
        >
          Errors only
        </Button>
        <span className="og-faint og-truncate" data-testid="activity-summary">
          {words || errorsOnly || (scope === 'bot' && selectedBotId)
            ? `${shown.length} of ${entries.length} lines`
            : `${entries.length} lines`}
          {failed > 0 ? `, ${failed} failed` : ''}
        </span>
        <IconButton
          icon={Eraser}
          label="Clear the log"
          tip={scope === 'bot' && selectedBotId ? 'Clear this bot’s log' : 'Clear this log'}
          size="sm"
          onClick={() => {
            restoredInspectorIdRef.current = null
            const targetBotId = scope === 'bot' && selectedBotId ? selectedBotId : undefined
            closeInspector()
            void clear(
              scope,
              scope === 'repository' ? repoPath : targetBotId,
            ).then(() => {
              if (scope === 'bot' && targetBotId) void load('bot')
            })
          }}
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
          const isAiExchange = scope === 'bot' && Boolean(entry.aiExchangeId)
          const expandable = !isAiExchange && (entry.detail !== '' || entry.error !== '')
          const expanded = expandedId === entry.id && expandable
          return (
            <Fragment key={entry.id}>
              <div
                className={cx(
                  'og-activity__row',
                  !entry.ok && 'og-activity__row--failed',
                  (expandable || isAiExchange) && 'og-activity__row--expandable',
                  isAiExchange && 'og-activity__row--exchange',
                )}
                data-testid="activity-entry"
                data-entry-id={entry.id}
                data-ok={entry.ok ? 'true' : 'false'}
                data-ai-exchange-id={entry.aiExchangeId ?? undefined}
                data-tip={fullDateTime(entry.at)}
                onClick={() => {
                  if (isAiExchange && entry.aiExchangeId) {
                    restoredInspectorIdRef.current = null
                    openInspector(entry.aiExchangeId)
                  } else if (expandable) {
                    toggleExpandedId(entry.id)
                  }
                }}
              >
                <span className="og-activity__time mono">{clock(entry.at)}</span>
                <span className="og-activity__label">
                  {entry.label}
                  {isAiExchange && (
                    <span className="og-activity__inspect-badge" data-testid="activity-inspect-badge">
                      <FileCode2 size={11} aria-hidden /> Inspect
                    </span>
                  )}
                </span>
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
      {inspectExchangeId && (
        <BotAiExchangeInspectorModal
          exchangeId={inspectExchangeId}
          loadExchange={loadAiExchange}
          loadCacheDiagnosis={loadExchangeCacheDiagnosis}
          uiState={inspector}
          onUiStateChange={updateInspectorUi}
          onNavigateExchange={(targetExchangeId) => {
            restoredInspectorIdRef.current = null
            openInspector(targetExchangeId, { initialTab: 'cache', allowMetricsOnly: true })
          }}
          onMissing={restoredInspectorIdRef.current === inspectExchangeId ? closeInspector : undefined}
          onCopyText={copyInspectorText}
          onClose={() => {
            restoredInspectorIdRef.current = null
            closeInspector()
          }}
        />
      )}
    </div>
  )
}
