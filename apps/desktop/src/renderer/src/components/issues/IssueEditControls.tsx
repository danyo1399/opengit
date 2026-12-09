/**
 * Provider icons, avatars, and inline sidebar pickers used by `IssueView` for
 * inspecting and updating assignees and labels across issue providers.
 */
import { useEffect, useMemo, useState } from 'react'
import { Check, CircleDot, Plus } from 'lucide-react'
import type { IssueProviderKind } from '@shared/issueTriage'
import type { IssueAssigneeOption, IssueEditOptions, IssueLabelOption } from '@shared/types'
import { Button } from '@renderer/ui/Button'
import { Spinner } from '@renderer/ui/Misc'
import { cx } from '@renderer/util/cx'
import { hueFor, initials } from '@renderer/util/format'
import { sameStringSet } from '@renderer/util/issues'
import { sanitizedLabelColor } from '@renderer/util/launchpadPullRequests'

/** Crisp 16px provider mark shown in the `IssueView` header. */
export function ProviderIcon({ kind }: { kind?: IssueProviderKind }) {
  if (kind === 'github') {
    return (
      <svg className="og-issue__brand-icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
        <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
      </svg>
    )
  }
  if (kind === 'gitlab') {
    return (
      <svg className="og-issue__brand-icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
        <path d="m15.7 9.3-.9-2.8L13 1.1a.4.4 0 0 0-.8 0l-1.8 5.4H5.6L3.8 1.1a.4.4 0 0 0-.8 0L1.2 6.5.3 9.3a.8.8 0 0 0 .3.9L8 15.5l7.4-5.3a.8.8 0 0 0 .3-.9Z" />
      </svg>
    )
  }
  if (kind === 'jira') {
    return (
      <svg className="og-issue__brand-icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
        <path d="M14.9 7.6 8.4 1.1 8 .7 3.1 5.6 1 7.7a.5.5 0 0 0 0 .7l4.4 4.4L8 15.4l4.9-4.9.1-.1 1.9-1.9a.5.5 0 0 0 0-.9ZM8 9.9 6.1 8 8 6.1 9.9 8 8 9.9Z" />
      </svg>
    )
  }
  if (kind === 'azure') {
    return (
      <svg className="og-issue__brand-icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
        <path d="M15 3.6v8.8l-3.7 2.2-6-2.2V14l-3.8-4.5 9.8-1.4V3.4L6.7 5.2 2.9 7.6 1 6.7V4.3L5.6 1.5l5.7 2.1L15 3.6Z" />
      </svg>
    )
  }
  if (kind === 'trello') {
    return (
      <svg className="og-issue__brand-icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
        <path d="M2.5 1.5h11a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-11a1 1 0 0 1 1-1Zm1.7 2v7.3c0 .3.2.5.5.5h2.4c.3 0 .5-.2.5-.5V3.5c0-.3-.2-.5-.5-.5H4.7c-.3 0-.5.2-.5.5Zm5 0v4.3c0 .3.2.5.5.5h2.4c.3 0 .5-.2.5-.5V3.5c0-.3-.2-.5-.5-.5H9.7c-.3 0-.5.2-.5.5Z" />
      </svg>
    )
  }
  return <CircleDot className="og-issue__brand-icon" aria-hidden />
}

/** Small circular avatar for issue authors, commenters, and assignees. */
export function AssigneeAvatar({ name, avatarUrl }: { name: string; avatarUrl?: string }) {
  const [broken, setBroken] = useState(false)
  if (avatarUrl && !broken) {
    return <img className="og-issue__avatar" src={avatarUrl} alt="" width={18} height={18} onError={() => setBroken(true)} />
  }
  const hue = hueFor(name || '?')
  return (
    <span
      className="og-issue__avatar og-issue__avatar--initials"
      style={{ backgroundColor: `hsl(${hue} 48% 36%)` }}
      aria-hidden
    >
      {initials(name)}
    </span>
  )
}

function initialAssigneeSelection(current: readonly string[], options: readonly IssueAssigneeOption[]): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  for (const name of current) {
    const trimmed = name.trim()
    if (!trimmed) continue
    const lower = trimmed.toLowerCase()
    const match = options.find((opt) => opt.id.toLowerCase() === lower || opt.label.toLowerCase() === lower)
    const id = match ? match.id : trimmed
    if (!seen.has(id.toLowerCase())) {
      seen.add(id.toLowerCase())
      result.push(id)
    }
  }
  return result
}

export function AssigneePicker({
  current,
  assigneeAvatars,
  options,
  loading,
  busy,
  onSave,
  onCancel,
}: {
  current: readonly string[]
  assigneeAvatars?: Record<string, string>
  options: IssueEditOptions | null
  loading: boolean
  busy: boolean
  onSave: (assignees: string[]) => void | Promise<void>
  onCancel: () => void
}) {
  const singleAssignee = options?.singleAssignee ?? false
  const allowCustom = options?.allowCustomAssignees ?? false

  const baseOptions = useMemo<IssueAssigneeOption[]>(() => {
    const list = [...(options?.assignees ?? [])]
    const seen = new Set<string>()
    for (const opt of list) {
      seen.add(opt.id.toLowerCase())
      seen.add(opt.label.toLowerCase())
    }
    for (const name of current) {
      const trimmed = name.trim()
      if (!trimmed || seen.has(trimmed.toLowerCase())) continue
      seen.add(trimmed.toLowerCase())
      list.unshift({
        id: trimmed,
        label: trimmed,
        ...(assigneeAvatars?.[trimmed] ? { avatarUrl: assigneeAvatars[trimmed] } : {}),
      })
    }
    return list
  }, [options?.assignees, current, assigneeAvatars])

  const [selected, setSelected] = useState<string[]>(() => initialAssigneeSelection(current, options?.assignees ?? []))
  const [userEdited, setUserEdited] = useState(false)
  const [customEntries, setCustomEntries] = useState<IssueAssigneeOption[]>([])
  const [query, setQuery] = useState('')
  const [customInput, setCustomInput] = useState('')

  useEffect(() => {
    if (!userEdited && options?.assignees) {
      setSelected(initialAssigneeSelection(current, options.assignees))
    }
  }, [userEdited, options?.assignees, current])

  const allOptions = useMemo(() => [...customEntries, ...baseOptions], [customEntries, baseOptions])
  const initialIds = useMemo(() => initialAssigneeSelection(current, allOptions), [current, allOptions])
  const dirty = !sameStringSet(selected, initialIds)

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (!needle) return allOptions
    return allOptions.filter(
      (opt) =>
        opt.label.toLowerCase().includes(needle) ||
        opt.id.toLowerCase().includes(needle) ||
        (opt.secondary?.toLowerCase().includes(needle) ?? false),
    )
  }, [allOptions, query])

  const toggle = (id: string) => {
    setUserEdited(true)
    const lower = id.toLowerCase()
    setSelected((prev) => {
      const exists = prev.some((item) => item.toLowerCase() === lower)
      if (singleAssignee) return exists ? [] : [id]
      return exists ? prev.filter((item) => item.toLowerCase() !== lower) : [...prev, id]
    })
  }

  const addCustom = () => {
    const trimmed = customInput.trim()
    if (!trimmed) return
    setUserEdited(true)
    const lower = trimmed.toLowerCase()
    if (!allOptions.some((opt) => opt.id.toLowerCase() === lower || opt.label.toLowerCase() === lower)) {
      setCustomEntries((prev) => [{ id: trimmed, label: trimmed }, ...prev])
    }
    setSelected((prev) => {
      if (singleAssignee) return [trimmed]
      return prev.some((item) => item.toLowerCase() === lower) ? prev : [...prev, trimmed]
    })
    setCustomInput('')
  }

  return (
    <div className="og-issue__picker" data-escape-layer data-testid="issue-assignees-picker">
      <input
        className="og-input og-issue__picker-search"
        type="text"
        aria-label="Filter assignees"
        placeholder="Filter assignees…"
        value={query}
        disabled={busy}
        onChange={(event) => setQuery(event.target.value)}
        autoFocus
      />

      {loading ? (
        <div className="og-issue__picker-empty">
          <Spinner /> Loading assignees…
        </div>
      ) : filtered.length === 0 ? (
        <div className="og-issue__picker-empty">{allOptions.length === 0 ? 'No assignees listed.' : 'No matching assignees.'}</div>
      ) : (
        <div className="og-issue__picker-list" role="listbox" aria-label="Assignees">
          {filtered.map((opt) => {
            const checked = selected.some((item) => item.toLowerCase() === opt.id.toLowerCase())
            return (
              <button
                key={opt.id}
                type="button"
                role="option"
                aria-selected={checked}
                className={cx('og-issue__picker-item', checked && 'og-issue__picker-item--checked')}
                disabled={busy}
                onClick={() => toggle(opt.id)}
              >
                <span className={cx('og-issue__picker-check', checked && 'og-issue__picker-check--on')} aria-hidden>
                  {checked && <Check className="og-issue__picker-check-icon" />}
                </span>
                <AssigneeAvatar name={opt.label} avatarUrl={opt.avatarUrl} />
                <span className="og-issue__picker-label og-truncate">
                  {opt.label}
                  {opt.secondary && <span className="og-faint"> · {opt.secondary}</span>}
                </span>
              </button>
            )
          })}
        </div>
      )}

      {allowCustom && (
        <div className="og-issue__picker-custom">
          <input
            className="og-input"
            type="text"
            aria-label="Add assignee"
            placeholder={singleAssignee ? 'Username or display name…' : 'Add username…'}
            value={customInput}
            disabled={busy}
            onChange={(event) => setCustomInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                addCustom()
              }
            }}
          />
          <Button size="sm" icon={Plus} disabled={busy || !customInput.trim()} onClick={addCustom}>
            Add
          </Button>
        </div>
      )}

      <div className="og-issue__picker-actions">
        <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel} data-testid="issue-assignees-cancel">
          Cancel
        </Button>
        <Button
          size="sm"
          variant="primary"
          disabled={busy || !dirty}
          onClick={() => void onSave(selected)}
          data-testid="issue-assignees-save"
        >
          Save
        </Button>
      </div>
    </div>
  )
}

export function LabelPicker({
  current,
  labelColors,
  options,
  loading,
  busy,
  onSave,
  onCancel,
}: {
  current: readonly string[]
  labelColors?: Record<string, string>
  options: IssueEditOptions | null
  loading: boolean
  busy: boolean
  onSave: (labels: string[]) => void | Promise<void>
  onCancel: () => void
}) {
  const allowCustom = options?.allowCustomLabels ?? false

  const baseOptions = useMemo<IssueLabelOption[]>(() => {
    const list = [...(options?.labels ?? [])]
    const seen = new Set(list.map((opt) => opt.name.toLowerCase()))
    for (const name of current) {
      const trimmed = name.trim()
      if (!trimmed || seen.has(trimmed.toLowerCase())) continue
      seen.add(trimmed.toLowerCase())
      list.unshift({
        name: trimmed,
        ...(labelColors?.[trimmed] ? { color: labelColors[trimmed] } : {}),
      })
    }
    return list
  }, [options?.labels, current, labelColors])

  const [selected, setSelected] = useState<string[]>(() => [...current])
  const [customEntries, setCustomEntries] = useState<IssueLabelOption[]>([])
  const [query, setQuery] = useState('')
  const [customInput, setCustomInput] = useState('')

  const allOptions = useMemo(() => [...customEntries, ...baseOptions], [customEntries, baseOptions])
  const dirty = !sameStringSet(selected, current)

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (!needle) return allOptions
    return allOptions.filter(
      (opt) => opt.name.toLowerCase().includes(needle) || (opt.description?.toLowerCase().includes(needle) ?? false),
    )
  }, [allOptions, query])

  const toggle = (name: string) => {
    const lower = name.toLowerCase()
    setSelected((prev) =>
      prev.some((item) => item.toLowerCase() === lower)
        ? prev.filter((item) => item.toLowerCase() !== lower)
        : [...prev, name],
    )
  }

  const addCustom = () => {
    const trimmed = customInput.trim()
    if (!trimmed) return
    const lower = trimmed.toLowerCase()
    if (!allOptions.some((opt) => opt.name.toLowerCase() === lower)) {
      setCustomEntries((prev) => [{ name: trimmed }, ...prev])
    }
    setSelected((prev) => (prev.some((item) => item.toLowerCase() === lower) ? prev : [...prev, trimmed]))
    setCustomInput('')
  }

  return (
    <div className="og-issue__picker" data-escape-layer data-testid="issue-labels-picker">
      <input
        className="og-input og-issue__picker-search"
        type="text"
        aria-label="Filter labels"
        placeholder="Filter labels…"
        value={query}
        disabled={busy}
        onChange={(event) => setQuery(event.target.value)}
        autoFocus
      />

      {loading ? (
        <div className="og-issue__picker-empty">
          <Spinner /> Loading labels…
        </div>
      ) : filtered.length === 0 ? (
        <div className="og-issue__picker-empty">{allOptions.length === 0 ? 'No labels available.' : 'No matching labels.'}</div>
      ) : (
        <div className="og-issue__picker-list" role="listbox" aria-label="Labels">
          {filtered.map((opt) => {
            const checked = selected.some((item) => item.toLowerCase() === opt.name.toLowerCase())
            const swatch = sanitizedLabelColor(opt.color)
            return (
              <button
                key={opt.name}
                type="button"
                role="option"
                aria-selected={checked}
                data-tip={opt.description}
                className={cx('og-issue__picker-item', checked && 'og-issue__picker-item--checked')}
                disabled={busy}
                onClick={() => toggle(opt.name)}
              >
                <span className={cx('og-issue__picker-check', checked && 'og-issue__picker-check--on')} aria-hidden>
                  {checked && <Check className="og-issue__picker-check-icon" />}
                </span>
                <span
                  className="og-issue__picker-swatch"
                  style={swatch ? { backgroundColor: `#${swatch}` } : undefined}
                  aria-hidden
                />
                <span className="og-issue__picker-label og-truncate">{opt.name}</span>
              </button>
            )
          })}
        </div>
      )}

      {allowCustom && (
        <div className="og-issue__picker-custom">
          <input
            className="og-input"
            type="text"
            aria-label="Add label"
            placeholder="New label…"
            value={customInput}
            disabled={busy}
            onChange={(event) => setCustomInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                addCustom()
              }
            }}
          />
          <Button size="sm" icon={Plus} disabled={busy || !customInput.trim()} onClick={addCustom}>
            Add
          </Button>
        </div>
      )}

      <div className="og-issue__picker-actions">
        <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel} data-testid="issue-labels-cancel">
          Cancel
        </Button>
        <Button
          size="sm"
          variant="primary"
          disabled={busy || !dirty}
          onClick={() => void onSave(selected)}
          data-testid="issue-labels-save"
        >
          Save
        </Button>
      </div>
    </div>
  )
}
