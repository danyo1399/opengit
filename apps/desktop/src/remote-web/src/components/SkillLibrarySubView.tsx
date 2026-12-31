/**
 * Profile-level Skill Library subview for the Remote Web client
 * (FR-1..FR-3, FR-5, FR-13..FR-19, FR-22..FR-24, TR-13).
 *
 * Strictly browser-only & CSP-safe (zero inline styles, zero local filesystem path exposure).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  BookMarked,
  Copy,
  Download,
  Eye,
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
  normalizeSkillDescription,
  skillContentError,
  skillNameError,
  skillScriptRuntimeLabel,
  validateSkillDescription,
  type ProfileSkillAmendmentDetail,
  type ProfileSkillSummary,
  type SharedSkillSourceKind,
} from '@shared/bots'
import type {
  RemoteWebExternalSkillSourceRecord,
  RemoteWebExternalSkillSummary,
  RemoteWebLibraryAttachmentRecord,
  RemoteWebSkillLibraryDetailResponse,
  RemoteWebSkillLibraryListResponse,
  RemoteWebUploadedAttachment,
} from '@shared/remoteWeb'
import { cx } from '@renderer/util/cx'
import { remoteApi, remoteErrorMessage } from '../api'
import { useRemoteBots } from '../store'
import { ConfirmDialog, ImageLightbox } from './Dialogs'
import type { RemoteImagePreviewItem } from './TranscriptView'
import { MarkdownContent } from './MarkdownContent'

const SEARCH_DEBOUNCE_MS = 180

type LibraryFilter = 'all' | 'managed' | 'external'
type LibraryMode =
  | { view: 'list' }
  | { view: 'sources' }
  | { view: 'detail'; source: SharedSkillSourceKind; id: string }
  | { view: 'edit'; skillId: number | null; returnTo: 'list' | 'detail' }

interface LocalConfirm {
  title: string
  description: string
  confirmLabel: string
  danger?: boolean
  onConfirm: () => Promise<void> | void
}

function LibrarySkillEditorForm({
  skill,
  existingAttachments,
  onCancel,
  onSaved,
}: {
  skill: ProfileSkillSummary | null
  existingAttachments: readonly RemoteWebLibraryAttachmentRecord[]
  onCancel: () => void
  onSaved: (saved: ProfileSkillSummary, affectedBotNames: string[]) => void
}) {
  const saveLibrarySkill = useRemoteBots((state) => state.saveLibrarySkill)
  const [name, setName] = useState(skill?.name ?? '')
  const [description, setDescription] = useState(skill?.description ?? '')
  const [content, setContent] = useState(skill?.content ?? '')
  const [includeInAllBots, setIncludeInAllBots] = useState(skill?.includeInAllBots ?? false)
  const [removedAttachmentIds, setRemovedAttachmentIds] = useState<string[]>([])
  const [uploadedFiles, setUploadedFiles] = useState<RemoteWebUploadedAttachment[]>([])
  const [uploading, setUploading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const uploadedRef = useRef<RemoteWebUploadedAttachment[]>([])
  uploadedRef.current = uploadedFiles

  useEffect(
    () => () => {
      for (const file of uploadedRef.current) {
        void remoteApi.deleteUploadedLibrarySkillAttachment(file.uploadId).catch(() => undefined)
      }
    },
    [],
  )

  const visibleExisting = useMemo(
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
    setUploading(true)
    setError(null)
    try {
      const next: RemoteWebUploadedAttachment[] = []
      for (const file of files) {
        const uploaded = await remoteApi.uploadLibrarySkillAttachment(file)
        next.push(uploaded)
      }
      setUploadedFiles((prev) => [...prev, ...next])
    } catch (cause) {
      setError(remoteErrorMessage(cause))
    } finally {
      setUploading(false)
    }
  }

  const removeUploaded = (uploadId: string) => {
    setUploadedFiles((prev) => prev.filter((item) => item.uploadId !== uploadId))
    void remoteApi.deleteUploadedLibrarySkillAttachment(uploadId).catch(() => undefined)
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
      const uploadIds = uploadedFiles.map((file) => file.uploadId)
      const res = await saveLibrarySkill({
        ...(skill ? { id: skill.id } : {}),
        name: name.trim(),
        description: descResult.description,
        content: content.trim(),
        includeInAllBots,
        ...(uploadIds.length > 0 ? { addUploadIds: uploadIds } : {}),
        ...(removedAttachmentIds.length > 0 ? { removeAttachmentIds: removedAttachmentIds } : {}),
      })
      uploadedRef.current = []
      setUploadedFiles([])
      onSaved(res.skill, res.affectedBotNames)
    } catch (cause) {
      setError(remoteErrorMessage(cause))
    } finally {
      setSaving(false)
    }
  }

  return (
    <form className="rw-skill-editor" data-testid="skill-library-editor" onSubmit={(e) => void handleSubmit(e)}>
      <div className="rw-skill-editor__title">
        {skill ? `Edit library skill: ${skill.name}` : 'New library skill'}
      </div>

      <label className="rw-field">
        <span className="rw-field__label">Name</span>
        <input
          type="text"
          className="rw-input"
          data-testid="skill-library-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="e.g. code-review-checklist"
          maxLength={64}
          autoFocus
          disabled={saving}
        />
        <span className="rw-field__hint">Lowercase letters, digits, and single hyphens (≤64 chars).</span>
      </label>

      <label className="rw-field">
        <span className="rw-field__label-row">
          <span className="rw-field__label">Description</span>
          <span
            className={cx('rw-field__counter', descriptionOverLimit && 'rw-field__counter--over')}
            data-testid="skill-library-description-count"
          >
            {descriptionLength} / {BOT_SKILL_DESCRIPTION_MAX_CHARS}
          </span>
        </span>
        <input
          type="text"
          className={cx('rw-input', descriptionOverLimit && 'rw-input--invalid')}
          data-testid="skill-library-description"
          aria-invalid={descriptionOverLimit || undefined}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="Concise summary shown in AGENTS.md (when to use this skill)"
          disabled={saving}
        />
        {descriptionOverLimit ? (
          <span className="rw-field__warning" role="alert" data-testid="skill-library-description-warning">
            {legacyDescriptionOverLimit
              ? `Existing description exceeds ${BOT_SKILL_DESCRIPTION_MAX_CHARS} characters (${descriptionLength}/${BOT_SKILL_DESCRIPTION_MAX_CHARS}). Shorten it to ${BOT_SKILL_DESCRIPTION_MAX_CHARS} characters or fewer to save.`
              : `Description must be ${BOT_SKILL_DESCRIPTION_MAX_CHARS} characters or fewer (${descriptionLength}/${BOT_SKILL_DESCRIPTION_MAX_CHARS}).`}
          </span>
        ) : (
          <span className="rw-field__hint">
            Single-line summary shown verbatim in AGENTS.md (≤{BOT_SKILL_DESCRIPTION_MAX_CHARS} chars).
          </span>
        )}
      </label>

      <label className="rw-skill-toggle-row">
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

      <label className="rw-field">
        <span className="rw-field__label">Instructions (Markdown)</span>
        <textarea
          className="rw-textarea"
          data-testid="skill-library-content"
          rows={8}
          value={content}
          onChange={(e) => setContent(e.target.value)}
          placeholder="Step-by-step instructions, checklists, examples, or script notes…"
          disabled={saving}
        />
      </label>

      <div className="rw-field">
        <div className="rw-skill-editor__att-head">
          <span className="rw-field__label">Profile attachments</span>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            data-testid="skill-library-file-input"
            onChange={(e) => void handleFileChange(e)}
          />
          <button
            type="button"
            className="rw-btn rw-btn--sm"
            disabled={saving || uploading}
            data-testid="skill-library-attach"
            onClick={() => fileInputRef.current?.click()}
          >
            <Paperclip className="rw-icon" aria-hidden />
            <span>{uploading ? 'Uploading…' : 'Attach files'}</span>
          </button>
        </div>

        <span className="rw-field__hint">
          Supported scripts ({BOT_SKILL_SCRIPT_EXTENSIONS.join(', ')}) run via <code>run_skill_script</code>.
        </span>

        {(visibleExisting.length > 0 || uploadedFiles.length > 0) && (
          <ul className="rw-skill-att-list" data-testid="skill-library-attachments">
            {visibleExisting.map((att) => {
              const scriptRuntime = detectSkillScriptRuntime(att.originalName)
              return (
                <li key={att.id} className="rw-chip" data-testid="skill-library-attachment-item">
                  {scriptRuntime ? <Terminal className="rw-icon" aria-hidden /> : <Paperclip className="rw-icon" aria-hidden />}
                  <span className="rw-chip__name">{att.originalName}</span>
                  {scriptRuntime && (
                    <span className="rw-pill rw-pill--skill">Script · {skillScriptRuntimeLabel(scriptRuntime)}</span>
                  )}
                  <span className="rw-chip__meta">{formatAttachmentBytes(att.sizeBytes)}</span>
                  <button
                    type="button"
                    className="rw-chip__remove"
                    aria-label={`Remove ${att.originalName}`}
                    disabled={saving}
                    data-testid="skill-library-attachment-remove"
                    onClick={() => setRemovedAttachmentIds((prev) => [...prev, att.id])}
                  >
                    <X className="rw-icon-xs" aria-hidden />
                  </button>
                </li>
              )
            })}
            {uploadedFiles.map((file) => {
              const scriptRuntime = detectSkillScriptRuntime(file.name)
              return (
                <li key={file.uploadId} className="rw-chip rw-chip--pending" data-testid="skill-library-attachment-pending">
                  {scriptRuntime ? <Terminal className="rw-icon" aria-hidden /> : <Paperclip className="rw-icon" aria-hidden />}
                  <span className="rw-chip__name">{file.name}</span>
                  {scriptRuntime && (
                    <span className="rw-pill rw-pill--skill">Script · {skillScriptRuntimeLabel(scriptRuntime)}</span>
                  )}
                  <span className="rw-chip__meta">{formatAttachmentBytes(file.sizeBytes)}</span>
                  <button
                    type="button"
                    className="rw-chip__remove"
                    aria-label={`Remove ${file.name}`}
                    disabled={saving}
                    onClick={() => removeUploaded(file.uploadId)}
                  >
                    <X className="rw-icon-xs" aria-hidden />
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </div>

      {error && (
        <div className="rw-form-error" role="alert" data-testid="skill-library-error">
          {error}
        </div>
      )}

      <div className="rw-dialog__actions">
        <button type="button" className="rw-btn" disabled={saving} data-testid="skill-library-cancel" onClick={onCancel}>
          Cancel
        </button>
        <button
          type="submit"
          className="rw-btn rw-btn--primary"
          disabled={saving || uploading}
          data-testid="skill-library-save"
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
    </form>
  )
}

export function SkillLibrarySubView({ onBack }: { onBack: () => void }) {
  const data = useRemoteBots((state) => state.skillLibrary)
  const loaded = useRemoteBots((state) => state.skillLibraryLoaded)
  const loading = useRemoteBots((state) => state.skillLibraryLoading)
  const loadError = useRemoteBots((state) => state.skillLibraryError)
  const revision = useRemoteBots((state) => state.skillLibraryRevision)
  const selectedRef = useRemoteBots((state) => state.skillLibrarySelectedRef)
  const degradedGlobal = useRemoteBots((state) => Boolean(state.degraded))
  const {
    loadSkillLibrary,
    setLibrarySkillIncludeInAllBots,
    deleteLibrarySkill,
    removeBotSkillAmendment,
    setExternalSkillSourceEnabled,
    removeExternalSkillSource,
    rescanExternalSkillSources,
    pushToast,
  } = useRemoteBots.getState()

  const degraded = degradedGlobal || Boolean(data?.degraded)

  const [filter, setFilter] = useState<LibraryFilter>('all')
  const [sourceFilter, setSourceFilter] = useState<string>('all')
  const [searchText, setSearchText] = useState('')
  const [searchData, setSearchData] = useState<RemoteWebSkillLibraryListResponse | null>(null)
  const [searching, setSearching] = useState(false)
  const [mode, setMode] = useState<LibraryMode>(() =>
    selectedRef ? { view: 'detail', source: selectedRef.source, id: selectedRef.id } : { view: 'list' },
  )
  const [detail, setDetail] = useState<RemoteWebSkillLibraryDetailResponse | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [actionBusy, setActionBusy] = useState(false)
  const [confirmState, setConfirmState] = useState<LocalConfirm | null>(null)
  const [lightboxItems, setLightboxItems] = useState<RemoteImagePreviewItem[]>([])
  const [lightboxIndex, setLightboxIndex] = useState(0)
  const detailSeqRef = useRef(0)

  useEffect(() => {
    void loadSkillLibrary({ force: true })
  }, [loadSkillLibrary])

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

  const fetchDetail = useCallback(async (source: SharedSkillSourceKind, id: string) => {
    const seq = ++detailSeqRef.current
    setDetailLoading(true)
    setActionError(null)
    try {
      const res = await remoteApi.getLibrarySkillDetail({ source, id })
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
      void fetchDetail(mode.source, mode.id)
    } else if (mode.view === 'edit' && mode.skillId !== null) {
      void fetchDetail('library', String(mode.skillId))
    } else {
      detailSeqRef.current += 1
      setDetailLoading(false)
    }
  }, [mode, revision, fetchDetail])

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
      void remoteApi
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
  const managedList = useMemo(() => (filter === 'external' ? [] : (activeData?.managed ?? [])), [activeData, filter])
  const externalList = useMemo(() => {
    if (filter === 'managed') return []
    const rows = activeData?.external ?? []
    return sourceFilter === 'all' ? rows : rows.filter((e) => e.sourceId === sourceFilter)
  }, [activeData, filter, sourceFilter])

  const allCounts = useMemo(() => {
    const m = data?.managed.length ?? 0
    const e = data?.external.length ?? 0
    return { all: m + e, managed: m, external: e }
  }, [data])

  const executeToggleIncludeAll = async (ref: { source: SharedSkillSourceKind; id: string }, next: boolean) => {
    setActionError(null)
    setActionBusy(true)
    try {
      const res = await setLibrarySkillIncludeInAllBots(ref, next)
      if (mode.view === 'detail') await fetchDetail(mode.source, mode.id)
      pushToast(
        'info',
        next ? 'Included in all bots' : 'Disabled Include in all bots',
        res.affectedBotNames.length > 0 ? `Updated ${res.affectedBotNames.join(', ')}.` : 'No bots changed.',
      )
    } catch (cause) {
      setActionError(remoteErrorMessage(cause))
    } finally {
      setActionBusy(false)
    }
  }

  const handleToggleIncludeAll = (ref: { source: SharedSkillSourceKind; id: string }, next: boolean) => {
    if (ref.source === 'external' && next) {
      setConfirmState({
        title: 'Include external skill in all bots?',
        description: EXTERNAL_SKILL_TRUST_WARNING,
        confirmLabel: 'Include in all bots',
        onConfirm: async () => {
          await executeToggleIncludeAll(ref, true)
        },
      })
      return
    }
    void executeToggleIncludeAll(ref, next)
  }

  const requestDeleteManaged = async (skill: ProfileSkillSummary) => {
    const impact = await remoteApi.getLibrarySkillDeleteImpact(skill.id).catch(() => null)
    const count = impact?.effectiveBotCount ?? skill.effectiveBotCount
    const names =
      impact && impact.effectiveBots.length > 0 ? ` (${impact.effectiveBots.map((b) => b.name).join(', ')})` : ''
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
        ? `This skill is currently included in ${count} ${count === 1 ? 'bot' : 'bots'}${names}. Deleting it will permanently remove the library skill and its profile attachments, detach it from all included bots, and refresh their AGENTS.md. Existing bot-local copies will not be affected.`
        : 'This will permanently delete the library skill and its profile attachments. Existing bot-local copies will not be affected.'
    setConfirmState({
      title: `Delete library skill "${skill.name}"?`,
      description: `${baseDescription}${templateWarning}`,
      confirmLabel: 'Delete library skill',
      danger: true,
      onConfirm: async () => {
        try {
          const res = await deleteLibrarySkill(skill.id)
          setMode({ view: 'list' })
          setDetail(null)
          pushToast(
            'info',
            `Deleted "${skill.name}"`,
            res.detachedBotNames.length > 0
              ? `Detached from ${res.detachedBotNames.join(', ')}.`
              : 'Removed from Skill Library.',
          )
        } catch (cause) {
          pushToast('error', `Could not delete "${skill.name}"`, remoteErrorMessage(cause))
          throw cause
        }
      },
    })
  }

  const handleCopyAmendment = async (amendment: ProfileSkillAmendmentDetail) => {
    try {
      await navigator.clipboard.writeText(amendment.content)
      pushToast('info', `Copied ${amendment.botName}’s amendment`, 'Paste it into the shared skill editor if integrating upstream.')
    } catch (cause) {
      pushToast('error', 'Could not copy amendment', remoteErrorMessage(cause))
    }
  }

  const requestRemoveAmendment = (skillName: string, amendment: ProfileSkillAmendmentDetail) => {
    setConfirmState({
      title: `Remove ${amendment.botName}’s amendment?`,
      description: `This permanently deletes ${amendment.botName}’s bot-specific amendment on "${skillName}". The shared Skill Library skill and ${amendment.botName}’s inclusion remain unchanged.`,
      confirmLabel: 'Remove amendment',
      danger: true,
      onConfirm: async () => {
        try {
          await removeBotSkillAmendment(amendment.botId, amendment.profileSkillId)
          if (mode.view === 'detail') await fetchDetail(mode.source, mode.id)
          pushToast('info', `Removed ${amendment.botName}’s amendment`, `"${skillName}" was left unchanged.`)
        } catch (cause) {
          pushToast('error', 'Could not remove amendment', remoteErrorMessage(cause))
          throw cause
        }
      },
    })
  }

  const handleRescan = async (sourceId?: string) => {
    setActionBusy(true)
    setActionError(null)
    try {
      const res = await rescanExternalSkillSources(sourceId)
      if (mode.view === 'detail') await fetchDetail(mode.source, mode.id)
      pushToast(
        'info',
        'External sources rescanned',
        `Scanned ${res.sourcesScanned} ${res.sourcesScanned === 1 ? 'source' : 'sources'} (+${res.added} added, ${res.updated} updated, ${res.missing} missing).`,
      )
    } catch (cause) {
      setActionError(remoteErrorMessage(cause))
    } finally {
      setActionBusy(false)
    }
  }

  const handleToggleSource = async (src: RemoteWebExternalSkillSourceRecord) => {
    setActionBusy(true)
    setActionError(null)
    try {
      await setExternalSkillSourceEnabled(src.id, !src.enabled)
    } catch (cause) {
      setActionError(remoteErrorMessage(cause))
    } finally {
      setActionBusy(false)
    }
  }

  const requestRemoveSource = (src: RemoteWebExternalSkillSourceRecord) => {
    setConfirmState({
      title: `Remove external source "${src.label}"?`,
      description:
        'Removing this source detaches its skills from OpenGit and removes its inclusion links. Files on disk will NOT be modified or deleted.',
      confirmLabel: 'Remove source',
      danger: true,
      onConfirm: async () => {
        try {
          await removeExternalSkillSource(src.id)
        } catch (cause) {
          pushToast('error', `Could not remove source "${src.label}"`, remoteErrorMessage(cause))
          throw cause
        }
      },
    })
  }

  const sources = data?.sources ?? []

  return (
    <section className="rw-subview" data-testid="skill-library-view">
      {mode.view === 'sources' ? (
        <>
          <div className="rw-subview__head" data-testid="skill-sources-header">
            <button
              type="button"
              className="rw-btn rw-btn--ghost rw-btn--sm"
              data-testid="skill-sources-back"
              onClick={() => setMode({ view: 'list' })}
            >
              <ArrowLeft className="rw-icon" aria-hidden />
              <span>Library</span>
            </button>
            <div className="rw-subview__meta">
              <Globe className="rw-icon" aria-hidden />
              <span>External Sources</span>
            </div>
            <button
              type="button"
              className="rw-btn rw-btn--sm"
              disabled={actionBusy || degraded}
              data-testid="skill-sources-rescan-all"
              onClick={() => void handleRescan()}
            >
              <RefreshCw className="rw-icon" aria-hidden />
              <span>Rescan</span>
            </button>
          </div>
          <div className="rw-subview__body" data-testid="skill-sources-view">
            <div className="rw-skill-trust-note" data-testid="skill-sources-trust-warning">
              <ShieldAlert className="rw-icon" aria-hidden />
              <span>{EXTERNAL_SKILL_TRUST_WARNING}</span>
            </div>
            <p className="rw-field__hint">
              Add new local folders from the Desktop app. Existing sources can be rescanned, enabled/disabled, or removed here.
            </p>
            {actionError && (
              <div className="rw-form-error" role="alert" data-testid="skill-sources-error">
                {actionError}
              </div>
            )}
            {sources.length === 0 ? (
              <div className="rw-empty">
                <strong>No external skill sources configured</strong>
                <p>Add a read-only Agent Skills folder (such as ~/.agents/skills) in OpenGit Desktop.</p>
              </div>
            ) : (
              <ul className="rw-knowledge-list" data-testid="skill-sources-list">
                {sources.map((src) => (
                  <li key={src.id} className="rw-knowledge-item" data-testid="skill-source-item" data-source-id={src.id}>
                    <div className="rw-knowledge-item__main">
                      <div className="rw-knowledge-item__meta">
                        <strong className="rw-knowledge-item__name">{src.label}</strong>
                        {src.isDefault && <span className="rw-pill">Default</span>}
                        <span className="rw-pill">
                          {src.validCount} valid
                          {src.invalidCount > 0 ? ` · ${src.invalidCount} invalid` : ''}
                          {src.missingCount > 0 ? ` · ${src.missingCount} missing` : ''}
                        </span>
                        {!src.enabled && <span className="rw-pill rw-pill--warn">Disabled</span>}
                      </div>
                      <div className="rw-field__hint">{src.displayLocation}</div>
                      {src.lastError && <div className="rw-form-error">{src.lastError}</div>}
                    </div>
                    <div className="rw-knowledge-item__actions">
                      <button
                        type="button"
                        className="rw-btn rw-btn--sm"
                        disabled={actionBusy || degraded}
                        data-testid="skill-source-toggle"
                        onClick={() => void handleToggleSource(src)}
                      >
                        {src.enabled ? 'Disable' : 'Enable'}
                      </button>
                      <button
                        type="button"
                        className="rw-icon-btn"
                        aria-label={`Rescan ${src.label}`}
                        disabled={actionBusy || degraded || !src.enabled}
                        data-testid="skill-source-rescan"
                        onClick={() => void handleRescan(src.id)}
                      >
                        <RefreshCw className="rw-icon" aria-hidden />
                      </button>
                      <button
                        type="button"
                        className="rw-icon-btn rw-icon-btn--danger"
                        aria-label={`Remove ${src.label}`}
                        disabled={actionBusy || degraded}
                        data-testid="skill-source-remove"
                        onClick={() => requestRemoveSource(src)}
                      >
                        <Trash2 className="rw-icon" aria-hidden />
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      ) : mode.view === 'edit' ? (
        <>
          <div className="rw-subview__head">
            <button
              type="button"
              className="rw-btn rw-btn--ghost rw-btn--sm"
              onClick={() =>
                setMode(
                  mode.returnTo === 'detail' && mode.skillId !== null
                    ? { view: 'detail', source: 'library', id: String(mode.skillId) }
                    : { view: 'list' },
                )
              }
            >
              <ArrowLeft className="rw-icon" aria-hidden />
              <span>Back</span>
            </button>
            <div className="rw-subview__meta">
              <BookMarked className="rw-icon" aria-hidden />
              <span>Skill Library</span>
            </div>
          </div>
          <div className="rw-subview__body">
            <LibrarySkillEditorForm
              key={mode.skillId ? `lib-edit-${mode.skillId}` : 'lib-new'}
              skill={
                mode.skillId !== null && detail?.source === 'library' && detail.skill.id === mode.skillId
                  ? detail.skill
                  : mode.skillId !== null
                    ? (data?.managed.find((s) => s.id === mode.skillId) ?? null)
                    : null
              }
              existingAttachments={
                mode.skillId !== null && detail?.source === 'library' && detail.skill.id === mode.skillId
                  ? detail.attachments
                  : []
              }
              onCancel={() =>
                setMode(
                  mode.returnTo === 'detail' && mode.skillId !== null
                    ? { view: 'detail', source: 'library', id: String(mode.skillId) }
                    : { view: 'list' },
                )
              }
              onSaved={(saved, affectedBotNames) => {
                setMode({ view: 'detail', source: 'library', id: String(saved.id) })
                void fetchDetail('library', String(saved.id))
                pushToast(
                  'info',
                  mode.skillId ? `Updated "${saved.name}"` : `Created "${saved.name}"`,
                  affectedBotNames.length > 0
                    ? `Refreshed ${affectedBotNames.join(', ')}.`
                    : 'Saved to Skill Library.',
                )
              }}
            />
          </div>
        </>
      ) : mode.view === 'detail' ? (
        <>
          <div className="rw-subview__head" data-testid="skill-library-detail-header">
            <button
              type="button"
              className="rw-btn rw-btn--ghost rw-btn--sm"
              data-testid="skill-library-detail-back"
              onClick={() => {
                setMode({ view: 'list' })
                setDetail(null)
              }}
            >
              <ArrowLeft className="rw-icon" aria-hidden />
              <span>Library</span>
            </button>
            <div className="rw-subview__meta">
              <span
                className={cx('rw-pill', detail?.source === 'external' ? 'rw-pill--external' : 'rw-pill--library')}
              >
                {detail?.source === 'external' ? 'External' : 'Library'}
              </span>
              <span className="rw-knowledge-item__name" data-testid="skill-library-detail-name">
                {detail?.source === 'library'
                  ? detail.skill.name
                  : detail?.source === 'external'
                    ? (detail.skill.name ?? detail.skill.relativePath)
                    : 'Skill'}
              </span>
            </div>
            <div className="rw-knowledge-item__actions">
              {detail?.source === 'library' && (
                <>
                  <button
                    type="button"
                    className="rw-btn rw-btn--sm"
                    disabled={degraded}
                    data-testid="skill-library-detail-edit"
                    onClick={() => setMode({ view: 'edit', skillId: detail.skill.id, returnTo: 'detail' })}
                  >
                    <Pencil className="rw-icon" aria-hidden />
                    <span>Edit</span>
                  </button>
                  <button
                    type="button"
                    className="rw-icon-btn rw-icon-btn--danger"
                    aria-label="Delete library skill"
                    disabled={degraded}
                    data-testid="skill-library-detail-delete"
                    onClick={() => void requestDeleteManaged(detail.skill)}
                  >
                    <Trash2 className="rw-icon" aria-hidden />
                  </button>
                </>
              )}
              {detail?.source === 'external' && (
                <button
                  type="button"
                  className="rw-btn rw-btn--sm"
                  disabled={degraded || actionBusy}
                  data-testid="skill-library-detail-rescan"
                  onClick={() => void handleRescan(detail.skill.sourceId)}
                >
                  <RefreshCw className="rw-icon" aria-hidden />
                  <span>Rescan</span>
                </button>
              )}
            </div>
          </div>

          <div className="rw-subview__body rw-skill-detail" data-testid="skill-library-detail">
            {detailLoading && !detail ? (
              <div className="rw-empty">Loading skill…</div>
            ) : !detail ? (
              <div className="rw-empty">Skill not found.</div>
            ) : detail.source === 'library' ? (
              <>
                <p className="rw-skill-detail__desc selectable" data-testid="skill-library-detail-description">
                  {detail.skill.description}
                </p>

                <div className="rw-skill-detail__card">
                  <label className="rw-skill-toggle-row">
                    <input
                      type="checkbox"
                      checked={detail.skill.includeInAllBots}
                      disabled={degraded || actionBusy}
                      data-testid="skill-library-detail-include-all"
                      onChange={(e) =>
                        handleToggleIncludeAll({ source: 'library', id: String(detail.skill.id) }, e.target.checked)
                      }
                    />
                    <span>
                      <strong>Include in all bots</strong> (applies to existing and future bots unless opted out)
                    </span>
                  </label>
                  <div className="rw-skill-detail__counts" data-testid="skill-library-detail-counts">
                    <span>
                      Included in {detail.skill.effectiveBotCount}{' '}
                      {detail.skill.effectiveBotCount === 1 ? 'bot' : 'bots'}
                    </span>
                    <span>Opted out: {detail.skill.optedOutBotCount}</span>
                    {detail.amendments.length > 0 && <span>Amendments: {detail.amendments.length}</span>}
                  </div>
                  {actionError && (
                    <div className="rw-form-error" role="alert" data-testid="skill-library-include-all-error">
                      {actionError}
                    </div>
                  )}
                </div>

                {detail.skill.conflicts.length > 0 && (
                  <div className="rw-skill-conflict-box" role="alert" data-testid="skill-library-detail-conflicts">
                    <strong>Conflicts detected</strong>
                    <ul>
                      {detail.skill.conflicts.map((c, idx) => (
                        <li key={idx}>{c.message}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {detail.attachments.length > 0 && (
                  <section className="rw-skill-detail__section" data-testid="skill-library-detail-attachments">
                    <div className="rw-field__label">Attachments ({detail.attachments.length})</div>
                    <ul className="rw-skill-att-list">
                      {detail.attachments.map((att) => {
                        const scriptRuntime = detectSkillScriptRuntime(att.originalName)
                        return (
                          <li key={att.id} className="rw-chip" data-testid="skill-library-detail-attachment">
                            {scriptRuntime ? (
                              <Terminal className="rw-icon" aria-hidden />
                            ) : (
                              <Paperclip className="rw-icon" aria-hidden />
                            )}
                            <span className="rw-chip__name">{att.originalName}</span>
                            {scriptRuntime && (
                              <span className="rw-pill rw-pill--skill">
                                Script · {skillScriptRuntimeLabel(scriptRuntime)}
                              </span>
                            )}
                            <span className="rw-chip__meta">{formatAttachmentBytes(att.sizeBytes)}</span>
                            {att.kind === 'image' && (
                              <button
                                type="button"
                                className="rw-icon-btn"
                                aria-label={`Preview ${att.originalName}`}
                                data-testid="skill-library-detail-attachment-preview"
                                onClick={() => {
                                  const imgs: RemoteImagePreviewItem[] = detail.attachments
                                    .filter((a) => a.kind === 'image')
                                    .map((a) => ({
                                      key: a.id,
                                      name: a.originalName,
                                      src: `/api/skill-library/attachments/${encodeURIComponent(a.id)}/content`,
                                      downloadUrl: `/api/skill-library/attachments/${encodeURIComponent(a.id)}/content?download=1`,
                                    }))
                                  const idx = imgs.findIndex((i) => i.key === att.id)
                                  setLightboxItems(imgs)
                                  setLightboxIndex(idx >= 0 ? idx : 0)
                                }}
                              >
                                <Eye className="rw-icon-xs" aria-hidden />
                              </button>
                            )}
                            <a
                              className="rw-icon-btn"
                              href={`/api/skill-library/attachments/${encodeURIComponent(att.id)}/content?download=1`}
                              download={att.originalName}
                              aria-label={`Download ${att.originalName}`}
                            >
                              <Download className="rw-icon-xs" aria-hidden />
                            </a>
                          </li>
                        )
                      })}
                    </ul>
                  </section>
                )}

                <div className="rw-skill-detail__content" data-testid="skill-library-detail-content">
                  <MarkdownContent source={detail.skill.content} />
                </div>

                {detail.amendments.length > 0 && (
                  <section
                    className="rw-skill-amendments"
                    aria-label="Bot amendments"
                    data-testid="skill-library-detail-amendments"
                  >
                    <div className="rw-field__label" data-testid="skill-library-amendments-heading">
                      Bot amendments ({detail.amendments.length})
                    </div>
                    <ul className="rw-skill-amendments__list">
                      {detail.amendments.map((am) => (
                        <li
                          key={am.botId}
                          className="rw-skill-amendment-card"
                          data-testid="skill-library-amendment-item"
                          data-bot-id={am.botId}
                          data-active={am.active ? 'true' : 'false'}
                        >
                          <div className="rw-skill-amendment-card__head">
                            <div className="rw-skill-amendment-card__meta">
                              <strong
                                className="rw-skill-amendment-card__bot"
                                data-testid="skill-library-amendment-bot-name"
                              >
                                {am.botName}
                              </strong>
                              <span
                                className={cx('rw-pill', am.active ? 'rw-pill--amended' : 'rw-pill--amended-inactive')}
                                data-testid="skill-library-amendment-status"
                              >
                                {am.active ? 'Active' : 'Inactive'}
                              </span>
                              <span className="rw-chip__meta" data-testid="skill-library-amendment-updated">
                                Updated {new Date(am.updatedAt).toLocaleString()}
                              </span>
                            </div>
                            <div className="rw-knowledge-item__actions">
                              <button
                                type="button"
                                className="rw-btn rw-btn--sm"
                                data-testid="skill-library-amendment-copy"
                                onClick={() => void handleCopyAmendment(am)}
                              >
                                <Copy className="rw-icon" aria-hidden />
                                <span>Copy amendment</span>
                              </button>
                              <button
                                type="button"
                                className="rw-btn rw-btn--danger rw-btn--sm"
                                disabled={degraded}
                                data-testid="skill-library-amendment-remove"
                                onClick={() => requestRemoveAmendment(detail.skill.name, am)}
                              >
                                <Trash2 className="rw-icon" aria-hidden />
                                <span>Remove</span>
                              </button>
                            </div>
                          </div>
                          {am.summary && (
                            <p
                              className="rw-skill-amendment-card__summary selectable"
                              data-testid="skill-library-amendment-summary"
                            >
                              {am.summary}
                            </p>
                          )}
                          <div
                            className="rw-skill-amendment-card__content"
                            data-testid="skill-library-amendment-content"
                          >
                            <MarkdownContent source={am.content} />
                          </div>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}
              </>
            ) : (
              <>
                <div className="rw-skill-trust-note" data-testid="skill-library-external-trust-warning">
                  <ShieldAlert className="rw-icon" aria-hidden />
                  <span>{EXTERNAL_SKILL_TRUST_WARNING}</span>
                </div>

                <div className="rw-skill-detail__card">
                  <div className="rw-skill-detail__counts">
                    <span>Source: {detail.sourceInfo.label}</span>
                    <span>Location: {detail.sourceInfo.displayLocation}</span>
                    <span>Folder: {detail.skill.relativePath}</span>
                    <span>Read-only external bundle</span>
                  </div>
                  {(detail.skill.status === 'valid' || detail.skill.includeInAllBots) && (
                    <label className="rw-skill-toggle-row">
                      <input
                        type="checkbox"
                        checked={detail.skill.includeInAllBots}
                        disabled={
                          degraded ||
                          actionBusy ||
                          (!detail.skill.includeInAllBots &&
                            (!detail.skill.sourceEnabled || detail.skill.status !== 'valid'))
                        }
                        data-testid="skill-library-detail-include-all"
                        onChange={(e) =>
                          handleToggleIncludeAll({ source: 'external', id: detail.skill.id }, e.target.checked)
                        }
                      />
                      <span>
                        <strong>Include in all bots</strong> (applies to existing and future bots unless opted out)
                      </span>
                    </label>
                  )}
                  <div className="rw-skill-detail__counts" data-testid="skill-library-detail-counts">
                    <span>
                      Included in {detail.skill.effectiveBotCount}{' '}
                      {detail.skill.effectiveBotCount === 1 ? 'bot' : 'bots'}
                    </span>
                    <span>Opted out: {detail.skill.optedOutBotCount}</span>
                  </div>
                  {actionError && (
                    <div className="rw-form-error" role="alert" data-testid="skill-library-include-all-error">
                      {actionError}
                    </div>
                  )}
                </div>

                {detail.skill.status !== 'valid' && (
                  <div className="rw-form-error" role="alert" data-testid="skill-library-external-error">
                    <strong>{detail.skill.status === 'missing' ? 'Bundle missing' : 'Invalid external skill'}:</strong>{' '}
                    {detail.skill.validationError ?? 'SKILL.md could not be parsed.'}
                  </div>
                )}

                {detail.skill.conflicts.length > 0 && (
                  <div className="rw-skill-conflict-box" role="alert" data-testid="skill-library-detail-conflicts">
                    <strong>Conflicts detected</strong>
                    <ul>
                      {detail.skill.conflicts.map((c, idx) => (
                        <li key={idx}>{c.message}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {detail.skill.description && (
                  <p className="rw-skill-detail__desc selectable" data-testid="skill-library-detail-description">
                    {detail.skill.description}
                  </p>
                )}

                {detail.files.length > 0 && (
                  <section className="rw-skill-detail__section" data-testid="skill-library-external-files">
                    <div className="rw-field__label">
                      Bundle files ({detail.files.length}
                      {detail.skill.manifestTruncated ? ', truncated' : ''})
                    </div>
                    <ul className="rw-skill-att-list">
                      {detail.files.map((file) => (
                        <li key={file.relativePath} className="rw-chip" data-testid="skill-library-external-file">
                          {file.runtime || file.executable ? (
                            <Terminal className="rw-icon" aria-hidden />
                          ) : (
                            <Paperclip className="rw-icon" aria-hidden />
                          )}
                          <span className="rw-chip__name">{file.relativePath}</span>
                          {file.runtime && <span className="rw-pill rw-pill--skill">{file.runtime}</span>}
                          {!file.runtime && file.executable && <span className="rw-pill rw-pill--skill">Executable</span>}
                          <span className="rw-chip__meta">{formatAttachmentBytes(file.sizeBytes)}</span>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}

                {detail.content && (
                  <div className="rw-skill-detail__content" data-testid="skill-library-detail-content">
                    <MarkdownContent source={detail.content} />
                  </div>
                )}
              </>
            )}
          </div>
        </>
      ) : (
        <>
          <div className="rw-subview__head">
            <button
              type="button"
              className="rw-btn rw-btn--ghost rw-btn--sm"
              data-testid="skill-library-back"
              onClick={onBack}
            >
              <ArrowLeft className="rw-icon" aria-hidden />
              <span>Bots</span>
            </button>
            <div className="rw-subview__meta">
              <BookMarked className="rw-icon" aria-hidden />
              <span>Skill Library</span>
              <span className="rw-subview__count" data-testid="skill-library-count">
                {allCounts.all}
              </span>
            </div>
            <div className="rw-knowledge-item__actions">
              <button
                type="button"
                className="rw-btn rw-btn--sm"
                data-testid="skill-library-sources-btn"
                onClick={() => setMode({ view: 'sources' })}
              >
                <Globe className="rw-icon" aria-hidden />
                <span>Sources ({sources.length})</span>
              </button>
              <button
                type="button"
                className="rw-btn rw-btn--primary rw-btn--sm"
                disabled={degraded}
                data-testid="skill-library-new"
                onClick={() => setMode({ view: 'edit', skillId: null, returnTo: 'list' })}
              >
                <Plus className="rw-icon" aria-hidden />
                <span>New skill</span>
              </button>
            </div>
          </div>

          {degraded && (
            <div className="rw-banner rw-banner--danger" role="alert" data-testid="skill-library-degraded-banner">
              <AlertTriangle className="rw-icon" aria-hidden />
              <span>
                {data?.degradedMessage ??
                  'Bots database is degraded: external skills can be viewed read-only; mutations are blocked.'}
              </span>
            </div>
          )}

          <div className="rw-knowledge-toolbar">
            <div className="rw-search-box">
              <Search className="rw-icon" aria-hidden />
              <input
                type="search"
                className="rw-search-box__input"
                data-testid="skill-library-search"
                placeholder="Search Skill Library…"
                aria-label="Search Skill Library"
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
              />
              {searchText && (
                <button
                  type="button"
                  className="rw-search-box__clear"
                  aria-label="Clear search"
                  onClick={() => setSearchText('')}
                >
                  <X className="rw-icon-xs" aria-hidden />
                </button>
              )}
            </div>
            <div className="rw-filter-chips" role="tablist" aria-label="Filter library skills">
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
                  className={cx('rw-filter-chip', filter === chip.id && 'rw-filter-chip--active')}
                  data-testid={`skill-library-filter-${chip.id}`}
                  onClick={() => setFilter(chip.id)}
                >
                  <span>{chip.label}</span>
                  <span className="rw-filter-chip__count">{chip.count}</span>
                </button>
              ))}
            </div>
            {filter !== 'managed' && sources.length > 1 && (
              <select
                className="rw-select rw-select--compact"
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

          <div className="rw-subview__body">
            {!loaded && loadError ? (
              <div className="rw-empty rw-empty--error">
                <strong>Could not load Skill Library</strong>
                <p>{loadError}</p>
                <button
                  type="button"
                  className="rw-btn rw-btn--sm"
                  onClick={() => void loadSkillLibrary({ force: true })}
                >
                  Retry
                </button>
              </div>
            ) : (!loaded && loading) || (searching && !searchData) ? (
              <div className="rw-empty">Loading Skill Library…</div>
            ) : managedList.length === 0 && externalList.length === 0 ? (
              <div className="rw-empty">
                <strong>{trimmedQuery ? 'No matching library skills' : 'Skill Library is empty'}</strong>
                <p>
                  {trimmedQuery
                    ? `No skills matched “${trimmedQuery}”.`
                    : 'Create a reusable skill with New skill or copy a skill from any bot.'}
                </p>
              </div>
            ) : (
              <ul className="rw-knowledge-list" data-testid="skill-library-list">
                {managedList.map((skill: ProfileSkillSummary) => (
                  <li
                    key={`lib-${skill.id}`}
                    className="rw-knowledge-item rw-knowledge-item--clickable"
                    data-testid="skill-library-item"
                    data-skill-source="library"
                    data-skill-id={String(skill.id)}
                  >
                    <button
                      type="button"
                      className="rw-knowledge-item__trigger"
                      data-testid="skill-library-open"
                      onClick={() => setMode({ view: 'detail', source: 'library', id: String(skill.id) })}
                    >
                      <span className="rw-knowledge-item__icon" aria-hidden>
                        <Sparkles className="rw-icon" />
                      </span>
                      <span className="rw-knowledge-item__main">
                        <span className="rw-knowledge-item__meta">
                          <span className="rw-pill rw-pill--library">Library</span>
                          <span className="rw-knowledge-item__name" data-testid="skill-library-item-name">
                            {skill.name}
                          </span>
                          {skill.includeInAllBots && (
                            <span className="rw-pill rw-pill--all-bots" data-testid="skill-library-badge-all-bots">
                              All bots
                            </span>
                          )}
                          {skill.effectiveBotCount > 0 && (
                            <span className="rw-pill" data-testid="skill-library-bot-count">
                              {skill.effectiveBotCount} {skill.effectiveBotCount === 1 ? 'bot' : 'bots'}
                            </span>
                          )}
                          {skill.amendmentCount > 0 && (
                            <span className="rw-pill rw-pill--amended" data-testid="skill-library-amendment-count">
                              {skill.amendmentCount} {skill.amendmentCount === 1 ? 'amendment' : 'amendments'}
                            </span>
                          )}
                          {skill.attachmentCount > 0 && (
                            <span className="rw-pill">
                              <Paperclip className="rw-icon-xs" aria-hidden />
                              {skill.attachmentCount}
                            </span>
                          )}
                          {skill.conflicts.length > 0 && (
                            <span className="rw-pill rw-pill--warn" data-testid="skill-library-badge-conflict">
                              Conflict
                            </span>
                          )}
                        </span>
                        <span className="rw-knowledge-item__content">{skill.description}</span>
                      </span>
                    </button>
                  </li>
                ))}

                {externalList.map((ext: RemoteWebExternalSkillSummary) => (
                  <li
                    key={`ext-${ext.id}`}
                    className="rw-knowledge-item rw-knowledge-item--clickable"
                    data-testid="skill-library-item"
                    data-skill-source="external"
                    data-skill-id={ext.id}
                  >
                    <button
                      type="button"
                      className="rw-knowledge-item__trigger"
                      data-testid="skill-library-open"
                      onClick={() => setMode({ view: 'detail', source: 'external', id: ext.id })}
                    >
                      <span className="rw-knowledge-item__icon" aria-hidden>
                        <Globe className="rw-icon" />
                      </span>
                      <span className="rw-knowledge-item__main">
                        <span className="rw-knowledge-item__meta">
                          <span className="rw-pill rw-pill--external">External</span>
                          <span className="rw-knowledge-item__name" data-testid="skill-library-item-name">
                            {ext.name ?? ext.relativePath}
                          </span>
                          <span className="rw-pill">{ext.sourceLabel}</span>
                          {ext.includeInAllBots && (
                            <span className="rw-pill rw-pill--all-bots" data-testid="skill-library-badge-all-bots">
                              All bots
                            </span>
                          )}
                          {ext.effectiveBotCount > 0 && (
                            <span className="rw-pill">
                              {ext.effectiveBotCount} {ext.effectiveBotCount === 1 ? 'bot' : 'bots'}
                            </span>
                          )}
                          {ext.status === 'invalid' && (
                            <span className="rw-pill rw-pill--failed" data-testid="skill-library-badge-invalid">
                              Invalid
                            </span>
                          )}
                          {ext.status === 'missing' && (
                            <span className="rw-pill rw-pill--warn" data-testid="skill-library-badge-missing">
                              Missing
                            </span>
                          )}
                          {ext.conflicts.length > 0 && (
                            <span className="rw-pill rw-pill--warn" data-testid="skill-library-badge-conflict">
                              Conflict
                            </span>
                          )}
                        </span>
                        <span className="rw-knowledge-item__content">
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
        </>
      )}

      {confirmState && (
        <ConfirmDialog
          title={confirmState.title}
          description={confirmState.description}
          confirmLabel={confirmState.confirmLabel}
          danger={confirmState.danger}
          onClose={() => setConfirmState(null)}
          onConfirm={confirmState.onConfirm}
        />
      )}
      {lightboxItems.length > 0 && (
        <ImageLightbox
          items={lightboxItems}
          activeIndex={lightboxIndex}
          onSelect={setLightboxIndex}
          onClose={() => setLightboxItems([])}
        />
      )}
    </section>
  )
}
