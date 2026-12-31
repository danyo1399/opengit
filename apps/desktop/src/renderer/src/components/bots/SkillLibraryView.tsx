/**
 * Profile-level Skill Library panel inside the Desktop Bots pane
 * (FR-1..FR-3, FR-5, FR-13..FR-19, FR-22..FR-24, TR-13).
 *
 * Manages:
 * - Profile-scoped managed skills (CRUD, debounced FTS search, GFM detail view,
 *   full-height editor with 1,000-char description counter, attachments/script badges,
 *   Include in all bots toggle, collision feedback, and delete impact confirmation)
 * - Read-only external user-level skill sources (default ~/.agents/skills, custom
 *   folders, enable/disable/remove, manual rescan, Reveal folder, trust warnings,
 *   recursive file/script/executable manifest, validation/conflict/missing states)
 * - Degraded-DB read-only viewing of external skills while blocking mutations.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  BookMarked,
  Copy,
  ExternalLink,
  Eye,
  FolderOpen,
  FolderPlus,
  Globe,
  Paperclip,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from 'lucide-react'
import {
  BOT_SKILL_DESCRIPTION_MAX_CHARS,
  BOT_SKILL_SCRIPT_EXTENSIONS,
  EXTERNAL_SKILL_TRUST_WARNING,
  detectSkillScriptRuntime,
  formatAttachmentBytes,
  libraryAttachmentMediaUrl,
  normalizeSkillDescription,
  skillContentError,
  skillNameError,
  skillScriptRuntimeLabel,
  validateSkillDescription,
  type ExternalSkillDetail,
  type ExternalSkillSourceRecord,
  type ExternalSkillSummary,
  type ProfileSkillAmendmentDetail,
  type ProfileSkillAttachmentRecord,
  type ProfileSkillDetail,
  type ProfileSkillSummary,
  type SharedSkillSourceKind,
  type SkillLibraryDetailResult,
  type SkillLibraryListResult,
} from '@shared/bots'
import { api, errorMessage } from '@renderer/api/client'
import { useBots } from '@renderer/state/botStore'
import { toast } from '@renderer/state/uiStore'
import { confirm } from '@renderer/ui/confirm'
import { Button, IconButton } from '@renderer/ui/Button'
import type { ImagePreviewItem } from '@renderer/ui/ImagePreviewModal'
import { Banner, EmptyState } from '@renderer/ui/Misc'
import { MarkdownView } from '@renderer/components/code/MarkdownView'
import { cx } from '@renderer/util/cx'
import {
  pendingFiles,
  releasePendingAttachments,
  type PendingFileAttachment,
} from '@renderer/components/chat/useFileAttachments'

const SEARCH_DEBOUNCE_MS = 180

type LibraryFilter = 'all' | 'managed' | 'external'
type LibraryMode =
  | { view: 'list' }
  | { view: 'sources' }
  | { view: 'detail'; source: SharedSkillSourceKind; id: string }
  | { view: 'edit'; skillId: number | null; returnTo: 'list' | 'detail' }

function LibrarySkillEditorForm({
  skill,
  existingAttachments,
  onCancel,
  onSaved,
}: {
  skill: ProfileSkillSummary | null
  existingAttachments: readonly ProfileSkillAttachmentRecord[]
  onCancel: () => void
  onSaved: (saved: ProfileSkillSummary, affectedBotNames: string[]) => void
}) {
  const [name, setName] = useState(skill?.name ?? '')
  const [description, setDescription] = useState(skill?.description ?? '')
  const [content, setContent] = useState(skill?.content ?? '')
  const [includeInAllBots, setIncludeInAllBots] = useState(skill?.includeInAllBots ?? false)
  const [removedAttachmentIds, setRemovedAttachmentIds] = useState<string[]>([])
  const [addedFiles, setAddedFiles] = useState<PendingFileAttachment[]>([])
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const addedFilesRef = useRef<PendingFileAttachment[]>([])
  addedFilesRef.current = addedFiles

  useEffect(
    () => () => {
      releasePendingAttachments(addedFilesRef.current)
    },
    [],
  )

  const visibleExistingAttachments = useMemo(
    () => existingAttachments.filter((att) => !removedAttachmentIds.includes(att.id)),
    [existingAttachments, removedAttachmentIds],
  )

  const normalizedDescription = useMemo(() => normalizeSkillDescription(description), [description])
  const descriptionLength = normalizedDescription.length
  const descriptionOverLimit = descriptionLength > BOT_SKILL_DESCRIPTION_MAX_CHARS
  const legacyDescriptionOverLimit = useMemo(
    () => normalizeSkillDescription(skill?.description ?? '').length > BOT_SKILL_DESCRIPTION_MAX_CHARS,
    [skill?.description],
  )

  const handleFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? [])
    event.target.value = ''
    if (files.length === 0) return
    try {
      const next = await pendingFiles(files)
      if (next.length > 0) {
        setAddedFiles((prev) => [...prev, ...next])
        setError(null)
      }
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  const removePending = (key: number) => {
    setAddedFiles((prev) => {
      const target = prev.find((item) => item.key === key)
      if (target) releasePendingAttachments([target])
      return prev.filter((item) => item.key !== key)
    })
  }

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    const descResult = validateSkillDescription(description)
    const validationErr =
      skillNameError(name) ?? (descResult.ok ? undefined : descResult.error) ?? skillContentError(content)
    if (validationErr || !descResult.ok) {
      setError(validationErr ?? 'Skill description is required.')
      return
    }
    setSaving(true)
    setError(null)
    try {
      const res = await useBots.getState().saveLibrarySkill({
        ...(skill ? { id: skill.id } : {}),
        name: name.trim(),
        description: descResult.description,
        content: content.trim(),
        includeInAllBots,
        ...(addedFiles.length > 0 ? { addAttachments: addedFiles.map((item) => item.attachment) } : {}),
        ...(removedAttachmentIds.length > 0 ? { removeAttachmentIds: removedAttachmentIds } : {}),
      })
      releasePendingAttachments(addedFiles)
      setAddedFiles([])
      onSaved(res.skill, res.affectedBotNames)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setSaving(false)
    }
  }

  return (
    <form className="og-bots__skill-editor" data-testid="skill-library-editor" onSubmit={(e) => void handleSubmit(e)}>
      <div className="og-bots__skill-editor-body">
        <div className="og-bots__skill-editor-head">
          <span className="og-bots__skill-editor-title">
            {skill ? `Edit library skill: ${skill.name}` : 'New library skill'}
          </span>
        </div>

        <label className="og-bots__skill-field">
          <span className="og-bots__skill-label">Name</span>
          <input
            type="text"
            className="og-bots__skill-input"
            data-testid="skill-library-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. code-review-checklist"
            maxLength={64}
            autoFocus
            disabled={saving}
          />
          <span className="og-bots__skill-hint">Lowercase letters, digits, and single hyphens (≤64 chars).</span>
        </label>

        <label className="og-bots__skill-field">
          <span className="og-bots__skill-label-row">
            <span className="og-bots__skill-label">Description</span>
            <span
              className={cx('og-bots__skill-char-count', descriptionOverLimit && 'og-bots__skill-char-count--over')}
              data-testid="skill-library-description-count"
            >
              {descriptionLength} / {BOT_SKILL_DESCRIPTION_MAX_CHARS}
            </span>
          </span>
          <input
            type="text"
            className={cx('og-bots__skill-input', descriptionOverLimit && 'og-bots__skill-input--invalid')}
            data-testid="skill-library-description"
            aria-invalid={descriptionOverLimit || undefined}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Concise summary shown in AGENTS.md (when to use this skill)"
            disabled={saving}
          />
          {descriptionOverLimit ? (
            <span className="og-bots__skill-field-warning" role="alert" data-testid="skill-library-description-warning">
              {legacyDescriptionOverLimit
                ? `Existing description exceeds ${BOT_SKILL_DESCRIPTION_MAX_CHARS} characters (${descriptionLength}/${BOT_SKILL_DESCRIPTION_MAX_CHARS}). Shorten it to ${BOT_SKILL_DESCRIPTION_MAX_CHARS} characters or fewer to save.`
                : `Description must be ${BOT_SKILL_DESCRIPTION_MAX_CHARS} characters or fewer (${descriptionLength}/${BOT_SKILL_DESCRIPTION_MAX_CHARS}).`}
            </span>
          ) : (
            <span className="og-bots__skill-hint">
              Single-line summary shown verbatim in AGENTS.md (≤{BOT_SKILL_DESCRIPTION_MAX_CHARS} chars).
            </span>
          )}
        </label>

        <label className="og-bots__skill-toggle-row">
          <input
            type="checkbox"
            checked={includeInAllBots}
            disabled={saving}
            data-testid="skill-library-include-all-checkbox"
            onChange={(e) => setIncludeInAllBots(e.target.checked)}
          />
          <span>
            <strong>Include in all bots</strong> — apply automatically to all existing and future bots unless opted out
          </span>
        </label>

        <label className="og-bots__skill-field og-bots__skill-field--grow">
          <span className="og-bots__skill-label">Instructions (Markdown)</span>
          <textarea
            className="og-bots__skill-textarea"
            data-testid="skill-library-content"
            value={content}
            onChange={(e) => setContent(e.target.value)}
            placeholder="Step-by-step instructions, checklists, examples, or script notes…"
            disabled={saving}
          />
        </label>

        <div className="og-bots__skill-field og-bots__skill-field--attachments">
          <div className="og-bots__skill-att-head">
            <span className="og-bots__skill-att-heading">
              <span className="og-bots__skill-label">Profile attachments</span>
              <span className="og-bots__skill-hint og-bots__skill-script-hint">
                · Scripts ({BOT_SKILL_SCRIPT_EXTENSIONS.join(', ')}) run via <code>run_skill_script</code>
              </span>
            </span>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              hidden
              data-testid="skill-library-file-input"
              onChange={(e) => void handleFileChange(e)}
            />
            <Button
              type="button"
              size="sm"
              icon={Paperclip}
              disabled={saving}
              data-testid="skill-library-attach"
              onClick={() => fileInputRef.current?.click()}
            >
              Attach files
            </Button>
          </div>

          {(visibleExistingAttachments.length > 0 || addedFiles.length > 0) && (
            <ul className="og-bots__skill-att-list" data-testid="skill-library-attachments">
              {visibleExistingAttachments.map((att) => {
                const scriptRuntime = detectSkillScriptRuntime(att.originalName)
                return (
                  <li
                    key={att.id}
                    className={cx('og-bots__skill-att-chip', scriptRuntime && 'og-bots__skill-att-chip--script')}
                    data-testid="skill-library-attachment-item"
                    data-attachment-id={att.id}
                  >
                    {scriptRuntime ? <Terminal className="og-btn__icon" aria-hidden /> : <Paperclip className="og-btn__icon" aria-hidden />}
                    <span className="og-bots__skill-att-name" title={att.storedPath}>
                      {att.originalName}
                    </span>
                    {scriptRuntime && (
                      <span className="og-bots__skill-script-badge">
                        Script · {skillScriptRuntimeLabel(scriptRuntime)}
                      </span>
                    )}
                    <span className="og-bots__skill-att-size">{formatAttachmentBytes(att.sizeBytes)}</span>
                    <IconButton
                      type="button"
                      icon={X}
                      label={`Remove ${att.originalName}`}
                      tip="Remove attachment"
                      size="sm"
                      disabled={saving}
                      data-testid="skill-library-attachment-remove"
                      onClick={() => setRemovedAttachmentIds((prev) => [...prev, att.id])}
                    />
                  </li>
                )
              })}
              {addedFiles.map((file) => {
                const scriptRuntime = detectSkillScriptRuntime(file.name)
                return (
                  <li
                    key={file.key}
                    className={cx(
                      'og-bots__skill-att-chip og-bots__skill-att-chip--pending',
                      scriptRuntime && 'og-bots__skill-att-chip--script',
                    )}
                    data-testid="skill-library-attachment-pending"
                  >
                    {scriptRuntime ? <Terminal className="og-btn__icon" aria-hidden /> : <Paperclip className="og-btn__icon" aria-hidden />}
                    <span className="og-bots__skill-att-name">{file.name}</span>
                    {scriptRuntime && (
                      <span className="og-bots__skill-script-badge">
                        Script · {skillScriptRuntimeLabel(scriptRuntime)}
                      </span>
                    )}
                    <IconButton
                      type="button"
                      icon={X}
                      label={`Remove ${file.name}`}
                      tip="Remove pending attachment"
                      size="sm"
                      disabled={saving}
                      onClick={() => removePending(file.key)}
                    />
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </div>

      <div className="og-bots__skill-editor-footer">
        {error && (
          <div className="og-bots__skill-error" role="alert" data-testid="skill-library-error">
            {error}
          </div>
        )}
        <div className="og-bots__skill-actions">
          <Button type="button" size="sm" disabled={saving} data-testid="skill-library-cancel" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" size="sm" variant="primary" disabled={saving} data-testid="skill-library-save">
            {saving ? 'Saving…' : 'Save'}
          </Button>
        </div>
      </div>
    </form>
  )
}

function SourcesManagementView({
  data,
  degraded,
  onBack,
  onRefresh,
}: {
  data: SkillLibraryListResult | null
  degraded: boolean
  onBack: () => void
  onRefresh: () => void
}) {
  const [manualPath, setManualPath] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const sources = data?.sources ?? []
  const defaultHint = data?.defaultSourceHint

  const handleAddFolder = async (folderPath: string) => {
    const trimmed = folderPath.trim()
    if (!trimmed) return
    setBusy(true)
    setError(null)
    try {
      await useBots.getState().addExternalSkillSource({ rootPath: trimmed })
      setManualPath('')
      toast('success', 'External skill source added', 'Discovered skills are inactive until included in bots.')
      onRefresh()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const handlePickFolder = async () => {
    try {
      const picked = await api.bots.pickExternalSkillSourceFolder()
      if (picked) {
        await handleAddFolder(picked)
      }
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  const handleToggleEnabled = async (source: ExternalSkillSourceRecord) => {
    setBusy(true)
    setError(null)
    try {
      await useBots.getState().setExternalSkillSourceEnabled(source.id, !source.enabled)
      onRefresh()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const handleRemoveSource = async (source: ExternalSkillSourceRecord) => {
    const confirmed = await confirm({
      title: `Remove external source "${source.label}"?`,
      description:
        'Removing this source detaches its skills from OpenGit and removes its inclusion links. Files in the source folder on disk will NOT be modified or deleted.',
      confirmLabel: 'Remove source',
      danger: true,
    })
    if (!confirmed) return
    setBusy(true)
    setError(null)
    try {
      await useBots.getState().removeExternalSkillSource(source.id)
      onRefresh()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const handleRescan = async (sourceId?: string) => {
    setBusy(true)
    setError(null)
    try {
      const res = await useBots.getState().rescanExternalSkillSources(sourceId)
      toast(
        'info',
        'External skills rescanned',
        `Scanned ${res.sourcesScanned} ${res.sourcesScanned === 1 ? 'source' : 'sources'} (+${res.added} added, ${res.updated} updated, ${res.missing} missing).`,
      )
      onRefresh()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <div className="og-bots__knowledge-header" data-testid="skill-sources-header">
        <button type="button" className="og-bots__knowledge-back" data-testid="skill-sources-back" onClick={onBack}>
          <ArrowLeft className="og-btn__icon" aria-hidden />
          <span>Back to Library</span>
        </button>
        <div className="og-bots__knowledge-title-group">
          <Globe className="og-btn__icon" aria-hidden />
          <span className="og-bots__knowledge-title">External Skill Sources</span>
        </div>
        <Button
          size="sm"
          icon={RefreshCw}
          disabled={busy || degraded}
          data-testid="skill-sources-rescan-all"
          onClick={() => void handleRescan()}
        >
          Rescan
        </Button>
      </div>

      <div className="og-bots__knowledge-body" data-testid="skill-sources-view">
        <div className="og-bots__skill-trust-note" data-testid="skill-sources-trust-warning">
          <ShieldAlert className="og-btn__icon" aria-hidden />
          <span>{EXTERNAL_SKILL_TRUST_WARNING}</span>
        </div>

        {error && (
          <div className="og-bots__skill-error" role="alert" data-testid="skill-sources-error">
            {error}
          </div>
        )}

        <div className="og-bots__skill-source-add">
          <div className="og-bots__skill-source-add-row">
            <input
              type="text"
              className="og-bots__skill-input"
              placeholder="Folder path containing Agent Skills bundles (SKILL.md)…"
              value={manualPath}
              disabled={busy || degraded}
              data-testid="skill-sources-path-input"
              onChange={(e) => setManualPath(e.target.value)}
            />
            <Button
              size="sm"
              variant="primary"
              disabled={busy || degraded || !manualPath.trim()}
              data-testid="skill-sources-add-submit"
              onClick={() => void handleAddFolder(manualPath)}
            >
              Add
            </Button>
            <Button
              size="sm"
              icon={FolderPlus}
              disabled={busy || degraded}
              data-testid="skill-sources-pick-folder"
              onClick={() => void handlePickFolder()}
            >
              Browse…
            </Button>
          </div>
          {defaultHint?.exists && !defaultHint.registered && (
            <Button
              size="sm"
              disabled={busy || degraded}
              data-testid="skill-sources-add-default"
              onClick={() => void handleAddFolder(defaultHint.rootPath)}
            >
              Add default ~/.agents/skills
            </Button>
          )}
        </div>

        {sources.length === 0 ? (
          <EmptyState title="No external skill sources configured">
            Add a read-only folder containing Agent Skills bundles (such as <code>~/.agents/skills</code>). Files stay in place and are never modified by OpenGit.
          </EmptyState>
        ) : (
          <ul className="og-bots__skill-source-list" data-testid="skill-sources-list">
            {sources.map((src) => (
              <li
                key={src.id}
                className={cx('og-bots__skill-source-item', !src.enabled && 'og-bots__skill-source-item--disabled')}
                data-testid="skill-source-item"
                data-source-id={src.id}
              >
                <div className="og-bots__skill-source-main">
                  <div className="og-bots__skill-source-head">
                    <strong className="og-bots__skill-source-label">{src.label}</strong>
                    {src.isDefault && <span className="og-bots__knowledge-badge">Default</span>}
                    <span className="og-bots__knowledge-badge">
                      {src.validCount} valid{src.invalidCount > 0 ? ` · ${src.invalidCount} invalid` : ''}
                      {src.missingCount > 0 ? ` · ${src.missingCount} missing` : ''}
                    </span>
                    {!src.enabled && <span className="og-bots__knowledge-badge og-bots__knowledge-badge--warn">Disabled</span>}
                  </div>
                  <div className="og-bots__skill-source-path mono" title={src.rootPath}>
                    {src.rootPath}
                  </div>
                  {src.lastError && (
                    <div className="og-bots__skill-source-err" data-testid="skill-source-error">
                      {src.lastError}
                    </div>
                  )}
                </div>
                <div className="og-bots__skill-source-actions">
                  <Button
                    size="sm"
                    disabled={busy || degraded}
                    data-testid="skill-source-toggle"
                    onClick={() => void handleToggleEnabled(src)}
                  >
                    {src.enabled ? 'Disable' : 'Enable'}
                  </Button>
                  <IconButton
                    icon={RefreshCw}
                    label={`Rescan ${src.label}`}
                    tip="Rescan source folder"
                    size="sm"
                    disabled={busy || degraded || !src.enabled}
                    data-testid="skill-source-rescan"
                    onClick={() => void handleRescan(src.id)}
                  />
                  <IconButton
                    icon={FolderOpen}
                    label={`Reveal ${src.label}`}
                    tip={`Reveal folder\n${src.rootPath}`}
                    size="sm"
                    data-testid="skill-source-reveal"
                    onClick={() => void api.app.showItemInFolder(src.rootPath)}
                  />
                  <IconButton
                    icon={Trash2}
                    label={`Remove ${src.label}`}
                    tip="Remove source (keeps files on disk)"
                    size="sm"
                    disabled={busy || degraded}
                    data-testid="skill-source-remove"
                    onClick={() => void handleRemoveSource(src)}
                  />
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  )
}

export function SkillLibraryView({
  onBack,
  backLabel = 'Back to Bots',
  onPreviewImage,
}: {
  onBack: () => void
  backLabel?: string
  onPreviewImage?: (item: ImagePreviewItem) => void
}) {
  const data = useBots((state) => state.skillLibrary)
  const loaded = useBots((state) => state.skillLibraryLoaded)
  const loading = useBots((state) => state.skillLibraryLoading)
  const loadError = useBots((state) => state.skillLibraryError)
  const revision = useBots((state) => state.skillLibraryRevision)
  const selectedRef = useBots((state) => state.skillLibrarySelectedRef)
  const degradedGlobal = useBots((state) => Boolean(state.degraded))

  const degraded = degradedGlobal || Boolean(data?.degraded)

  const [filter, setFilter] = useState<LibraryFilter>('all')
  const [sourceFilter, setSourceFilter] = useState<string>('all')
  const [searchText, setSearchText] = useState('')
  const [searchData, setSearchData] = useState<SkillLibraryListResult | null>(null)
  const [searching, setSearching] = useState(false)
  const [mode, setMode] = useState<LibraryMode>(() =>
    selectedRef ? { view: 'detail', source: selectedRef.source, id: selectedRef.id } : { view: 'list' },
  )
  const [detail, setDetail] = useState<SkillLibraryDetailResult | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [toggleError, setToggleError] = useState<string | null>(null)
  const [toggleBusy, setToggleBusy] = useState(false)
  const detailSeqRef = useRef(0)

  useEffect(() => {
    void useBots.getState().loadSkillLibrary({ force: true })
  }, [])

  useEffect(() => {
    if (sourceFilter !== 'all' && !(data?.sources ?? []).some((src) => src.id === sourceFilter)) {
      setSourceFilter('all')
    }
  }, [data?.sources, sourceFilter])

  useEffect(() => {
    if (selectedRef) {
      setMode({ view: 'detail', source: selectedRef.source, id: selectedRef.id })
    }
  }, [selectedRef])

  const loadDetail = useCallback(async (source: SharedSkillSourceKind, id: string) => {
    const seq = ++detailSeqRef.current
    setDetailLoading(true)
    setToggleError(null)
    try {
      const res = await api.bots.getLibrarySkillDetail({ source, id })
      if (detailSeqRef.current === seq) {
        setDetail(res)
      }
    } catch {
      if (detailSeqRef.current === seq) {
        setDetail(null)
      }
    } finally {
      if (detailSeqRef.current === seq) {
        setDetailLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    if (mode.view === 'detail') {
      void loadDetail(mode.source, mode.id)
    } else if (mode.view === 'edit' && mode.skillId !== null) {
      void loadDetail('library', String(mode.skillId))
    } else {
      detailSeqRef.current += 1
      setDetailLoading(false)
    }
  }, [mode, revision, loadDetail])

  const trimmedQuery = searchText.trim()
  useEffect(() => {
    if (!trimmedQuery) {
      setSearchData(null)
      setSearching(false)
      return
    }
    let cancelled = false
    setSearching(true)
    const timer = window.setTimeout(() => {
      void api.bots
        .listSkillLibrary({
          query: trimmedQuery,
          kind: filter,
          ...(sourceFilter !== 'all' ? { sourceId: sourceFilter } : {}),
        })
        .then((res) => {
          if (!cancelled) {
            setSearchData(res)
            setSearching(false)
          }
        })
        .catch(() => {
          if (!cancelled) {
            setSearchData(null)
            setSearching(false)
          }
        })
    }, SEARCH_DEBOUNCE_MS)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [trimmedQuery, filter, sourceFilter, revision])

  const activeData = trimmedQuery ? searchData : data
  const managedList = useMemo(() => {
    if (filter === 'external') return []
    return activeData?.managed ?? []
  }, [activeData, filter])

  const externalList = useMemo(() => {
    if (filter === 'managed') return []
    const rows = activeData?.external ?? []
    if (sourceFilter === 'all') return rows
    return rows.filter((e) => e.sourceId === sourceFilter)
  }, [activeData, filter, sourceFilter])

  const allCounts = useMemo(() => {
    const m = data?.managed.length ?? 0
    const e = data?.external.length ?? 0
    return { all: m + e, managed: m, external: e }
  }, [data])

  const handleToggleIncludeAll = async (ref: { source: SharedSkillSourceKind; id: string }, next: boolean) => {
    setToggleError(null)
    if (ref.source === 'external' && next) {
      const accepted = await confirm({
        title: 'Include external skill in all bots?',
        description: EXTERNAL_SKILL_TRUST_WARNING,
        confirmLabel: 'Include in all bots',
      })
      if (!accepted) return
    }
    setToggleBusy(true)
    try {
      const res = await useBots.getState().setLibrarySkillIncludeInAllBots(ref, next)
      if (mode.view === 'detail') {
        await loadDetail(mode.source, mode.id)
      }
      toast(
        'info',
        next ? 'Included in all bots' : 'Disabled Include in all bots',
        res.affectedBotNames.length > 0
          ? `Updated ${res.affectedBotNames.join(', ')}.`
          : 'No bots changed.',
      )
    } catch (cause) {
      setToggleError(errorMessage(cause))
    } finally {
      setToggleBusy(false)
    }
  }

  const handleDeleteManaged = async (skill: ProfileSkillSummary) => {
    const impact = await api.bots.getLibrarySkillDeleteImpact(skill.id).catch(() => null)
    const count = impact?.effectiveBotCount ?? skill.effectiveBotCount
    const botListStr =
      impact && impact.effectiveBots.length > 0
        ? ` (${impact.effectiveBots.map((b) => b.name).join(', ')})`
        : ''
    const templateNames = impact?.cliAgentTemplateNames ?? []
    const botTemplateNames = impact?.botTemplateNames ?? []
    const amendmentCount = impact?.amendmentCount ?? skill.amendmentCount
    const amendedBotNames = impact?.amendedBotNames ?? []
    const templateWarnings: string[] = []
    if (amendmentCount > 0) {
      const amendedBotSuffix = amendedBotNames.length > 0 ? ` (${amendedBotNames.join(', ')})` : ''
      templateWarnings.push(
        `${amendmentCount} bot-specific ${amendmentCount === 1 ? 'amendment' : 'amendments'}${amendedBotSuffix} will also be permanently deleted.`,
      )
    }
    if (templateNames.length > 0) {
      templateWarnings.push(
        `Referenced by ${templateNames.length} CLI Agent ${templateNames.length === 1 ? 'Template' : 'Templates'} (${templateNames.join(', ')}), which will fail launch/resume preflight until updated.`,
      )
    }
    if (botTemplateNames.length > 0) {
      templateWarnings.push(
        `Referenced by ${botTemplateNames.length} Bot ${botTemplateNames.length === 1 ? 'Template' : 'Templates'} (${botTemplateNames.join(', ')}), which will fail creation preflight until updated.`,
      )
    }
    const templateWarning = templateWarnings.length > 0 ? ` Warning: ${templateWarnings.join(' ')}` : ''
    const baseDescription =
      count > 0
        ? `This skill is currently included in ${count} ${count === 1 ? 'bot' : 'bots'}${botListStr}. Deleting it will permanently remove the library skill and its profile attachments, detach it from all included bots, and refresh their AGENTS.md. Existing bot-local copies will not be affected.`
        : 'This will permanently delete the library skill and its profile attachments. Existing bot-local copies will not be affected.'
    const confirmed = await confirm({
      title: `Delete library skill "${skill.name}"?`,
      description: `${baseDescription}${templateWarning}`,
      confirmLabel: 'Delete library skill',
      danger: true,
    })
    if (!confirmed) return
    try {
      const res = await useBots.getState().deleteLibrarySkill(skill.id)
      setMode({ view: 'list' })
      setDetail(null)
      toast(
        'info',
        `Deleted "${skill.name}"`,
        res.detachedBotNames.length > 0
          ? `Detached from ${res.detachedBotNames.join(', ')}.`
          : 'Removed from Skill Library.',
      )
    } catch (cause) {
      toast('error', 'Could not delete library skill', errorMessage(cause))
    }
  }

  const handleCopyAmendment = async (amendment: ProfileSkillAmendmentDetail) => {
    try {
      await navigator.clipboard.writeText(amendment.content)
      toast('info', `Copied ${amendment.botName}’s amendment`, 'Paste it into the shared skill editor if integrating upstream.')
    } catch (cause) {
      toast('error', 'Could not copy amendment', errorMessage(cause))
    }
  }

  const handleRemoveAmendment = async (skillName: string, amendment: ProfileSkillAmendmentDetail) => {
    const confirmed = await confirm({
      title: `Remove ${amendment.botName}’s amendment?`,
      description: `This permanently deletes ${amendment.botName}’s bot-specific amendment on "${skillName}". The shared Skill Library skill and ${amendment.botName}’s inclusion remain unchanged.`,
      confirmLabel: 'Remove amendment',
      danger: true,
    })
    if (!confirmed) return
    try {
      await useBots.getState().removeBotSkillAmendment(amendment.botId, amendment.profileSkillId)
      if (mode.view === 'detail') {
        await loadDetail(mode.source, mode.id)
      }
      toast('info', `Removed ${amendment.botName}’s amendment`, `"${skillName}" was left unchanged.`)
    } catch (cause) {
      toast('error', 'Could not remove amendment', errorMessage(cause))
    }
  }

  const handleRescanAll = async () => {
    try {
      const res = await useBots.getState().rescanExternalSkillSources()
      if (mode.view === 'detail') {
        await loadDetail(mode.source, mode.id)
      }
      toast(
        'info',
        'External sources rescanned',
        `Scanned ${res.sourcesScanned} ${res.sourcesScanned === 1 ? 'source' : 'sources'} (+${res.added} added, ${res.updated} updated, ${res.missing} missing).`,
      )
    } catch (cause) {
      toast('error', 'Rescan failed', errorMessage(cause))
    }
  }

  if (mode.view === 'sources') {
    return (
      <div className="og-bots__knowledge-view" data-testid="skill-library-view">
        <SourcesManagementView
          data={data}
          degraded={degraded}
          onBack={() => setMode({ view: 'list' })}
          onRefresh={() => void useBots.getState().loadSkillLibrary({ force: true })}
        />
      </div>
    )
  }

  if (mode.view === 'edit') {
    const editingManaged =
      mode.skillId !== null && detail?.source === 'library' && detail.skill.id === mode.skillId
        ? detail.skill
        : mode.skillId !== null
          ? (data?.managed.find((s) => s.id === mode.skillId) ?? null)
          : null
    const existingAtts =
      mode.skillId !== null && detail?.source === 'library' && detail.skill.id === mode.skillId
        ? detail.attachments
        : []

    return (
      <div className="og-bots__knowledge-view" data-testid="skill-library-view">
        <div className="og-bots__knowledge-header">
          <button
            type="button"
            className="og-bots__knowledge-back"
            onClick={() =>
              setMode(
                mode.returnTo === 'detail' && mode.skillId !== null
                  ? { view: 'detail', source: 'library', id: String(mode.skillId) }
                  : { view: 'list' },
              )
            }
          >
            <ArrowLeft className="og-btn__icon" aria-hidden />
            <span>Back</span>
          </button>
          <div className="og-bots__knowledge-title-group">
            <BookMarked className="og-btn__icon" aria-hidden />
            <span className="og-bots__knowledge-title">Skill Library</span>
          </div>
        </div>
        <div className="og-bots__knowledge-body og-bots__knowledge-body--editor">
          <LibrarySkillEditorForm
            key={editingManaged ? `lib-edit-${editingManaged.id}` : 'lib-new'}
            skill={editingManaged}
            existingAttachments={existingAtts}
            onCancel={() =>
              setMode(
                mode.returnTo === 'detail' && mode.skillId !== null
                  ? { view: 'detail', source: 'library', id: String(mode.skillId) }
                  : { view: 'list' },
              )
            }
            onSaved={(saved, affectedBotNames) => {
              setMode({ view: 'detail', source: 'library', id: String(saved.id) })
              void loadDetail('library', String(saved.id))
              toast(
                'success',
                mode.skillId ? `Updated "${saved.name}"` : `Created "${saved.name}"`,
                affectedBotNames.length > 0
                  ? `Refreshed ${affectedBotNames.join(', ')}.`
                  : 'Saved to Skill Library.',
              )
            }}
          />
        </div>
      </div>
    )
  }

  if (mode.view === 'detail') {
    const isManaged = detail?.source === 'library'
    const isExternal = detail?.source === 'external'
    const managedDetail: ProfileSkillDetail | null = isManaged ? detail : null
    const externalDetail: ExternalSkillDetail | null = isExternal ? detail : null

    return (
      <div className="og-bots__knowledge-view" data-testid="skill-library-view">
        <div className="og-bots__knowledge-header og-bots__skill-detail-header" data-testid="skill-library-detail-header">
          <div className="og-bots__skill-detail-nav">
            <button
              type="button"
              className="og-bots__knowledge-back"
              data-testid="skill-library-detail-back"
              onClick={() => {
                setMode({ view: 'list' })
                setDetail(null)
                setToggleError(null)
              }}
            >
              <ArrowLeft className="og-btn__icon" aria-hidden />
              <span>Back to Library</span>
            </button>
            <div className="og-bots__skill-detail-actions">
              {managedDetail && (
                <>
                  <Button
                    size="sm"
                    icon={Pencil}
                    disabled={degraded}
                    data-testid="skill-library-detail-edit"
                    onClick={() => setMode({ view: 'edit', skillId: managedDetail.skill.id, returnTo: 'detail' })}
                  >
                    Edit
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    icon={Trash2}
                    disabled={degraded}
                    data-testid="skill-library-detail-delete"
                    onClick={() => void handleDeleteManaged(managedDetail.skill)}
                  >
                    Delete
                  </Button>
                </>
              )}
              {externalDetail && (
                <>
                  <Button
                    size="sm"
                    icon={FolderOpen}
                    data-testid="skill-library-detail-reveal-folder"
                    onClick={() => void api.app.showItemInFolder(externalDetail.skill.folderPath)}
                  >
                    Reveal folder
                  </Button>
                  <Button
                    size="sm"
                    icon={RefreshCw}
                    disabled={degraded}
                    data-testid="skill-library-detail-rescan"
                    onClick={() => void handleRescanAll()}
                  >
                    Rescan
                  </Button>
                </>
              )}
            </div>
          </div>

          {managedDetail && (
            <div className="og-bots__skill-detail-title-row">
              <span className="og-bots__knowledge-badge og-bots__knowledge-badge--library">Library</span>
              <h2 className="og-bots__skill-detail-name" data-testid="skill-library-detail-name">
                {managedDetail.skill.name}
              </h2>
            </div>
          )}
          {externalDetail && (
            <div className="og-bots__skill-detail-title-row">
              <span className="og-bots__knowledge-badge og-bots__knowledge-badge--external">External · Read-only</span>
              <h2 className="og-bots__skill-detail-name" data-testid="skill-library-detail-name">
                {externalDetail.skill.name ?? externalDetail.skill.relativePath}
              </h2>
            </div>
          )}
        </div>

        <div className="og-bots__knowledge-body og-bots__skill-detail-body" data-testid="skill-library-detail">
          {detailLoading && !detail ? (
            <EmptyState title="Loading skill…" />
          ) : !detail ? (
            <EmptyState title="Skill no longer available" />
          ) : managedDetail ? (
            <>
              <div className="og-bots__skill-detail-meta-card">
                <label className="og-bots__skill-toggle-row">
                  <input
                    type="checkbox"
                    checked={managedDetail.skill.includeInAllBots}
                    disabled={toggleBusy || degraded}
                    data-testid="skill-library-detail-include-all"
                    onChange={(e) =>
                      void handleToggleIncludeAll(
                        { source: 'library', id: String(managedDetail.skill.id) },
                        e.target.checked,
                      )
                    }
                  />
                  <span>
                    <strong>Include in all bots</strong>
                  </span>
                </label>
                <div className="og-bots__skill-detail-counts" data-testid="skill-library-detail-counts">
                  <span>{managedDetail.skill.effectiveBotCount} included</span>
                  {managedDetail.skill.optedOutBotCount > 0 && (
                    <span> · {managedDetail.skill.optedOutBotCount} opted out</span>
                  )}
                  {managedDetail.amendments.length > 0 && (
                    <span>
                      {' '}
                      · {managedDetail.amendments.length}{' '}
                      {managedDetail.amendments.length === 1 ? 'amendment' : 'amendments'}
                    </span>
                  )}
                </div>
                {toggleError && (
                  <div className="og-bots__skill-error" role="alert" data-testid="skill-library-include-all-error">
                    {toggleError}
                  </div>
                )}
              </div>

              {managedDetail.skill.conflicts.length > 0 && (
                <div className="og-bots__skill-conflict-box" role="alert" data-testid="skill-library-detail-conflicts">
                  <AlertTriangle className="og-btn__icon" aria-hidden />
                  <div>
                    {managedDetail.skill.conflicts.map((c, idx) => (
                      <div key={idx}>{c.message}</div>
                    ))}
                  </div>
                </div>
              )}

              <p className="og-bots__skill-detail-description selectable" data-testid="skill-library-detail-description">
                {managedDetail.skill.description}
              </p>

              {managedDetail.attachments.length > 0 && (
                <section className="og-bots__skill-detail-attachments" data-testid="skill-library-detail-attachments">
                  <div className="og-bots__skill-detail-section-label">
                    Attachments ({managedDetail.attachments.length})
                  </div>
                  <ul className="og-bots__skill-att-list og-bots__skill-detail-att-list">
                    {managedDetail.attachments.map((att) => {
                      const scriptRuntime = detectSkillScriptRuntime(att.originalName)
                      return (
                        <li
                          key={att.id}
                          className={cx('og-bots__skill-att-chip', scriptRuntime && 'og-bots__skill-att-chip--script')}
                          data-testid="skill-library-detail-attachment"
                        >
                          {scriptRuntime ? <Terminal className="og-btn__icon" aria-hidden /> : <Paperclip className="og-btn__icon" aria-hidden />}
                          <span className="og-bots__skill-att-name" title={att.storedPath}>
                            {att.originalName}
                          </span>
                          {scriptRuntime && (
                            <span className="og-bots__skill-script-badge">
                              Script · {skillScriptRuntimeLabel(scriptRuntime)}
                            </span>
                          )}
                          <span className="og-bots__skill-att-size">{formatAttachmentBytes(att.sizeBytes)}</span>
                          {att.kind === 'image' && onPreviewImage && (
                            <IconButton
                              icon={Eye}
                              label={`Preview ${att.originalName}`}
                              tip="Preview image"
                              size="sm"
                              onClick={() =>
                                onPreviewImage({
                                  key: att.id,
                                  name: att.originalName,
                                  src: libraryAttachmentMediaUrl(att.id),
                                  detail: `${att.storedName} · ${formatAttachmentBytes(att.sizeBytes)}`,
                                })
                              }
                            />
                          )}
                          <IconButton
                            icon={FolderOpen}
                            label={`Reveal ${att.originalName}`}
                            tip={`Reveal stored file\n${att.storedPath}`}
                            size="sm"
                            onClick={() => void api.app.showItemInFolder(att.storedPath)}
                          />
                          <IconButton
                            icon={ExternalLink}
                            label={`Open ${att.originalName}`}
                            tip="Open with default app"
                            size="sm"
                            onClick={() => void api.app.openPath(att.storedPath)}
                          />
                        </li>
                      )
                    })}
                  </ul>
                </section>
              )}

              <div className="og-bots__skill-detail-content" data-testid="skill-library-detail-content">
                <MarkdownView
                  source={managedDetail.skill.content}
                  path=""
                  repoPath=""
                  onOpenFile={() => undefined}
                  copyCodeBlocks
                />
              </div>

              {managedDetail.amendments.length > 0 && (
                <section
                  className="og-bots__skill-amendments-section"
                  aria-label="Bot amendments"
                  data-testid="skill-library-detail-amendments"
                >
                  <div className="og-bots__skill-detail-section-label" data-testid="skill-library-amendments-heading">
                    Bot amendments ({managedDetail.amendments.length})
                  </div>
                  <ul className="og-bots__skill-amendments-list">
                    {managedDetail.amendments.map((am) => (
                      <li
                        key={am.botId}
                        className="og-bots__skill-amendment-card"
                        data-testid="skill-library-amendment-item"
                        data-bot-id={am.botId}
                        data-active={am.active ? 'true' : 'false'}
                      >
                        <div className="og-bots__skill-amendment-head">
                          <div className="og-bots__skill-amendment-title-group">
                            <span
                              className="og-bots__skill-amendment-bot-name"
                              data-testid="skill-library-amendment-bot-name"
                            >
                              {am.botName}
                            </span>
                            <span
                              className={cx(
                                'og-bots__knowledge-badge',
                                am.active
                                  ? 'og-bots__knowledge-badge--amended'
                                  : 'og-bots__knowledge-badge--amended-inactive',
                              )}
                              data-testid="skill-library-amendment-status"
                            >
                              {am.active ? 'Active' : 'Inactive'}
                            </span>
                            <span
                              className="og-bots__skill-amendment-updated"
                              data-testid="skill-library-amendment-updated"
                            >
                              Updated {new Date(am.updatedAt).toLocaleString()}
                            </span>
                          </div>
                          <div className="og-bots__skill-amendment-actions">
                            <Button
                              size="sm"
                              icon={Copy}
                              data-testid="skill-library-amendment-copy"
                              onClick={() => void handleCopyAmendment(am)}
                            >
                              Copy amendment
                            </Button>
                            <Button
                              size="sm"
                              variant="danger"
                              icon={Trash2}
                              disabled={degraded}
                              data-testid="skill-library-amendment-remove"
                              onClick={() => void handleRemoveAmendment(managedDetail.skill.name, am)}
                            >
                              Remove
                            </Button>
                          </div>
                        </div>
                        {am.summary && (
                          <p
                            className="og-bots__skill-amendment-summary selectable"
                            data-testid="skill-library-amendment-summary"
                          >
                            {am.summary}
                          </p>
                        )}
                        <div
                          className="og-bots__skill-amendment-content"
                          data-testid="skill-library-amendment-content"
                        >
                          <MarkdownView
                            source={am.content}
                            path=""
                            repoPath=""
                            onOpenFile={() => undefined}
                            copyCodeBlocks
                          />
                        </div>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </>
          ) : externalDetail ? (
            <>
              <div className="og-bots__skill-detail-meta-card">
                <div className="og-bots__skill-source-path mono" title={externalDetail.skill.folderPath}>
                  {externalDetail.skill.sourceLabel} / {externalDetail.skill.relativePath}
                </div>
                <label className="og-bots__skill-toggle-row">
                  <input
                    type="checkbox"
                    checked={externalDetail.skill.includeInAllBots}
                    disabled={
                      toggleBusy ||
                      degraded ||
                      (!externalDetail.skill.includeInAllBots &&
                        (!externalDetail.skill.sourceEnabled || externalDetail.skill.status !== 'valid'))
                    }
                    data-testid="skill-library-detail-include-all"
                    onChange={(e) =>
                      void handleToggleIncludeAll(
                        { source: 'external', id: externalDetail.skill.id },
                        e.target.checked,
                      )
                    }
                  />
                  <span>
                    <strong>Include in all bots</strong>
                  </span>
                </label>
                <div className="og-bots__skill-detail-counts" data-testid="skill-library-detail-counts">
                  <span>{externalDetail.skill.effectiveBotCount} included</span>
                  {externalDetail.skill.optedOutBotCount > 0 && (
                    <span> · {externalDetail.skill.optedOutBotCount} opted out</span>
                  )}
                </div>
                {toggleError && (
                  <div className="og-bots__skill-error" role="alert" data-testid="skill-library-include-all-error">
                    {toggleError}
                  </div>
                )}
              </div>

              <div className="og-bots__skill-trust-note" data-testid="skill-library-external-trust">
                <ShieldAlert className="og-btn__icon" aria-hidden />
                <span>{EXTERNAL_SKILL_TRUST_WARNING}</span>
              </div>

              {externalDetail.skill.status !== 'valid' && (
                <div className="og-bots__skill-error" role="alert" data-testid="skill-library-external-status-error">
                  <strong>{externalDetail.skill.status === 'missing' ? 'Missing on disk' : 'Invalid SKILL.md'}:</strong>{' '}
                  {externalDetail.skill.validationError ?? 'This external skill cannot be included in bots.'}
                </div>
              )}

              {externalDetail.skill.conflicts.length > 0 && (
                <div className="og-bots__skill-conflict-box" role="alert" data-testid="skill-library-detail-conflicts">
                  <AlertTriangle className="og-btn__icon" aria-hidden />
                  <div>
                    {externalDetail.skill.conflicts.map((c, idx) => (
                      <div key={idx}>{c.message}</div>
                    ))}
                  </div>
                </div>
              )}

              {externalDetail.skill.description && (
                <p className="og-bots__skill-detail-description selectable" data-testid="skill-library-detail-description">
                  {externalDetail.skill.description}
                </p>
              )}

              {externalDetail.files.length > 0 && (
                <section className="og-bots__skill-detail-attachments" data-testid="skill-library-external-files">
                  <div className="og-bots__skill-detail-section-label">
                    Bundle files ({externalDetail.files.length}
                    {externalDetail.scripts.length > 0 ? ` · ${externalDetail.scripts.length} runnable` : ''}
                    {externalDetail.skill.manifestTruncated ? ' · truncated' : ''})
                  </div>
                  <ul className="og-bots__skill-att-list og-bots__skill-detail-att-list">
                    {externalDetail.files.map((file) => (
                      <li
                        key={file.relativePath}
                        className={cx('og-bots__skill-att-chip', file.isScript && 'og-bots__skill-att-chip--script')}
                        data-testid="skill-library-external-file"
                      >
                        {file.isScript ? <Terminal className="og-btn__icon" aria-hidden /> : <Paperclip className="og-btn__icon" aria-hidden />}
                        <span className="og-bots__skill-att-name mono">{file.relativePath}</span>
                        {file.runtime && (
                          <span className="og-bots__skill-script-badge">{file.runtime}</span>
                        )}
                        {file.executable && <span className="og-bots__knowledge-badge">+x</span>}
                        <span className="og-bots__skill-att-size">{formatAttachmentBytes(file.sizeBytes)}</span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {externalDetail.content && (
                <div className="og-bots__skill-detail-content" data-testid="skill-library-detail-content">
                  <MarkdownView
                    source={externalDetail.content}
                    path=""
                    repoPath=""
                    onOpenFile={() => undefined}
                    copyCodeBlocks
                  />
                </div>
              )}
            </>
          ) : null}
        </div>
      </div>
    )
  }

  const sources = data?.sources ?? []

  return (
    <div className="og-bots__knowledge-view" data-testid="skill-library-view">
      <div className="og-bots__knowledge-header">
        <button
          type="button"
          className="og-bots__knowledge-back"
          data-testid="skill-library-back"
          onClick={onBack}
        >
          <ArrowLeft className="og-btn__icon" aria-hidden />
          <span>{backLabel}</span>
        </button>
        <div className="og-bots__knowledge-title-group">
          <BookMarked className="og-btn__icon" aria-hidden />
          <span className="og-bots__knowledge-title">Skill Library</span>
          <span className="og-bots__knowledge-count" data-testid="skill-library-count">
            {allCounts.all}
          </span>
        </div>
        <div className="og-bots__skill-detail-actions">
          <Button
            size="sm"
            icon={Globe}
            data-testid="skill-library-sources-btn"
            onClick={() => setMode({ view: 'sources' })}
          >
            Sources ({sources.length})
          </Button>
          <Button
            size="sm"
            variant="primary"
            icon={Plus}
            disabled={degraded}
            data-testid="skill-library-new"
            onClick={() => setMode({ view: 'edit', skillId: null, returnTo: 'list' })}
          >
            New skill
          </Button>
        </div>
      </div>

      {degraded && (
        <Banner tone="danger" icon={AlertTriangle} testId="skill-library-degraded-banner">
          {data?.degradedMessage ?? 'Bots database is degraded: external skills can be viewed read-only; mutations are blocked.'}
        </Banner>
      )}

      <div className="og-bots__knowledge-toolbar">
        <div className="og-bots__knowledge-search-wrap">
          <Search className="og-bots__knowledge-search-icon" aria-hidden />
          <input
            type="search"
            className="og-bots__knowledge-search"
            data-testid="skill-library-search"
            placeholder="Search Skill Library…"
            aria-label="Search Skill Library"
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
          />
          {searchText && (
            <button
              type="button"
              className="og-bots__knowledge-search-clear"
              aria-label="Clear search"
              onClick={() => setSearchText('')}
            >
              <X className="og-btn__icon" aria-hidden />
            </button>
          )}
        </div>
        <div className="og-bots__knowledge-chips" role="tablist" aria-label="Filter library skills">
          {(
            [
              { id: 'all', label: 'All', count: allCounts.all },
              { id: 'managed', label: 'Managed', count: allCounts.managed },
              { id: 'external', label: 'External', count: allCounts.external },
            ] as const
          ).map((chip) => (
            <button
              key={chip.id}
              type="button"
              role="tab"
              aria-selected={filter === chip.id}
              className={cx('og-bots__knowledge-chip', filter === chip.id && 'og-bots__knowledge-chip--active')}
              data-testid={`skill-library-filter-${chip.id}`}
              onClick={() => setFilter(chip.id)}
            >
              <span>{chip.label}</span>
              <span className="og-bots__knowledge-chip-count">{chip.count}</span>
            </button>
          ))}
        </div>
        {filter !== 'managed' && sources.length > 1 && (
          <select
            className="og-bots__skill-source-select"
            aria-label="Filter by external source"
            value={sourceFilter}
            onChange={(e) => setSourceFilter(e.target.value)}
            data-testid="skill-library-source-filter"
          >
            <option value="all">All sources</option>
            {sources.map((src) => (
              <option key={src.id} value={src.id}>
                {src.label}
              </option>
            ))}
          </select>
        )}
      </div>

      <div className="og-bots__knowledge-body">
        {!loaded && loadError ? (
          <EmptyState
            title="Could not load Skill Library"
            actions={
              <Button size="sm" onClick={() => void useBots.getState().loadSkillLibrary({ force: true })}>
                Retry
              </Button>
            }
          >
            {loadError}
          </EmptyState>
        ) : (!loaded && loading) || (searching && !searchData) ? (
          <EmptyState title="Loading Skill Library…" />
        ) : managedList.length === 0 && externalList.length === 0 ? (
          <EmptyState title={trimmedQuery ? 'No matching library skills' : 'Skill Library is empty'}>
            {trimmedQuery
              ? `No skills matched “${trimmedQuery}”.`
              : 'Create a reusable skill with New skill, copy one from a bot, or add an external skills folder in Sources.'}
          </EmptyState>
        ) : (
          <ul className="og-bots__knowledge-list" data-testid="skill-library-list">
            {managedList.map((skill: ProfileSkillSummary) => (
              <li
                key={`lib-${skill.id}`}
                className="og-bots__knowledge-item og-bots__knowledge-item--skill"
                data-testid="skill-library-item"
                data-skill-source="library"
                data-skill-id={String(skill.id)}
              >
                <button
                  type="button"
                  className="og-bots__knowledge-item-trigger"
                  data-testid="skill-library-open"
                  onClick={() => setMode({ view: 'detail', source: 'library', id: String(skill.id) })}
                >
                  <span className="og-bots__knowledge-icon" aria-hidden>
                    <Sparkles className="og-btn__icon" />
                  </span>
                  <span className="og-bots__knowledge-main">
                    <span className="og-bots__knowledge-meta">
                      <span className="og-bots__knowledge-badge og-bots__knowledge-badge--library">Library</span>
                      <span className="og-bots__knowledge-skill-name" data-testid="skill-library-item-name">
                        {skill.name}
                      </span>
                      {skill.includeInAllBots && (
                        <span className="og-bots__knowledge-badge og-bots__knowledge-badge--all-bots" data-testid="skill-library-badge-all-bots">
                          All bots
                        </span>
                      )}
                      {skill.effectiveBotCount > 0 && (
                        <span className="og-bots__knowledge-att-badge" data-testid="skill-library-bot-count">
                          {skill.effectiveBotCount} {skill.effectiveBotCount === 1 ? 'bot' : 'bots'}
                        </span>
                      )}
                      {skill.amendmentCount > 0 && (
                        <span
                          className="og-bots__knowledge-badge og-bots__knowledge-badge--amended"
                          data-testid="skill-library-amendment-count"
                        >
                          {skill.amendmentCount} {skill.amendmentCount === 1 ? 'amendment' : 'amendments'}
                        </span>
                      )}
                      {skill.attachmentCount > 0 && (
                        <span className="og-bots__knowledge-att-badge">
                          <Paperclip className="og-btn__icon" aria-hidden />
                          <span>{skill.attachmentCount}</span>
                        </span>
                      )}
                      {skill.conflicts.length > 0 && (
                        <span className="og-bots__knowledge-badge og-bots__knowledge-badge--warn" data-testid="skill-library-badge-conflict">
                          Conflict
                        </span>
                      )}
                    </span>
                    <span className="og-bots__knowledge-content">{skill.description}</span>
                  </span>
                </button>
              </li>
            ))}

            {externalList.map((ext: ExternalSkillSummary) => (
              <li
                key={`ext-${ext.id}`}
                className="og-bots__knowledge-item og-bots__knowledge-item--skill"
                data-testid="skill-library-item"
                data-skill-source="external"
                data-skill-id={ext.id}
              >
                <button
                  type="button"
                  className="og-bots__knowledge-item-trigger"
                  data-testid="skill-library-open"
                  onClick={() => setMode({ view: 'detail', source: 'external', id: ext.id })}
                >
                  <span className="og-bots__knowledge-icon" aria-hidden>
                    <Globe className="og-btn__icon" />
                  </span>
                  <span className="og-bots__knowledge-main">
                    <span className="og-bots__knowledge-meta">
                      <span className="og-bots__knowledge-badge og-bots__knowledge-badge--external">External</span>
                      <span className="og-bots__knowledge-skill-name" data-testid="skill-library-item-name">
                        {ext.name ?? ext.relativePath}
                      </span>
                      <span className="og-bots__knowledge-att-badge">{ext.sourceLabel}</span>
                      {ext.includeInAllBots && (
                        <span className="og-bots__knowledge-badge og-bots__knowledge-badge--all-bots" data-testid="skill-library-badge-all-bots">
                          All bots
                        </span>
                      )}
                      {ext.effectiveBotCount > 0 && (
                        <span className="og-bots__knowledge-att-badge">
                          {ext.effectiveBotCount} {ext.effectiveBotCount === 1 ? 'bot' : 'bots'}
                        </span>
                      )}
                      {ext.status === 'invalid' && (
                        <span className="og-bots__knowledge-badge og-bots__knowledge-badge--danger" data-testid="skill-library-badge-invalid">
                          Invalid
                        </span>
                      )}
                      {ext.status === 'missing' && (
                        <span className="og-bots__knowledge-badge og-bots__knowledge-badge--warn" data-testid="skill-library-badge-missing">
                          Missing
                        </span>
                      )}
                      {ext.conflicts.length > 0 && (
                        <span className="og-bots__knowledge-badge og-bots__knowledge-badge--warn" data-testid="skill-library-badge-conflict">
                          Conflict
                        </span>
                      )}
                    </span>
                    <span className="og-bots__knowledge-content">
                      {ext.status !== 'valid'
                        ? (ext.validationError ?? ext.relativePath)
                        : (ext.description ?? ext.relativePath)}
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
