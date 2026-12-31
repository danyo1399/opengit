/**
 * Per-bot Knowledge (rules + skills) subview for the Remote Web client.
 * Supports debounced FTS search, kind filter chips (All · Rules · Skills),
 * Show more/less collapse, inline Skill editor with file uploads,
 * source-message jump, and confirmed delete.
 */
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  BookMarked,
  BookOpen,
  Check,
  Copy,
  Download,
  FileText,
  Globe,
  Link2,
  MessageSquare,
  Paperclip,
  Pencil,
  Plus,
  ScrollText,
  Search,
  ShieldAlert,
  Sparkles,
  Tag,
  Terminal,
  Trash2,
  Unlink,
  X,
} from 'lucide-react'
import {
  BOT_MEMORY_TAG_MAX_CHARS,
  BOT_SKILL_DESCRIPTION_MAX_CHARS,
  BOT_SKILL_SCRIPT_EXTENSIONS,
  EXTERNAL_SKILL_TRUST_WARNING,
  detectSkillScriptRuntime,
  formatAttachmentBytes,
  memoryContentError,
  memoryTitleError,
  normalizeMemoryTitleKey,
  normalizeSkillDescription,
  resolveMemoryOutgoingLinks,
  skillContentError,
  skillNameError,
  skillScriptRuntimeLabel,
  validateMemoryTag,
  validateSkillDescription,
  type BotKnowledgeItem,
  type BotKnowledgeKind,
  type BotMemoryTagItem,
  type BotSkillInclusionItem,
  type BotSkillInclusionMode,
  type SharedSkillSourceKind,
} from '@shared/bots'
import type {
  RemoteWebAttachmentRecord,
  RemoteWebBotSummary,
  RemoteWebSkillLibraryDetailResponse,
  RemoteWebUploadedAttachment,
} from '@shared/remoteWeb'
import { cx } from '@renderer/util/cx'
import { remoteApi, remoteErrorMessage } from '../api'
import { useRemoteBots } from '../store'
import { ConfirmDialog } from './Dialogs'
import { MarkdownContent } from './MarkdownContent'

const INITIAL_VISIBLE_ITEMS = 5
const SEARCH_DEBOUNCE_MS = 180
const EMPTY_KNOWLEDGE: BotKnowledgeItem[] = []
const EMPTY_MEMORY_TAGS: BotMemoryTagItem[] = []
const EMPTY_ATTACHMENTS: RemoteWebAttachmentRecord[] = []
const EMPTY_INCLUSIONS: BotSkillInclusionItem[] = []

type KnowledgeFilter = 'all' | BotKnowledgeKind

function MemoryEditorForm({
  botId,
  memory,
  availableTags,
  onCancel,
  onSaved,
}: {
  botId: string
  memory: BotKnowledgeItem | null
  availableTags: readonly BotMemoryTagItem[]
  onCancel: () => void
  onSaved: (saved: BotKnowledgeItem) => void
}) {
  const saveBotMemory = useRemoteBots((state) => state.saveBotMemory)
  const createBotMemoryTag = useRemoteBots((state) => state.createBotMemoryTag)

  const [title, setTitle] = useState(memory?.name ?? '')
  const [summary, setSummary] = useState(memory?.description ?? '')
  const [content, setContent] = useState(memory?.content ?? '')
  const [selectedTags, setSelectedTags] = useState<string[]>(() => (memory?.tags ?? []).map((t) => t.name))
  const [newTagInput, setNewTagInput] = useState('')
  const [creatingTag, setCreatingTag] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const toggleTag = (name: string) => {
    setSelectedTags((prev) => (prev.includes(name) ? prev.filter((t) => t !== name) : [...prev, name]))
  }

  const handleCreateTagInline = async () => {
    const parsed = validateMemoryTag(newTagInput)
    if (!parsed.ok) {
      setError(parsed.error)
      return
    }
    setCreatingTag(true)
    setError(null)
    try {
      const res = await createBotMemoryTag(botId, parsed.name)
      setSelectedTags((prev) => (prev.includes(res.tag.name) ? prev : [...prev, res.tag.name]))
      setNewTagInput('')
    } catch (cause) {
      setError(remoteErrorMessage(cause))
    } finally {
      setCreatingTag(false)
    }
  }

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    const validationErr = memoryTitleError(title) ?? memoryContentError(content)
    if (validationErr) {
      setError(validationErr)
      return
    }
    setSaving(true)
    setError(null)
    try {
      const res = await saveBotMemory(botId, {
        ...(memory ? { id: memory.id } : {}),
        name: title.trim(),
        description: summary.trim() || null,
        content: content.trim(),
        tags: selectedTags,
      })
      onSaved(res.item)
    } catch (cause) {
      setError(remoteErrorMessage(cause))
    } finally {
      setSaving(false)
    }
  }

  return (
    <form className="rw-skill-editor" data-testid="bot-memory-editor" onSubmit={(e) => void handleSubmit(e)}>
      <div className="rw-skill-editor__title">{memory ? `Edit memory: ${memory.name}` : 'New memory'}</div>

      <label className="rw-field">
        <span className="rw-field__label">Title</span>
        <input
          type="text"
          className="rw-input"
          data-testid="bot-memory-title"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="e.g. Architecture Decisions"
          autoFocus
          disabled={saving}
        />
        <span className="rw-field__hint">
          Unique per bot (case/whitespace normalized). Renaming updates matching [[Wikilinks]].
        </span>
      </label>

      <label className="rw-field">
        <span className="rw-field__label">Summary (optional)</span>
        <input
          type="text"
          className="rw-input"
          data-testid="bot-memory-summary"
          value={summary}
          onChange={(e) => setSummary(e.target.value)}
          placeholder="Short summary shown in memory lists"
          disabled={saving}
        />
      </label>

      <div className="rw-field" data-testid="bot-memory-editor-tags">
        <span className="rw-field__label">Tags</span>
        {availableTags.length > 0 && (
          <div className="rw-memory-tags-chips">
            {availableTags.map((tag) => {
              const active = selectedTags.includes(tag.name)
              return (
                <button
                  key={tag.id}
                  type="button"
                  aria-pressed={active}
                  className={cx('rw-memory-tag-chip', active && 'rw-memory-tag-chip--active')}
                  data-testid="bot-memory-editor-tag-toggle"
                  data-tag-name={tag.name}
                  disabled={saving}
                  onClick={() => toggleTag(tag.name)}
                >
                  #{tag.name}
                </button>
              )
            })}
          </div>
        )}
        <div className="rw-memory-tag-form">
          <input
            type="text"
            className="rw-input"
            data-testid="bot-memory-editor-new-tag-input"
            value={newTagInput}
            onChange={(e) => setNewTagInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                void handleCreateTagInline()
              }
            }}
            placeholder={`Create a tag (≤${BOT_MEMORY_TAG_MAX_CHARS} chars, no commas)`}
            disabled={saving || creatingTag}
          />
          <button
            type="button"
            className="rw-btn rw-btn--sm"
            disabled={saving || creatingTag || !newTagInput.trim()}
            data-testid="bot-memory-editor-new-tag-btn"
            onClick={() => void handleCreateTagInline()}
          >
            Add tag
          </button>
        </div>
      </div>

      <label className="rw-field">
        <span className="rw-field__label">Content (Markdown)</span>
        <textarea
          className="rw-textarea"
          data-testid="bot-memory-content"
          rows={8}
          value={content}
          onChange={(e) => setContent(e.target.value)}
          placeholder="Long-form Markdown notes. Link other memories with [[Document Title]] or [[Document Title|Display Label]]."
          disabled={saving}
        />
      </label>

      {error && (
        <div className="rw-field__warning" role="alert" data-testid="bot-memory-error">
          {error}
        </div>
      )}

      <div className="rw-skill-editor__footer">
        <button
          type="button"
          className="rw-btn rw-btn--sm"
          disabled={saving}
          data-testid="bot-memory-cancel"
          onClick={onCancel}
        >
          Cancel
        </button>
        <button
          type="submit"
          className="rw-btn rw-btn--primary rw-btn--sm"
          disabled={saving}
          data-testid="bot-memory-save"
        >
          {saving ? 'Saving…' : memory ? 'Save changes' : 'Create memory'}
        </button>
      </div>
    </form>
  )
}

function SkillEditorForm({
  botId,
  skill,
  existingAttachments,
  onCancel,
  onSaved,
}: {
  botId: string
  skill: BotKnowledgeItem | null
  existingAttachments: readonly RemoteWebAttachmentRecord[]
  onCancel: () => void
  onSaved: () => void
}) {
  const saveBotSkill = useRemoteBots((state) => state.saveBotSkill)

  const [name, setName] = useState(skill?.name ?? '')
  const [description, setDescription] = useState(skill?.description ?? '')
  const [content, setContent] = useState(skill?.content ?? '')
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
        void remoteApi.deleteUploadedAttachment(botId, file.uploadId).catch(() => undefined)
      }
    },
    [botId],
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
        const uploaded = await remoteApi.uploadAttachment(botId, file)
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
    void remoteApi.deleteUploadedAttachment(botId, uploadId).catch(() => undefined)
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
      await saveBotSkill(botId, {
        ...(skill ? { id: skill.id } : {}),
        name: name.trim(),
        description: descResult.description,
        content: content.trim(),
        ...(uploadIds.length > 0 ? { addUploadIds: uploadIds } : {}),
        ...(removedAttachmentIds.length > 0 ? { removeAttachmentIds: removedAttachmentIds } : {}),
      })
      uploadedRef.current = []
      setUploadedFiles([])
      onSaved()
    } catch (cause) {
      setError(remoteErrorMessage(cause))
    } finally {
      setSaving(false)
    }
  }

  return (
    <form className="rw-skill-editor" data-testid="bot-skill-editor" onSubmit={(e) => void handleSubmit(e)}>
      <div className="rw-skill-editor__title">{skill ? `Edit skill: ${skill.name}` : 'New skill'}</div>

      <label className="rw-field">
        <span className="rw-field__label">Name</span>
        <input
          type="text"
          className="rw-input"
          data-testid="bot-skill-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="e.g. release-checklist"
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
            data-testid="bot-skill-description-count"
          >
            {descriptionLength} / {BOT_SKILL_DESCRIPTION_MAX_CHARS}
          </span>
        </span>
        <input
          type="text"
          className={cx('rw-input', descriptionOverLimit && 'rw-input--invalid')}
          data-testid="bot-skill-description"
          aria-invalid={descriptionOverLimit || undefined}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="Concise summary shown in AGENTS.md (when to use this skill)"
          disabled={saving}
        />
        {descriptionOverLimit ? (
          <span className="rw-field__warning" role="alert" data-testid="bot-skill-description-warning">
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

      <label className="rw-field">
        <span className="rw-field__label">Instructions (Markdown)</span>
        <textarea
          className="rw-textarea"
          data-testid="bot-skill-content"
          rows={7}
          value={content}
          onChange={(e) => setContent(e.target.value)}
          placeholder="Step-by-step instructions, checklists, examples…"
          disabled={saving}
        />
      </label>

      <div className="rw-field">
        <div className="rw-skill-editor__att-head">
          <span className="rw-field__label">Attachments</span>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            data-testid="bot-skill-file-input"
            onChange={(e) => void handleFileChange(e)}
          />
          <button
            type="button"
            className="rw-btn rw-btn--sm"
            disabled={saving || uploading}
            data-testid="bot-skill-attach"
            onClick={() => fileInputRef.current?.click()}
          >
            <Paperclip className="rw-icon" aria-hidden />
            <span>{uploading ? 'Uploading…' : 'Attach files'}</span>
          </button>
        </div>

        <span className="rw-field__hint" data-testid="bot-skill-script-hint">
          Supported scripts ({BOT_SKILL_SCRIPT_EXTENSIONS.join(', ')}) run via <code>run_skill_script</code>.
        </span>

        {(visibleExisting.length > 0 || uploadedFiles.length > 0) && (
          <ul className="rw-skill-att-list" data-testid="bot-skill-attachments">
            {visibleExisting.map((att) => {
              const scriptRuntime = detectSkillScriptRuntime(att.originalName)
              return (
                <li
                  key={att.id}
                  className="rw-chip"
                  data-testid="bot-skill-attachment-item"
                  data-attachment-id={att.id}
                  data-script-runtime={scriptRuntime ?? undefined}
                >
                  {scriptRuntime ? (
                    <Terminal className="rw-icon" aria-hidden />
                  ) : (
                    <Paperclip className="rw-icon" aria-hidden />
                  )}
                  <span className="rw-chip__name">{att.originalName}</span>
                  {scriptRuntime && (
                    <span className="rw-pill rw-pill--skill" data-testid="bot-skill-attachment-script-badge">
                      Script · {skillScriptRuntimeLabel(scriptRuntime)}
                    </span>
                  )}
                  <span className="rw-chip__meta">{formatAttachmentBytes(att.sizeBytes)}</span>
                  <button
                    type="button"
                    className="rw-chip__remove"
                    aria-label={`Remove ${att.originalName}`}
                    disabled={saving}
                    data-testid="bot-skill-attachment-remove"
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
                <li
                  key={file.uploadId}
                  className="rw-chip rw-chip--pending"
                  data-testid="bot-skill-attachment-pending"
                  data-script-runtime={scriptRuntime ?? undefined}
                >
                  {scriptRuntime ? (
                    <Terminal className="rw-icon" aria-hidden />
                  ) : (
                    <Paperclip className="rw-icon" aria-hidden />
                  )}
                  <span className="rw-chip__name">{file.name}</span>
                  {scriptRuntime && (
                    <span className="rw-pill rw-pill--skill" data-testid="bot-skill-attachment-script-badge">
                      Script · {skillScriptRuntimeLabel(scriptRuntime)}
                    </span>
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
        <div className="rw-form-error" role="alert" data-testid="bot-skill-error">
          {error}
        </div>
      )}

      <div className="rw-dialog__actions">
        <button type="button" className="rw-btn" disabled={saving} data-testid="bot-skill-cancel" onClick={onCancel}>
          Cancel
        </button>
        <button
          type="submit"
          className="rw-btn rw-btn--primary"
          disabled={saving || uploading}
          data-testid="bot-skill-save"
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
    </form>
  )
}

interface LocalConfirm {
  title: string
  description: string
  confirmLabel: string
  danger?: boolean
  onConfirm: () => Promise<void> | void
}

export function KnowledgeSubView({
  bot,
  onBack,
  onJumpToMessage,
  onRequestDelete,
  onOpenSkillLibrary,
}: {
  bot: RemoteWebBotSummary
  onBack: () => void
  onJumpToMessage: (messageId: number) => void
  onRequestDelete: (item: BotKnowledgeItem) => void
  onOpenSkillLibrary?: (ref?: { source: SharedSkillSourceKind; id: string } | null) => void
}) {
  const allItems = useRemoteBots((state) => state.knowledgeByBot[bot.id] ?? EMPTY_KNOWLEDGE)
  const memoryTags = useRemoteBots((state) => state.memoryTagsByBot[bot.id] ?? EMPTY_MEMORY_TAGS)
  const loaded = useRemoteBots((state) => Boolean(state.knowledgeLoadedByBot[bot.id]))
  const loading = useRemoteBots((state) => Boolean(state.knowledgeLoadingByBot[bot.id]))
  const loadError = useRemoteBots((state) => state.knowledgeErrorByBot[bot.id] ?? null)
  const allAttachments = useRemoteBots((state) => state.attachmentsByBot[bot.id] ?? EMPTY_ATTACHMENTS)
  const attachmentsLoaded = useRemoteBots((state) => Boolean(state.attachmentsLoadedByBot[bot.id]))
  const attachmentsLoading = useRemoteBots((state) => Boolean(state.attachmentsLoadingByBot[bot.id]))
  const attachmentsError = useRemoteBots((state) => state.attachmentsErrorByBot[bot.id] ?? null)
  const skillInclusions = useRemoteBots((state) => state.skillInclusionsByBot[bot.id] ?? EMPTY_INCLUSIONS)
  const inclusionsLoaded = useRemoteBots((state) => Boolean(state.skillInclusionsLoadedByBot[bot.id]))
  const skillLibraryRevision = useRemoteBots((state) => state.skillLibraryRevision)
  const degraded = useRemoteBots((state) => Boolean(state.degraded))
  const loadBotKnowledge = useRemoteBots((state) => state.loadBotKnowledge)
  const loadBotAttachments = useRemoteBots((state) => state.loadBotAttachments)
  const loadBotSkillInclusions = useRemoteBots((state) => state.loadBotSkillInclusions)
  const setBotSkillInclusion = useRemoteBots((state) => state.setBotSkillInclusion)
  const copyBotSkillToLibrary = useRemoteBots((state) => state.copyBotSkillToLibrary)
  const duplicateLibrarySkillToBot = useRemoteBots((state) => state.duplicateLibrarySkillToBot)
  const removeBotSkillAmendment = useRemoteBots((state) => state.removeBotSkillAmendment)
  const createBotMemoryTag = useRemoteBots((state) => state.createBotMemoryTag)
  const renameBotMemoryTag = useRemoteBots((state) => state.renameBotMemoryTag)
  const deleteBotMemoryTag = useRemoteBots((state) => state.deleteBotMemoryTag)
  const assignBotMemoryTag = useRemoteBots((state) => state.assignBotMemoryTag)
  const removeBotMemoryTag = useRemoteBots((state) => state.removeBotMemoryTag)
  const pushToast = useRemoteBots((state) => state.pushToast)

  const [filter, setFilter] = useState<KnowledgeFilter>('all')
  const [selectedTagFilter, setSelectedTagFilter] = useState<string[]>([])
  const [tagManagerOpen, setTagManagerOpen] = useState(false)
  const [newTagName, setNewTagName] = useState('')
  const [tagActionError, setTagActionError] = useState<string | null>(null)
  const [tagBusy, setTagBusy] = useState(false)
  const [renamingTagId, setRenamingTagId] = useState<number | null>(null)
  const [renamingTagName, setRenamingTagName] = useState('')
  const [selectedTagIdToAdd, setSelectedTagIdToAdd] = useState('')
  const [searchText, setSearchText] = useState('')
  const [searchResults, setSearchResults] = useState<BotKnowledgeItem[] | null>(null)
  const [searching, setSearching] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [editing, setEditing] = useState<
    | { mode: 'new' }
    | { mode: 'edit'; skill: BotKnowledgeItem }
    | { mode: 'new-memory' }
    | { mode: 'edit-memory'; memory: BotKnowledgeItem }
    | null
  >(null)
  const [selectedLocalSkillId, setSelectedLocalSkillId] = useState<number | null>(null)
  const [selectedMemoryId, setSelectedMemoryId] = useState<number | null>(null)
  const [selectedSharedRef, setSelectedSharedRef] = useState<{ source: SharedSkillSourceKind; id: string } | null>(null)
  const [sharedDetail, setSharedDetail] = useState<RemoteWebSkillLibraryDetailResponse | null>(null)
  const [sharedDetailLoading, setSharedDetailLoading] = useState(false)
  const [inclusionError, setInclusionError] = useState<string | null>(null)
  const [inclusionBusyKey, setInclusionBusyKey] = useState<string | null>(null)
  const [confirmState, setConfirmState] = useState<LocalConfirm | null>(null)

  useEffect(() => {
    setExpanded(false)
    setFilter('all')
    setSelectedTagFilter([])
    setTagManagerOpen(false)
    setNewTagName('')
    setTagActionError(null)
    setRenamingTagId(null)
    setSelectedTagIdToAdd('')
    setSearchText('')
    setSearchResults(null)
    setEditing(null)
    setSelectedLocalSkillId(null)
    setSelectedMemoryId(null)
    setSelectedSharedRef(null)
    setSharedDetail(null)
    setInclusionError(null)
    void loadBotSkillInclusions(bot.id, { force: true })
  }, [bot.id, loadBotSkillInclusions])

  useEffect(() => {
    if (selectedTagFilter.length === 0) return
    const valid = new Set(memoryTags.map((t) => t.name))
    setSelectedTagFilter((prev) => {
      const next = prev.filter((name) => valid.has(name))
      return next.length === prev.length ? prev : next
    })
  }, [memoryTags, selectedTagFilter.length])

  useEffect(() => {
    if (!loaded && !loading && !loadError) {
      void loadBotKnowledge(bot.id)
    }
  }, [bot.id, loaded, loading, loadError, loadBotKnowledge])

  useEffect(() => {
    if (!selectedSharedRef) {
      setSharedDetail(null)
      return
    }
    const stillIncluded = skillInclusions.some(
      (entry) =>
        entry.source === selectedSharedRef.source &&
        entry.id === selectedSharedRef.id &&
        entry.effective,
    )
    if (inclusionsLoaded && !stillIncluded) {
      setSelectedSharedRef(null)
      setSharedDetail(null)
      return
    }
    let cancelled = false
    setSharedDetailLoading(true)
    void remoteApi
      .getLibrarySkillDetail(selectedSharedRef)
      .then((res) => {
        if (!cancelled) setSharedDetail(res)
      })
      .catch(() => {
        if (!cancelled) setSharedDetail(null)
      })
      .finally(() => {
        if (!cancelled) setSharedDetailLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [selectedSharedRef, skillInclusions, inclusionsLoaded, skillLibraryRevision])

  const needsSkillAttachments = editing !== null || allItems.some((item) => item.kind === 'skill')
  useEffect(() => {
    if (needsSkillAttachments && !attachmentsLoaded && !attachmentsLoading && !attachmentsError) {
      void loadBotAttachments(bot.id)
    }
  }, [bot.id, needsSkillAttachments, attachmentsLoaded, attachmentsLoading, attachmentsError, loadBotAttachments])

  const trimmedQuery = searchText.trim()
  const activeTagFilter = filter === 'all' || filter === 'memory' ? selectedTagFilter : []

  useEffect(() => {
    if (!trimmedQuery && activeTagFilter.length === 0) {
      setSearchResults(null)
      setSearching(false)
      return
    }
    let cancelled = false
    setSearching(true)
    const timer = window.setTimeout(() => {
      void remoteApi
        .listKnowledge(bot.id, {
          ...(filter !== 'all' ? { kind: filter } : {}),
          ...(trimmedQuery ? { query: trimmedQuery } : {}),
          ...(activeTagFilter.length > 0 ? { tags: activeTagFilter } : {}),
        })
        .then((rows) => {
          if (!cancelled) {
            setSearchResults(rows)
            setSearching(false)
          }
        })
        .catch(() => {
          if (!cancelled) {
            setSearchResults([])
            setSearching(false)
          }
        })
    }, trimmedQuery ? SEARCH_DEBOUNCE_MS : 0)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [bot.id, filter, trimmedQuery, activeTagFilter.join('\0'), allItems])

  const includedSharedSkills = useMemo(
    () => skillInclusions.filter((entry) => entry.effective),
    [skillInclusions],
  )

  const filteredIncludedSharedSkills = useMemo(() => {
    if (filter === 'rule' || filter === 'memory' || activeTagFilter.length > 0) return []
    if (!trimmedQuery) return includedSharedSkills
    const needle = trimmedQuery.toLowerCase()
    return includedSharedSkills.filter((entry) => {
      const hay = `${entry.name ?? ''} ${entry.description ?? ''} ${entry.sourceLabel ?? ''} ${entry.relativePath ?? ''} ${entry.amendment?.summary ?? ''} ${entry.amendment?.content ?? ''}`.toLowerCase()
      return hay.includes(needle)
    })
  }, [includedSharedSkills, filter, trimmedQuery, activeTagFilter.length])

  const allMemories = useMemo(() => allItems.filter((item) => item.kind === 'memory'), [allItems])

  const memoryByKey = useMemo(() => {
    const map = new Map<string, { id: number; name: string }>()
    for (const mem of allMemories) {
      if (!mem.name) continue
      const key = normalizeMemoryTitleKey(mem.name)
      if (key && !map.has(key)) map.set(key, { id: mem.id, name: mem.name })
    }
    return map
  }, [allMemories])

  const unresolvedCountByMemoryId = useMemo(() => {
    const map = new Map<number, number>()
    for (const mem of allMemories) {
      const links = resolveMemoryOutgoingLinks(mem.content, allMemories)
      const unresolved = links.filter((l) => l.status === 'unresolved').length
      if (unresolved > 0) map.set(mem.id, unresolved)
    }
    return map
  }, [allMemories])

  const counts = useMemo(() => {
    let rules = 0
    let skills = 0
    let memories = 0
    for (const item of allItems) {
      if (item.kind === 'skill') skills++
      else if (item.kind === 'memory') memories++
      else rules++
    }
    const shared = includedSharedSkills.length
    return { all: allItems.length + shared, rule: rules, skill: skills + shared, memory: memories }
  }, [allItems, includedSharedSkills])

  const attachmentsByKnowledgeId = useMemo(() => {
    const map = new Map<number, RemoteWebAttachmentRecord[]>()
    for (const att of allAttachments) {
      if (att.knowledgeId === null || att.knowledgeId === undefined) continue
      const list = map.get(att.knowledgeId) ?? []
      list.push(att)
      map.set(att.knowledgeId, list)
    }
    return map
  }, [allAttachments])

  const displayedItems = useMemo(() => {
    if (trimmedQuery || activeTagFilter.length > 0) return searchResults ?? []
    if (filter === 'all') return allItems
    return allItems.filter((item) => item.kind === filter)
  }, [trimmedQuery, activeTagFilter.length, searchResults, filter, allItems])

  const hasOverflow = !trimmedQuery && activeTagFilter.length === 0 && displayedItems.length > INITIAL_VISIBLE_ITEMS
  const visibleItems = expanded || !hasOverflow ? displayedItems : displayedItems.slice(0, INITIAL_VISIBLE_ITEMS)
  const hiddenCount = Math.max(0, displayedItems.length - INITIAL_VISIBLE_ITEMS)
  const editingSkill = editing?.mode === 'edit' ? editing.skill : null
  const editingMemory = editing?.mode === 'edit-memory' ? editing.memory : null
  const selectedLocalSkill = useMemo(
    () =>
      selectedLocalSkillId !== null
        ? (allItems.find((item) => item.id === selectedLocalSkillId && item.kind === 'skill') ?? null)
        : null,
    [selectedLocalSkillId, allItems],
  )
  const selectedMemory = useMemo(
    () =>
      selectedMemoryId !== null
        ? (allItems.find((item) => item.id === selectedMemoryId && item.kind === 'memory') ?? null)
        : null,
    [selectedMemoryId, allItems],
  )
  const memoryLinks = useMemo(
    () => ({
      resolve: (target: string) => memoryByKey.get(normalizeMemoryTitleKey(target)) ?? null,
      onNavigate: (targetId: number) => setSelectedMemoryId(targetId),
    }),
    [memoryByKey],
  )
  const selectedSharedEntry = useMemo(
    () =>
      selectedSharedRef
        ? (skillInclusions.find(
            (entry) => entry.source === selectedSharedRef.source && entry.id === selectedSharedRef.id,
          ) ?? null)
        : null,
    [selectedSharedRef, skillInclusions],
  )

  const handleCopyToLibrary = async (skill: BotKnowledgeItem) => {
    try {
      const res = await copyBotSkillToLibrary(bot.id, skill.id)
      pushToast(
        'info',
        `Copied "${res.skill.name}" to Skill Library`,
        'This bot’s local skill remains independent and editable.',
      )
    } catch (cause) {
      pushToast('error', 'Could not copy to Skill Library', remoteErrorMessage(cause))
    }
  }

  const handleDuplicateToBot = async (entry: BotSkillInclusionItem) => {
    if (entry.source !== 'library') return
    try {
      const res = await duplicateLibrarySkillToBot(bot.id, Number(entry.id))
      setSelectedSharedRef(null)
      setSelectedLocalSkillId(res.skill.id)
      pushToast(
        'info',
        `Duplicated "${res.skill.name}" to ${bot.name}`,
        'This bot now owns an independent local copy.',
      )
    } catch (cause) {
      pushToast('error', 'Could not duplicate to bot', remoteErrorMessage(cause))
    }
  }

  const executeSetInclusion = async (entry: BotSkillInclusionItem, nextMode: BotSkillInclusionMode) => {
    const key = `${entry.source}:${entry.id}`
    setInclusionError(null)
    setInclusionBusyKey(key)
    try {
      await setBotSkillInclusion(bot.id, { source: entry.source, id: entry.id }, nextMode)
      if (
        selectedSharedRef &&
        selectedSharedRef.source === entry.source &&
        selectedSharedRef.id === entry.id &&
        (nextMode === 'exclude' || (nextMode === 'inherit' && !entry.includeInAllBots))
      ) {
        setSelectedSharedRef(null)
      }
    } catch (cause) {
      const msg = remoteErrorMessage(cause)
      setInclusionError(msg)
      pushToast('error', 'Could not update skill inclusion', msg)
    } finally {
      setInclusionBusyKey(null)
    }
  }

  const handleSetInclusion = (entry: BotSkillInclusionItem, nextMode: BotSkillInclusionMode) => {
    const enablingExternal =
      entry.source === 'external' &&
      !entry.effective &&
      (nextMode === 'include' || (nextMode === 'inherit' && entry.includeInAllBots))
    if (enablingExternal) {
      setConfirmState({
        title: `Include external skill "${entry.name ?? entry.relativePath}"?`,
        description: EXTERNAL_SKILL_TRUST_WARNING,
        confirmLabel: 'Include skill',
        onConfirm: async () => {
          await executeSetInclusion(entry, nextMode)
        },
      })
      return
    }
    void executeSetInclusion(entry, nextMode)
  }

  const requestRemoveSharedFromBot = (entry: BotSkillInclusionItem) => {
    const requiresOptOut = entry.includeInAllBots
    const nextMode: BotSkillInclusionMode = requiresOptOut ? 'exclude' : 'inherit'
    setConfirmState({
      title: requiresOptOut
        ? `Opt out of "${entry.name ?? entry.relativePath}" for ${bot.name}?`
        : `Remove "${entry.name ?? entry.relativePath}" from ${bot.name}?`,
      description: requiresOptOut
        ? 'This opts out only this bot from the "Include in all bots" skill. The library skill itself is NOT deleted and remains available to other bots.'
        : 'This unlinks the skill from this bot only. The skill remains in the profile Skill Library and is NOT deleted.',
      confirmLabel: requiresOptOut ? 'Opt out' : 'Remove from bot',
      danger: true,
      onConfirm: async () => {
        await executeSetInclusion(entry, nextMode)
      },
    })
  }

  const requestRemoveSkillAmendment = (entry: BotSkillInclusionItem) => {
    if (entry.source !== 'library' || !entry.amendment) return
    setConfirmState({
      title: `Remove amendment for "${entry.name ?? entry.id}"?`,
      description: `This removes ${bot.name}’s bot-specific amendment and reverts it to the original shared Skill Library instructions. The shared skill and inclusion remain unchanged.`,
      confirmLabel: 'Remove amendment',
      danger: true,
      onConfirm: async () => {
        try {
          await removeBotSkillAmendment(bot.id, Number(entry.id))
          pushToast('info', `Removed amendment for "${entry.name ?? entry.id}"`, `${bot.name} now uses the original shared skill.`)
        } catch (cause) {
          pushToast('error', 'Could not remove amendment', remoteErrorMessage(cause))
          throw cause
        }
      },
    })
  }

  if (selectedSharedEntry) {
    const isExternal = selectedSharedEntry.source === 'external'
    const managedDetail = sharedDetail?.source === 'library' ? sharedDetail : null
    const externalDetail = sharedDetail?.source === 'external' ? sharedDetail : null
    const amendment = !isExternal ? (selectedSharedEntry.amendment ?? null) : null
    return (
      <div className="rw-subview" data-testid="bot-knowledge-view">
        <div className="rw-subview__head" data-testid="bot-shared-skill-detail-header">
          <button
            type="button"
            className="rw-btn rw-btn--ghost rw-btn--sm"
            data-testid="bot-skill-detail-back"
            onClick={() => setSelectedSharedRef(null)}
          >
            <ArrowLeft className="rw-icon" aria-hidden />
            <span>Knowledge</span>
          </button>
          <div className="rw-subview__meta">
            <span
              className={cx('rw-pill', isExternal ? 'rw-pill--external' : 'rw-pill--library')}
              data-testid="bot-shared-skill-source-badge"
            >
              {isExternal ? 'External' : 'Library'}
            </span>
            {selectedSharedEntry.includedViaAllBots && (
              <span className="rw-pill rw-pill--all-bots" data-testid="bot-shared-skill-all-bots-badge">
                Included via all bots
              </span>
            )}
            {amendment && (
              <span className="rw-pill rw-pill--amended" data-testid="bot-shared-skill-amended-badge">
                Amended
              </span>
            )}
            <span className="rw-knowledge-item__name" data-testid="bot-skill-detail-name">
              {selectedSharedEntry.name ?? selectedSharedEntry.relativePath}
            </span>
          </div>
          <div className="rw-knowledge-item__actions">
            {!isExternal && (
              <button
                type="button"
                className="rw-btn rw-btn--sm"
                disabled={degraded}
                data-testid="bot-shared-skill-duplicate"
                onClick={() => void handleDuplicateToBot(selectedSharedEntry)}
              >
                <Copy className="rw-icon" aria-hidden />
                <span>Duplicate</span>
              </button>
            )}
            {onOpenSkillLibrary && (
              <button
                type="button"
                className="rw-btn rw-btn--sm"
                data-testid="bot-shared-skill-open-library"
                onClick={() => onOpenSkillLibrary({ source: selectedSharedEntry.source, id: selectedSharedEntry.id })}
              >
                <BookMarked className="rw-icon" aria-hidden />
                <span>Library</span>
              </button>
            )}
            <button
              type="button"
              className="rw-btn rw-btn--danger rw-btn--sm"
              disabled={degraded}
              data-testid="bot-shared-skill-remove"
              onClick={() => requestRemoveSharedFromBot(selectedSharedEntry)}
            >
              <Unlink className="rw-icon" aria-hidden />
              <span>{selectedSharedEntry.includeInAllBots ? 'Opt out' : 'Remove'}</span>
            </button>
          </div>
        </div>
        <div className="rw-subview__body rw-skill-detail" data-testid="bot-shared-skill-detail">
          {sharedDetailLoading && !sharedDetail ? (
            <div className="rw-empty">Loading skill…</div>
          ) : (
            <>
              {selectedSharedEntry.description && (
                <p className="rw-skill-detail__desc selectable" data-testid="bot-skill-detail-description">
                  {selectedSharedEntry.description}
                </p>
              )}
              {isExternal && (
                <div className="rw-skill-detail__card">
                  <div className="rw-skill-detail__counts">
                    <span>Source: {selectedSharedEntry.sourceLabel}</span>
                    {selectedSharedEntry.relativePath && <span>Folder: {selectedSharedEntry.relativePath}</span>}
                    <span>Read-only reference</span>
                  </div>
                </div>
              )}
              {managedDetail && managedDetail.attachments.length > 0 && (
                <section className="rw-skill-detail__section" data-testid="bot-shared-skill-attachments">
                  <div className="rw-field__label">Library attachments ({managedDetail.attachments.length})</div>
                  <ul className="rw-skill-att-list">
                    {managedDetail.attachments.map((att) => {
                      const scriptRuntime = detectSkillScriptRuntime(att.originalName)
                      return (
                        <li key={att.id} className="rw-chip" data-testid="bot-skill-detail-attachment">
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
              {externalDetail && externalDetail.files.length > 0 && (
                <section className="rw-skill-detail__section" data-testid="bot-shared-skill-files">
                  <div className="rw-field__label">
                    Bundle files ({externalDetail.files.length}
                    {externalDetail.skill.manifestTruncated ? ', truncated' : ''})
                  </div>
                  <ul className="rw-skill-att-list">
                    {externalDetail.files.map((file) => (
                      <li key={file.relativePath} className="rw-chip" data-testid="bot-shared-skill-file">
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
              {(managedDetail?.skill.content || externalDetail?.content) && (
                <div className="rw-skill-detail__content" data-testid="bot-skill-detail-content">
                  <MarkdownContent
                    source={managedDetail ? managedDetail.skill.content : (externalDetail?.content ?? '')}
                  />
                </div>
              )}
              {amendment && (
                <section
                  className="rw-skill-amendment-card"
                  aria-label="Bot-specific amendment"
                  data-testid="bot-shared-skill-amendment"
                >
                  <div className="rw-skill-amendment-card__head">
                    <div className="rw-skill-amendment-card__meta">
                      <span className="rw-pill rw-pill--amended">Bot-specific amendment</span>
                      <span className="rw-chip__meta" data-testid="bot-shared-skill-amendment-updated">
                        Updated {new Date(amendment.updatedAt).toLocaleString()}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="rw-btn rw-btn--danger rw-btn--sm"
                      disabled={degraded}
                      data-testid="bot-shared-skill-remove-amendment"
                      onClick={() => requestRemoveSkillAmendment(selectedSharedEntry)}
                    >
                      <Trash2 className="rw-icon" aria-hidden />
                      <span>Remove amendment</span>
                    </button>
                  </div>
                  <p className="rw-skill-amendment-card__precedence">
                    Supersedes conflicting details in the original shared skill above for this bot only.
                  </p>
                  {amendment.summary && (
                    <p
                      className="rw-skill-amendment-card__summary selectable"
                      data-testid="bot-shared-skill-amendment-summary"
                    >
                      {amendment.summary}
                    </p>
                  )}
                  <div className="rw-skill-amendment-card__content" data-testid="bot-shared-skill-amendment-content">
                    <MarkdownContent source={amendment.content} />
                  </div>
                </section>
              )}
            </>
          )}
        </div>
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
      </div>
    )
  }

  const handleCreateTag = async (event: FormEvent) => {
    event.preventDefault()
    const parsed = validateMemoryTag(newTagName)
    if (!parsed.ok) {
      setTagActionError(parsed.error)
      return
    }
    setTagBusy(true)
    setTagActionError(null)
    try {
      await createBotMemoryTag(bot.id, parsed.name)
      setNewTagName('')
    } catch (cause) {
      setTagActionError(remoteErrorMessage(cause))
    } finally {
      setTagBusy(false)
    }
  }

  const handleRenameTagSave = async (tagId: number) => {
    const parsed = validateMemoryTag(renamingTagName)
    if (!parsed.ok) {
      setTagActionError(parsed.error)
      return
    }
    setTagBusy(true)
    setTagActionError(null)
    try {
      const oldTag = memoryTags.find((t) => t.id === tagId)
      const res = await renameBotMemoryTag(bot.id, tagId, parsed.name)
      if (oldTag && selectedTagFilter.includes(oldTag.name)) {
        setSelectedTagFilter((prev) => prev.map((name) => (name === oldTag.name ? res.tag.name : name)))
      }
      setRenamingTagId(null)
      setRenamingTagName('')
    } catch (cause) {
      setTagActionError(remoteErrorMessage(cause))
    } finally {
      setTagBusy(false)
    }
  }

  const requestDeleteTag = (tag: BotMemoryTagItem) => {
    setConfirmState({
      title: `Delete tag #${tag.name}?`,
      description:
        tag.memoryCount > 0
          ? `This deletes #${tag.name} and unlinks it from ${tag.memoryCount} ${tag.memoryCount === 1 ? 'memory' : 'memories'}. The memory documents themselves are kept.`
          : `This permanently deletes the tag #${tag.name}.`,
      confirmLabel: 'Delete tag',
      danger: true,
      onConfirm: async () => {
        setTagBusy(true)
        setTagActionError(null)
        try {
          await deleteBotMemoryTag(bot.id, tag.id)
          setSelectedTagFilter((prev) => prev.filter((name) => name !== tag.name))
        } catch (cause) {
          setTagActionError(remoteErrorMessage(cause))
        } finally {
          setTagBusy(false)
        }
      },
    })
  }

  const toggleTagFilter = (tagName: string) => {
    setSelectedTagFilter((prev) =>
      prev.includes(tagName) ? prev.filter((t) => t !== tagName) : [...prev, tagName],
    )
    setExpanded(false)
  }

  if (selectedMemory && !editing) {
    const assignedTags = selectedMemory.tags ?? []
    const assignedIds = new Set(assignedTags.map((t) => t.id))
    const unassignedTags = memoryTags.filter((tag) => !assignedIds.has(tag.id))
    const outgoingLinks = resolveMemoryOutgoingLinks(selectedMemory.content, allMemories)

    const handleAssignDetailTag = async () => {
      const tagId = Number(selectedTagIdToAdd)
      if (!Number.isInteger(tagId) || tagId <= 0) return
      setTagBusy(true)
      try {
        await assignBotMemoryTag(bot.id, selectedMemory.id, tagId)
        setSelectedTagIdToAdd('')
      } catch (cause) {
        pushToast('error', 'Could not assign tag', remoteErrorMessage(cause))
      } finally {
        setTagBusy(false)
      }
    }

    const handleRemoveDetailTag = async (tagId: number) => {
      setTagBusy(true)
      try {
        await removeBotMemoryTag(bot.id, selectedMemory.id, tagId)
      } catch (cause) {
        pushToast('error', 'Could not remove tag', remoteErrorMessage(cause))
      } finally {
        setTagBusy(false)
      }
    }

    return (
      <div className="rw-subview" data-testid="bot-knowledge-view">
        <div className="rw-subview__head" data-testid="bot-memory-detail-header">
          <button
            type="button"
            className="rw-btn rw-btn--ghost rw-btn--sm"
            data-testid="bot-memory-detail-back"
            onClick={() => setSelectedMemoryId(null)}
          >
            <ArrowLeft className="rw-icon" aria-hidden />
            <span>Knowledge</span>
          </button>
          <div className="rw-subview__meta">
            <span className="rw-pill rw-pill--memory">Memory</span>
            <span className="rw-knowledge-item__name" data-testid="bot-memory-detail-title">
              {selectedMemory.name ?? `Memory #${selectedMemory.id}`}
            </span>
          </div>
          <div className="rw-knowledge-item__actions">
            {selectedMemory.sourceMessageId !== null && (
              <button
                type="button"
                className="rw-icon-btn"
                aria-label="Jump to source message"
                data-testid="bot-memory-detail-jump"
                onClick={() => onJumpToMessage(selectedMemory.sourceMessageId!)}
              >
                <MessageSquare className="rw-icon" aria-hidden />
              </button>
            )}
            <button
              type="button"
              className="rw-btn rw-btn--sm"
              disabled={degraded}
              data-testid="bot-memory-detail-edit"
              onClick={() => setEditing({ mode: 'edit-memory', memory: selectedMemory })}
            >
              <Pencil className="rw-icon" aria-hidden />
              <span>Edit</span>
            </button>
            <button
              type="button"
              className="rw-icon-btn rw-icon-btn--danger"
              aria-label="Remove memory"
              disabled={degraded}
              data-testid="bot-memory-detail-remove"
              onClick={() => onRequestDelete(selectedMemory)}
            >
              <Trash2 className="rw-icon" aria-hidden />
            </button>
          </div>
        </div>
        <div className="rw-subview__body rw-skill-detail" data-testid="bot-memory-detail">
          {selectedMemory.description && (
            <p className="rw-skill-detail__desc selectable" data-testid="bot-memory-detail-summary">
              {selectedMemory.description}
            </p>
          )}
          <section className="rw-memory-detail-tags" data-testid="bot-memory-detail-tags">
            <div className="rw-memory-tags-chips">
              <Tag className="rw-icon" aria-hidden />
              {assignedTags.length === 0 ? (
                <span className="rw-chip__meta">No tags assigned</span>
              ) : (
                assignedTags.map((tag) => (
                  <span
                    key={tag.id}
                    className="rw-memory-tag-pill"
                    data-testid="bot-memory-detail-tag"
                    data-tag-name={tag.name}
                  >
                    <span>#{tag.name}</span>
                    <button
                      type="button"
                      className="rw-memory-tag-pill__remove"
                      aria-label={`Remove tag #${tag.name}`}
                      data-testid="bot-memory-detail-tag-remove"
                      disabled={degraded || tagBusy}
                      onClick={() => void handleRemoveDetailTag(tag.id)}
                    >
                      <X className="rw-icon-xs" aria-hidden />
                    </button>
                  </span>
                ))
              )}
            </div>
            {!degraded && unassignedTags.length > 0 && (
              <div className="rw-memory-tag-form">
                <select
                  className="rw-input"
                  aria-label="Assign tag"
                  data-testid="bot-memory-detail-tag-select"
                  value={selectedTagIdToAdd}
                  disabled={tagBusy}
                  onChange={(e) => setSelectedTagIdToAdd(e.target.value)}
                >
                  <option value="">Assign tag…</option>
                  {unassignedTags.map((tag) => (
                    <option key={tag.id} value={String(tag.id)}>
                      #{tag.name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="rw-btn rw-btn--sm"
                  disabled={tagBusy || !selectedTagIdToAdd}
                  data-testid="bot-memory-detail-tag-add"
                  onClick={() => void handleAssignDetailTag()}
                >
                  Assign
                </button>
              </div>
            )}
          </section>
          <div className="rw-skill-detail__content" data-testid="bot-memory-detail-content">
            <MarkdownContent source={selectedMemory.content} memoryLinks={memoryLinks} />
          </div>
          {outgoingLinks.length > 0 && (
            <section className="rw-memory-links-section" data-testid="bot-memory-detail-links">
              <div className="rw-field__label">
                <Link2 className="rw-icon-xs" aria-hidden /> Outgoing wikilinks ({outgoingLinks.length})
              </div>
              <ul className="rw-memory-links-list">
                {outgoingLinks.map((link) => (
                  <li
                    key={`${link.normalizedTarget}:${link.label ?? ''}`}
                    data-testid="bot-memory-outgoing-link"
                    data-link-status={link.status}
                  >
                    {link.status === 'resolved' && link.resolvedId !== null ? (
                      <button
                        type="button"
                        className="rw-memory-link-btn"
                        onClick={() => setSelectedMemoryId(link.resolvedId!)}
                      >
                        <span>{link.label ?? link.resolvedName ?? link.target}</span>
                        {link.label && <span className="rw-chip__meta">→ {link.resolvedName}</span>}
                      </button>
                    ) : (
                      <span className="rw-memory-link-unresolved">
                        <AlertTriangle className="rw-icon-xs" aria-hidden />
                        <span>{link.label ?? link.target}</span>
                        <span className="rw-chip__meta">unresolved</span>
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </div>
    )
  }

  if (selectedLocalSkill && !editing) {
    const linkedAtts = attachmentsByKnowledgeId.get(selectedLocalSkill.id) ?? EMPTY_ATTACHMENTS
    return (
      <div className="rw-subview" data-testid="bot-knowledge-view">
        <div className="rw-subview__head" data-testid="bot-skill-detail-header">
          <button
            type="button"
            className="rw-btn rw-btn--ghost rw-btn--sm"
            data-testid="bot-skill-detail-back"
            onClick={() => setSelectedLocalSkillId(null)}
          >
            <ArrowLeft className="rw-icon" aria-hidden />
            <span>Knowledge</span>
          </button>
          <div className="rw-subview__meta">
            <span className="rw-pill rw-pill--skill">Skill</span>
            <span className="rw-knowledge-item__name" data-testid="bot-skill-detail-name">
              {selectedLocalSkill.name ?? `Skill #${selectedLocalSkill.id}`}
            </span>
          </div>
          <div className="rw-knowledge-item__actions">
            <button
              type="button"
              className="rw-btn rw-btn--sm"
              disabled={degraded}
              data-testid="bot-skill-copy-to-library"
              onClick={() => void handleCopyToLibrary(selectedLocalSkill)}
            >
              <BookMarked className="rw-icon" aria-hidden />
              <span>Copy to Library</span>
            </button>
            <button
              type="button"
              className="rw-btn rw-btn--sm"
              disabled={degraded}
              data-testid="bot-skill-detail-edit"
              onClick={() => setEditing({ mode: 'edit', skill: selectedLocalSkill })}
            >
              <Pencil className="rw-icon" aria-hidden />
              <span>Edit</span>
            </button>
            <button
              type="button"
              className="rw-icon-btn rw-icon-btn--danger"
              aria-label="Remove skill"
              disabled={degraded}
              data-testid="bot-skill-detail-remove"
              onClick={() => onRequestDelete(selectedLocalSkill)}
            >
              <Trash2 className="rw-icon" aria-hidden />
            </button>
          </div>
        </div>
        <div className="rw-subview__body rw-skill-detail" data-testid="bot-skill-detail">
          {selectedLocalSkill.description && (
            <p className="rw-skill-detail__desc selectable" data-testid="bot-skill-detail-description">
              {selectedLocalSkill.description}
            </p>
          )}
          {linkedAtts.length > 0 && (
            <section className="rw-skill-detail__section" data-testid="bot-skill-detail-attachments">
              <div className="rw-field__label">Attachments ({linkedAtts.length})</div>
              <ul className="rw-skill-att-list">
                {linkedAtts.map((att) => {
                  const scriptRuntime = detectSkillScriptRuntime(att.originalName)
                  return (
                    <li key={att.id} className="rw-chip" data-testid="bot-skill-detail-attachment">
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
                    </li>
                  )
                })}
              </ul>
            </section>
          )}
          <div className="rw-skill-detail__content" data-testid="bot-skill-detail-content">
            <MarkdownContent source={selectedLocalSkill.content} />
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="rw-subview" data-testid="bot-knowledge-view">
      <div className="rw-subview__head">
        <button type="button" className="rw-btn rw-btn--ghost rw-btn--sm" data-testid="bot-knowledge-back" onClick={onBack}>
          <ArrowLeft className="rw-icon" aria-hidden />
          <span>Back to chat</span>
        </button>
        <div className="rw-subview__meta">
          <BookOpen className="rw-icon" aria-hidden />
          <span>Knowledge</span>
          <span className="rw-subview__count" data-testid="bot-knowledge-count">
            {counts.all}
          </span>
        </div>
        {!editing && (
          <div className="rw-knowledge-item__actions">
            <button
              type="button"
              className="rw-btn rw-btn--sm"
              disabled={degraded}
              data-testid="bot-knowledge-new-memory"
              onClick={() => setEditing({ mode: 'new-memory' })}
            >
              <Plus className="rw-icon" aria-hidden />
              <span>New memory</span>
            </button>
            <button
              type="button"
              className="rw-btn rw-btn--primary rw-btn--sm"
              disabled={degraded}
              data-testid="bot-knowledge-new-skill"
              onClick={() => setEditing({ mode: 'new' })}
            >
              <Plus className="rw-icon" aria-hidden />
              <span>New skill</span>
            </button>
          </div>
        )}
      </div>

      {editing?.mode === 'new-memory' || editing?.mode === 'edit-memory' ? (
        <div className="rw-subview__body">
          <MemoryEditorForm
            key={editingMemory ? `edit-memory-${editingMemory.id}` : 'new-memory'}
            botId={bot.id}
            memory={editingMemory}
            availableTags={memoryTags}
            onCancel={() => setEditing(null)}
            onSaved={(saved) => {
              setEditing(null)
              setSelectedMemoryId(saved.id)
              void loadBotKnowledge(bot.id, { force: true })
            }}
          />
        </div>
      ) : editing ? (
        <div className="rw-subview__body">
          <SkillEditorForm
            key={editingSkill ? `edit-${editingSkill.id}` : 'new'}
            botId={bot.id}
            skill={editingSkill}
            existingAttachments={
              editingSkill ? (attachmentsByKnowledgeId.get(editingSkill.id) ?? EMPTY_ATTACHMENTS) : EMPTY_ATTACHMENTS
            }
            onCancel={() => setEditing(null)}
            onSaved={() => {
              setEditing(null)
              void loadBotKnowledge(bot.id, { force: true })
              void loadBotAttachments(bot.id, { force: true })
            }}
          />
        </div>
      ) : (
        <>
          <div className="rw-knowledge-toolbar">
            <div className="rw-search-box">
              <Search className="rw-icon" aria-hidden />
              <input
                type="search"
                className="rw-search-box__input"
                data-testid="bot-knowledge-search"
                placeholder="Search rules, skills, and memories…"
                aria-label="Search knowledge"
                value={searchText}
                onChange={(e) => {
                  setSearchText(e.target.value)
                  setExpanded(false)
                }}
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
            <div className="rw-filter-chips" role="tablist" aria-label="Filter knowledge by kind">
              {(
                [
                  { id: 'all', label: 'All', count: counts.all },
                  { id: 'rule', label: 'Rules', count: counts.rule },
                  { id: 'skill', label: 'Skills', count: counts.skill },
                  { id: 'memory', label: 'Memories', count: counts.memory },
                ] as const
              ).map((chip) => (
                <button
                  key={chip.id}
                  type="button"
                  role="tab"
                  aria-selected={filter === chip.id}
                  className={cx('rw-filter-chip', filter === chip.id && 'rw-filter-chip--active')}
                  data-testid={`bot-knowledge-filter-${chip.id}`}
                  onClick={() => {
                    setFilter(chip.id)
                    setExpanded(false)
                  }}
                >
                  <span>{chip.label}</span>
                  <span className="rw-filter-chip__count">{chip.count}</span>
                </button>
              ))}
            </div>

            {(filter === 'memory' || (filter === 'all' && memoryTags.length > 0)) && (
              <div className="rw-memory-tags-bar" data-testid="bot-memory-tags-bar">
                <div className="rw-memory-tags-chips">
                  <Tag className="rw-icon-xs" aria-hidden />
                  {memoryTags.map((tag) => {
                    const active = selectedTagFilter.includes(tag.name)
                    return (
                      <button
                        key={tag.id}
                        type="button"
                        aria-pressed={active}
                        className={cx('rw-memory-tag-chip', active && 'rw-memory-tag-chip--active')}
                        data-testid="bot-memory-tag-filter"
                        data-tag-name={tag.name}
                        onClick={() => toggleTagFilter(tag.name)}
                      >
                        <span>#{tag.name}</span>
                        <span className="rw-filter-chip__count">{tag.memoryCount}</span>
                      </button>
                    )
                  })}
                  {selectedTagFilter.length > 0 && (
                    <button
                      type="button"
                      className="rw-btn rw-btn--ghost rw-btn--sm"
                      data-testid="bot-memory-tag-filter-clear"
                      onClick={() => setSelectedTagFilter([])}
                    >
                      Clear tags
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  className="rw-btn rw-btn--sm"
                  data-testid="bot-memory-manage-tags-toggle"
                  aria-expanded={tagManagerOpen}
                  onClick={() => {
                    setTagManagerOpen((prev) => !prev)
                    setTagActionError(null)
                  }}
                >
                  Manage tags ({memoryTags.length})
                </button>
              </div>
            )}

            {tagManagerOpen && (filter === 'memory' || filter === 'all') && (
              <div className="rw-memory-tags-manager" data-testid="bot-memory-tags-manager">
                <form className="rw-memory-tag-form" onSubmit={(e) => void handleCreateTag(e)}>
                  <input
                    type="text"
                    className="rw-input"
                    data-testid="bot-memory-tag-create-input"
                    value={newTagName}
                    onChange={(e) => setNewTagName(e.target.value)}
                    placeholder={`New tag name (≤${BOT_MEMORY_TAG_MAX_CHARS} chars)`}
                    disabled={degraded || tagBusy}
                  />
                  <button
                    type="submit"
                    className="rw-btn rw-btn--primary rw-btn--sm"
                    disabled={degraded || tagBusy || !newTagName.trim()}
                    data-testid="bot-memory-tag-create-submit"
                  >
                    Create tag
                  </button>
                </form>
                {tagActionError && (
                  <div className="rw-field__warning" role="alert" data-testid="bot-memory-tag-error">
                    {tagActionError}
                  </div>
                )}
                {memoryTags.length === 0 ? (
                  <div className="rw-chip__meta">No tags created yet.</div>
                ) : (
                  <ul className="rw-memory-tags-list">
                    {memoryTags.map((tag) => {
                      const isRenaming = renamingTagId === tag.id
                      return (
                        <li
                          key={tag.id}
                          className="rw-memory-tag-row"
                          data-testid="bot-memory-tag-row"
                          data-tag-id={tag.id}
                          data-tag-name={tag.name}
                        >
                          {isRenaming ? (
                            <div className="rw-memory-tag-form" style={{ width: '100%' }}>
                              <input
                                type="text"
                                className="rw-input"
                                data-testid="bot-memory-tag-rename-input"
                                value={renamingTagName}
                                onChange={(e) => setRenamingTagName(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault()
                                    void handleRenameTagSave(tag.id)
                                  } else if (e.key === 'Escape') {
                                    setRenamingTagId(null)
                                  }
                                }}
                                disabled={tagBusy}
                                autoFocus
                              />
                              <button
                                type="button"
                                className="rw-icon-btn"
                                aria-label="Save tag name"
                                data-testid="bot-memory-tag-rename-save"
                                disabled={tagBusy}
                                onClick={() => void handleRenameTagSave(tag.id)}
                              >
                                <Check className="rw-icon" aria-hidden />
                              </button>
                              <button
                                type="button"
                                className="rw-icon-btn"
                                aria-label="Cancel rename"
                                onClick={() => setRenamingTagId(null)}
                              >
                                <X className="rw-icon" aria-hidden />
                              </button>
                            </div>
                          ) : (
                            <>
                              <span className="rw-memory-tag-row__name">#{tag.name}</span>
                              <span className="rw-memory-tag-row__count">
                                {tag.memoryCount} {tag.memoryCount === 1 ? 'memory' : 'memories'}
                              </span>
                              <div className="rw-knowledge-item__actions">
                                <button
                                  type="button"
                                  className="rw-icon-btn"
                                  aria-label={`Rename tag #${tag.name}`}
                                  disabled={degraded || tagBusy}
                                  data-testid="bot-memory-tag-rename-btn"
                                  onClick={() => {
                                    setRenamingTagId(tag.id)
                                    setRenamingTagName(tag.name)
                                    setTagActionError(null)
                                  }}
                                >
                                  <Pencil className="rw-icon" aria-hidden />
                                </button>
                                <button
                                  type="button"
                                  className="rw-icon-btn rw-icon-btn--danger"
                                  aria-label={`Delete tag #${tag.name}`}
                                  disabled={degraded || tagBusy}
                                  data-testid="bot-memory-tag-delete-btn"
                                  onClick={() => requestDeleteTag(tag)}
                                >
                                  <Trash2 className="rw-icon" aria-hidden />
                                </button>
                              </div>
                            </>
                          )}
                        </li>
                      )
                    })}
                  </ul>
                )}
              </div>
            )}
          </div>

          <div className="rw-subview__body">
            {!loaded && loadError ? (
              <div className="rw-empty rw-empty--error" data-testid="bot-knowledge-error">
                <strong>Could not load knowledge</strong>
                <p>{loadError}</p>
                <button
                  type="button"
                  className="rw-btn rw-btn--sm"
                  data-testid="bot-knowledge-retry"
                  onClick={() => void loadBotKnowledge(bot.id, { force: true })}
                >
                  Retry
                </button>
              </div>
            ) : !loaded || (loading && allItems.length === 0) ? (
              <div className="rw-empty" data-testid="bot-knowledge-loading">
                Loading knowledge…
              </div>
            ) : searching && searchResults === null ? (
              <div className="rw-empty">Searching…</div>
            ) : displayedItems.length === 0 && filteredIncludedSharedSkills.length === 0 ? (
              <div className="rw-empty">
                <strong>
                  {trimmedQuery || activeTagFilter.length > 0
                    ? 'No matching knowledge'
                    : filter === 'memory'
                      ? 'No memories saved yet'
                      : 'No knowledge saved yet'}
                </strong>
                <p>
                  {trimmedQuery || activeTagFilter.length > 0
                    ? `No entries matched${trimmedQuery ? ` “${trimmedQuery}”` : ''}${activeTagFilter.length > 0 ? ` with ${activeTagFilter.map((t) => `#${t}`).join(', ')}` : ''}.`
                    : filter === 'memory'
                      ? 'Create a memory with New memory or let the bot save long-form notes with save_memory.'
                      : 'Create a skill or memory above, include a skill from the Skill Library below, or let the bot save rules, skills, and memories during conversation.'}
                </p>
              </div>
            ) : (
              <>
                <ul className="rw-knowledge-list" data-testid="bot-knowledge-list">
                  {filteredIncludedSharedSkills.map((entry) => {
                    const isExternal = entry.source === 'external'
                    const isAllBots = entry.includedViaAllBots
                    return (
                      <li
                        key={`shared-${entry.source}-${entry.id}`}
                        className="rw-knowledge-item rw-knowledge-item--clickable"
                        data-testid="bot-knowledge-item"
                        data-knowledge-kind="skill"
                        data-skill-source={entry.source}
                        data-skill-id={entry.id}
                      >
                        <button
                          type="button"
                          className="rw-knowledge-item__trigger"
                          data-testid="bot-knowledge-open-shared"
                          onClick={() => setSelectedSharedRef({ source: entry.source, id: entry.id })}
                        >
                          <span className="rw-knowledge-item__icon" aria-hidden>
                            {isExternal ? <Globe className="rw-icon" /> : <BookMarked className="rw-icon" />}
                          </span>
                          <span className="rw-knowledge-item__main">
                            <span className="rw-knowledge-item__meta">
                              <span
                                className={cx('rw-pill', isExternal ? 'rw-pill--external' : 'rw-pill--library')}
                                data-testid="bot-knowledge-source-badge"
                              >
                                {isExternal ? 'External' : 'Library'}
                              </span>
                              {isAllBots && (
                                <span className="rw-pill rw-pill--all-bots" data-testid="bot-knowledge-all-bots-badge">
                                  Included via all bots
                                </span>
                              )}
                              {!isExternal && entry.amendment && (
                                <span className="rw-pill rw-pill--amended" data-testid="bot-knowledge-amended-badge">
                                  Amended
                                </span>
                              )}
                              <span className="rw-knowledge-item__name" data-testid="bot-knowledge-skill-name">
                                {entry.name ?? entry.relativePath}
                              </span>
                              {entry.attachmentCount > 0 && (
                                <span className="rw-pill">
                                  <Paperclip className="rw-icon-xs" aria-hidden />
                                  {entry.attachmentCount}
                                </span>
                              )}
                            </span>
                            <span className="rw-knowledge-item__content" data-testid="bot-knowledge-description">
                              {entry.description || entry.relativePath || ''}
                            </span>
                          </span>
                        </button>
                        <div className="rw-knowledge-item__actions">
                          {!isExternal && (
                            <button
                              type="button"
                              className="rw-icon-btn"
                              aria-label={`Duplicate ${entry.name ?? 'skill'} to bot`}
                              title="Duplicate to bot"
                              disabled={degraded}
                              data-testid="bot-knowledge-shared-duplicate"
                              onClick={() => void handleDuplicateToBot(entry)}
                            >
                              <Copy className="rw-icon" aria-hidden />
                            </button>
                          )}
                          <button
                            type="button"
                            className="rw-icon-btn rw-icon-btn--danger"
                            aria-label={entry.includeInAllBots ? 'Opt out for this bot' : 'Remove from bot'}
                            title={entry.includeInAllBots ? 'Opt out for this bot' : 'Remove from bot'}
                            disabled={degraded}
                            data-testid="bot-knowledge-shared-remove"
                            onClick={() => requestRemoveSharedFromBot(entry)}
                          >
                            <Unlink className="rw-icon" aria-hidden />
                          </button>
                        </div>
                      </li>
                    )
                  })}
                  {visibleItems.map((item) => {
                    const isSkill = item.kind === 'skill'
                    const isMemory = item.kind === 'memory'
                    const linkedAtts = attachmentsByKnowledgeId.get(item.id) ?? EMPTY_ATTACHMENTS
                    const unresolvedCount = isMemory ? (unresolvedCountByMemoryId.get(item.id) ?? 0) : 0
                    const itemTags = isMemory ? (item.tags ?? []) : []
                    return (
                      <li
                        key={item.id}
                        className={cx(
                          'rw-knowledge-item',
                          (isSkill || isMemory) && 'rw-knowledge-item--clickable',
                        )}
                        data-testid="bot-knowledge-item"
                        data-knowledge-id={item.id}
                        data-knowledge-kind={item.kind}
                      >
                        {isMemory ? (
                          <button
                            type="button"
                            className="rw-knowledge-item__trigger"
                            data-testid="bot-knowledge-open-memory"
                            aria-label={`View memory ${item.name ?? `#${item.id}`}`}
                            onClick={() => setSelectedMemoryId(item.id)}
                          >
                            <span className="rw-knowledge-item__icon" aria-hidden>
                              <FileText className="rw-icon" />
                            </span>
                            <span className="rw-knowledge-item__main">
                              <span className="rw-knowledge-item__meta">
                                <span className="rw-pill rw-pill--memory" data-testid="bot-knowledge-kind-badge">
                                  Memory
                                </span>
                                {item.name && (
                                  <span className="rw-knowledge-item__name" data-testid="bot-knowledge-memory-title">
                                    {item.name}
                                  </span>
                                )}
                                {unresolvedCount > 0 && (
                                  <span className="rw-pill rw-pill--warn" data-testid="bot-knowledge-unresolved-badge">
                                    {unresolvedCount} unresolved {unresolvedCount === 1 ? 'link' : 'links'}
                                  </span>
                                )}
                              </span>
                              {item.description && (
                                <span className="rw-knowledge-item__content" data-testid="bot-knowledge-description">
                                  {item.description}
                                </span>
                              )}
                              {itemTags.length > 0 && (
                                <span className="rw-memory-tags-chips">
                                  {itemTags.map((tag) => (
                                    <span
                                      key={tag.id}
                                      className="rw-pill"
                                      data-testid="bot-knowledge-memory-tag"
                                    >
                                      #{tag.name}
                                    </span>
                                  ))}
                                </span>
                              )}
                            </span>
                          </button>
                        ) : isSkill ? (
                          <button
                            type="button"
                            className="rw-knowledge-item__trigger"
                            data-testid="bot-knowledge-open"
                            aria-label={`View skill ${item.name ?? `#${item.id}`}`}
                            onClick={() => setSelectedLocalSkillId(item.id)}
                          >
                            <span className="rw-knowledge-item__icon" aria-hidden>
                              <Sparkles className="rw-icon" />
                            </span>
                            <span className="rw-knowledge-item__main">
                              <span className="rw-knowledge-item__meta">
                                <span className="rw-pill rw-pill--skill" data-testid="bot-knowledge-kind-badge">
                                  Skill
                                </span>
                                {item.name && (
                                  <span className="rw-knowledge-item__name" data-testid="bot-knowledge-skill-name">
                                    {item.name}
                                  </span>
                                )}
                                {linkedAtts.length > 0 && (
                                  <span className="rw-pill" data-testid="bot-knowledge-att-count">
                                    <Paperclip className="rw-icon-xs" aria-hidden />
                                    {linkedAtts.length}
                                  </span>
                                )}
                              </span>
                              <span className="rw-knowledge-item__content" data-testid="bot-knowledge-description">
                                {item.description || item.content}
                              </span>
                            </span>
                          </button>
                        ) : (
                          <>
                            <span className="rw-knowledge-item__icon" aria-hidden>
                              <ScrollText className="rw-icon" />
                            </span>
                            <div className="rw-knowledge-item__main">
                              <div className="rw-knowledge-item__meta">
                                <span className="rw-pill rw-pill--rule" data-testid="bot-knowledge-kind-badge">
                                  Rule
                                </span>
                              </div>
                              <div
                                className="rw-knowledge-item__content selectable"
                                data-testid="bot-knowledge-content"
                              >
                                {item.content}
                              </div>
                            </div>
                          </>
                        )}
                        <div className="rw-knowledge-item__actions">
                          {item.sourceMessageId !== null && (
                            <button
                              type="button"
                              className="rw-icon-btn"
                              aria-label="Jump to source message"
                              data-testid="bot-knowledge-jump"
                              onClick={() => onJumpToMessage(item.sourceMessageId!)}
                            >
                              <MessageSquare className="rw-icon" aria-hidden />
                            </button>
                          )}
                          {isSkill && (
                            <>
                              <button
                                type="button"
                                className="rw-icon-btn"
                                aria-label={`Copy ${item.name ?? 'skill'} to Skill Library`}
                                title="Copy to Skill Library"
                                disabled={degraded}
                                data-testid="bot-knowledge-copy-to-library"
                                onClick={() => void handleCopyToLibrary(item)}
                              >
                                <BookMarked className="rw-icon" aria-hidden />
                              </button>
                              <button
                                type="button"
                                className="rw-icon-btn"
                                aria-label={`Edit ${item.name ?? 'skill'}`}
                                data-testid="bot-knowledge-edit"
                                onClick={() => setEditing({ mode: 'edit', skill: item })}
                              >
                                <Pencil className="rw-icon" aria-hidden />
                              </button>
                            </>
                          )}
                          {isMemory && (
                            <button
                              type="button"
                              className="rw-icon-btn"
                              aria-label={`Edit ${item.name ?? 'memory'}`}
                              disabled={degraded}
                              data-testid="bot-knowledge-edit"
                              onClick={() => setEditing({ mode: 'edit-memory', memory: item })}
                            >
                              <Pencil className="rw-icon" aria-hidden />
                            </button>
                          )}
                          <button
                            type="button"
                            className="rw-icon-btn rw-icon-btn--danger"
                            aria-label={isSkill ? 'Remove skill' : isMemory ? 'Remove memory' : 'Remove rule'}
                            data-testid="bot-knowledge-delete"
                            onClick={() => onRequestDelete(item)}
                          >
                            <Trash2 className="rw-icon" aria-hidden />
                          </button>
                        </div>
                      </li>
                    )
                  })}
                </ul>
                {hasOverflow && (
                  <button
                    type="button"
                    className="rw-btn rw-btn--ghost rw-btn--full"
                    data-testid="bot-knowledge-show-more"
                    onClick={() => setExpanded((prev) => !prev)}
                  >
                    {expanded ? 'Show less' : `Show more (${hiddenCount} more)`}
                  </button>
                )}
              </>
            )}

            {filter !== 'rule' && filter !== 'memory' && activeTagFilter.length === 0 && (
              <section
                className="rw-library-picker"
                aria-label="Library skills"
                data-testid="bot-library-skills-section"
              >
                <div className="rw-library-picker__head">
                  <span className="rw-library-picker__title">
                    <BookMarked className="rw-icon" aria-hidden />
                    <span>Library skills</span>
                    <span className="rw-pill">
                      {includedSharedSkills.length} / {skillInclusions.length}
                    </span>
                  </span>
                  {onOpenSkillLibrary && (
                    <button
                      type="button"
                      className="rw-btn rw-btn--sm"
                      data-testid="bot-knowledge-open-library"
                      onClick={() => onOpenSkillLibrary(null)}
                    >
                      <BookMarked className="rw-icon" aria-hidden />
                      <span>Manage Library</span>
                    </button>
                  )}
                </div>

                {inclusionError && (
                  <div className="rw-form-error" role="alert" data-testid="bot-library-inclusion-error">
                    {inclusionError}
                  </div>
                )}

                {skillInclusions.length === 0 ? (
                  <p className="rw-field__hint">No skills in the profile Skill Library yet.</p>
                ) : (
                  <ul className="rw-knowledge-list" data-testid="bot-library-skills-list">
                    {skillInclusions.map((entry) => {
                      const key = `${entry.source}:${entry.id}`
                      const busy = inclusionBusyKey === key
                      const isExternal = entry.source === 'external'
                      const unavailable = Boolean(entry.status && entry.status !== 'valid')
                      const hasConflict = Boolean(entry.conflictReason)
                      return (
                        <li
                          key={key}
                          className="rw-knowledge-item"
                          data-testid="bot-library-picker-item"
                          data-skill-source={entry.source}
                          data-skill-id={entry.id}
                          data-included={entry.effective ? 'true' : 'false'}
                          data-mode={entry.mode}
                        >
                          <div className="rw-knowledge-item__main">
                            <div className="rw-knowledge-item__meta">
                              <span className={cx('rw-pill', isExternal ? 'rw-pill--external' : 'rw-pill--library')}>
                                {isExternal ? 'External' : 'Library'}
                              </span>
                              <span className="rw-knowledge-item__name">{entry.name ?? entry.relativePath}</span>
                              {entry.includedViaAllBots && (
                                <span className="rw-pill rw-pill--all-bots">Included via all bots</span>
                              )}
                              {entry.mode === 'exclude' && <span className="rw-pill rw-pill--warn">Opted out</span>}
                              {!isExternal && entry.amendment && (
                                <span
                                  className={cx(
                                    'rw-pill',
                                    entry.effective ? 'rw-pill--amended' : 'rw-pill--amended-inactive',
                                  )}
                                  data-testid={
                                    entry.effective
                                      ? 'bot-library-picker-amended-badge'
                                      : 'bot-library-picker-amended-inactive-badge'
                                  }
                                >
                                  {entry.effective ? 'Amended' : 'Amended (inactive)'}
                                </span>
                              )}
                              {unavailable && <span className="rw-pill rw-pill--failed">{entry.status}</span>}
                              {hasConflict && <span className="rw-pill rw-pill--warn">Conflict</span>}
                            </div>
                            {entry.description && <div className="rw-knowledge-item__content">{entry.description}</div>}
                            {entry.conflictReason && (
                              <div className="rw-form-error" data-testid="bot-library-picker-conflict">
                                <ShieldAlert className="rw-icon-xs" aria-hidden /> {entry.conflictReason}
                              </div>
                            )}
                          </div>
                          <div className="rw-knowledge-item__actions">
                            {entry.includeInAllBots ? (
                              entry.mode === 'exclude' ? (
                                <>
                                  <button
                                    type="button"
                                    className="rw-btn rw-btn--sm"
                                    disabled={busy || degraded || unavailable}
                                    data-testid="bot-library-reset-inherit"
                                    onClick={() => handleSetInclusion(entry, 'inherit')}
                                  >
                                    Inherit
                                  </button>
                                  <button
                                    type="button"
                                    className="rw-btn rw-btn--primary rw-btn--sm"
                                    disabled={busy || degraded || unavailable}
                                    data-testid="bot-library-include-btn"
                                    onClick={() => handleSetInclusion(entry, 'include')}
                                  >
                                    Include
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  className="rw-btn rw-btn--sm"
                                  disabled={busy || degraded}
                                  data-testid="bot-library-opt-out-btn"
                                  onClick={() => requestRemoveSharedFromBot(entry)}
                                >
                                  Opt out
                                </button>
                              )
                            ) : entry.effective ? (
                              <button
                                type="button"
                                className="rw-btn rw-btn--sm"
                                disabled={busy || degraded}
                                data-testid="bot-library-remove-btn"
                                onClick={() => requestRemoveSharedFromBot(entry)}
                              >
                                Remove
                              </button>
                            ) : (
                              <>
                                {entry.mode === 'exclude' && (
                                  <button
                                    type="button"
                                    className="rw-btn rw-btn--sm"
                                    disabled={busy || degraded}
                                    data-testid="bot-library-reset-inherit"
                                    onClick={() => handleSetInclusion(entry, 'inherit')}
                                  >
                                    Inherit
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="rw-btn rw-btn--primary rw-btn--sm"
                                  disabled={busy || degraded || unavailable}
                                  data-testid="bot-library-include-btn"
                                  onClick={() => handleSetInclusion(entry, 'include')}
                                >
                                  Include
                                </button>
                              </>
                            )}
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </section>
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
    </div>
  )
}
