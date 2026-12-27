/**
 * Per-bot Knowledge (rules + skills) subview for the Remote Web client.
 * Supports debounced FTS search, kind filter chips (All · Rules · Skills),
 * Show more/less collapse, inline Skill editor with file uploads,
 * source-message jump, and confirmed delete.
 */
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import {
  ArrowLeft,
  BookOpen,
  MessageSquare,
  Paperclip,
  Pencil,
  Plus,
  ScrollText,
  Search,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from 'lucide-react'
import {
  BOT_SKILL_DESCRIPTION_MAX_CHARS,
  BOT_SKILL_SCRIPT_EXTENSIONS,
  detectSkillScriptRuntime,
  formatAttachmentBytes,
  normalizeSkillDescription,
  skillContentError,
  skillNameError,
  skillScriptRuntimeLabel,
  validateSkillDescription,
  type BotKnowledgeItem,
  type BotKnowledgeKind,
} from '@shared/bots'
import type {
  RemoteWebAttachmentRecord,
  RemoteWebBotSummary,
  RemoteWebUploadedAttachment,
} from '@shared/remoteWeb'
import { cx } from '@renderer/util/cx'
import { remoteApi, remoteErrorMessage } from '../api'
import { useRemoteBots } from '../store'

const INITIAL_VISIBLE_ITEMS = 5
const SEARCH_DEBOUNCE_MS = 180
const EMPTY_KNOWLEDGE: BotKnowledgeItem[] = []
const EMPTY_ATTACHMENTS: RemoteWebAttachmentRecord[] = []

type KnowledgeFilter = 'all' | BotKnowledgeKind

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
            Single-line summary rendered verbatim in AGENTS.md (≤{BOT_SKILL_DESCRIPTION_MAX_CHARS} chars).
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

export function KnowledgeSubView({
  bot,
  onBack,
  onJumpToMessage,
  onRequestDelete,
}: {
  bot: RemoteWebBotSummary
  onBack: () => void
  onJumpToMessage: (messageId: number) => void
  onRequestDelete: (item: BotKnowledgeItem) => void
}) {
  const allItems = useRemoteBots((state) => state.knowledgeByBot[bot.id] ?? EMPTY_KNOWLEDGE)
  const loaded = useRemoteBots((state) => Boolean(state.knowledgeLoadedByBot[bot.id]))
  const loading = useRemoteBots((state) => Boolean(state.knowledgeLoadingByBot[bot.id]))
  const loadError = useRemoteBots((state) => state.knowledgeErrorByBot[bot.id] ?? null)
  const allAttachments = useRemoteBots((state) => state.attachmentsByBot[bot.id] ?? EMPTY_ATTACHMENTS)
  const attachmentsLoaded = useRemoteBots((state) => Boolean(state.attachmentsLoadedByBot[bot.id]))
  const attachmentsLoading = useRemoteBots((state) => Boolean(state.attachmentsLoadingByBot[bot.id]))
  const attachmentsError = useRemoteBots((state) => state.attachmentsErrorByBot[bot.id] ?? null)
  const loadBotKnowledge = useRemoteBots((state) => state.loadBotKnowledge)
  const loadBotAttachments = useRemoteBots((state) => state.loadBotAttachments)

  const [filter, setFilter] = useState<KnowledgeFilter>('all')
  const [searchText, setSearchText] = useState('')
  const [searchResults, setSearchResults] = useState<BotKnowledgeItem[] | null>(null)
  const [searching, setSearching] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [editing, setEditing] = useState<{ mode: 'new' } | { mode: 'edit'; skill: BotKnowledgeItem } | null>(null)

  useEffect(() => {
    setExpanded(false)
    setFilter('all')
    setSearchText('')
    setSearchResults(null)
    setEditing(null)
  }, [bot.id])

  useEffect(() => {
    if (!loaded && !loading && !loadError) {
      void loadBotKnowledge(bot.id)
    }
  }, [bot.id, loaded, loading, loadError, loadBotKnowledge])

  const needsSkillAttachments = editing !== null || allItems.some((item) => item.kind === 'skill')
  useEffect(() => {
    if (needsSkillAttachments && !attachmentsLoaded && !attachmentsLoading && !attachmentsError) {
      void loadBotAttachments(bot.id)
    }
  }, [bot.id, needsSkillAttachments, attachmentsLoaded, attachmentsLoading, attachmentsError, loadBotAttachments])

  const trimmedQuery = searchText.trim()

  useEffect(() => {
    if (!trimmedQuery) {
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
          query: trimmedQuery,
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
    }, SEARCH_DEBOUNCE_MS)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [bot.id, filter, trimmedQuery, allItems])

  const counts = useMemo(() => {
    let rules = 0
    let skills = 0
    for (const item of allItems) {
      if (item.kind === 'skill') skills++
      else rules++
    }
    return { all: allItems.length, rule: rules, skill: skills }
  }, [allItems])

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
    if (trimmedQuery) return searchResults ?? []
    if (filter === 'all') return allItems
    return allItems.filter((item) => item.kind === filter)
  }, [trimmedQuery, searchResults, filter, allItems])

  const hasOverflow = !trimmedQuery && displayedItems.length > INITIAL_VISIBLE_ITEMS
  const visibleItems = expanded || !hasOverflow ? displayedItems : displayedItems.slice(0, INITIAL_VISIBLE_ITEMS)
  const hiddenCount = Math.max(0, displayedItems.length - INITIAL_VISIBLE_ITEMS)
  const editingSkill = editing?.mode === 'edit' ? editing.skill : null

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
          <button
            type="button"
            className="rw-btn rw-btn--primary rw-btn--sm"
            data-testid="bot-knowledge-new-skill"
            onClick={() => setEditing({ mode: 'new' })}
          >
            <Plus className="rw-icon" aria-hidden />
            <span>New skill</span>
          </button>
        )}
      </div>

      {editing ? (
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
                placeholder="Search rules and skills…"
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
            ) : displayedItems.length === 0 ? (
              <div className="rw-empty">
                <strong>{trimmedQuery ? 'No matching knowledge' : 'No knowledge saved yet'}</strong>
                <p>
                  {trimmedQuery
                    ? `No entries matched “${trimmedQuery}”.`
                    : 'Create a skill with New skill or let the bot save rules and skills during conversation.'}
                </p>
              </div>
            ) : (
              <>
                <ul className="rw-knowledge-list" data-testid="bot-knowledge-list">
                  {visibleItems.map((item) => {
                    const isSkill = item.kind === 'skill'
                    const linkedAtts = attachmentsByKnowledgeId.get(item.id) ?? EMPTY_ATTACHMENTS
                    return (
                      <li
                        key={item.id}
                        className="rw-knowledge-item"
                        data-testid="bot-knowledge-item"
                        data-knowledge-id={item.id}
                        data-knowledge-kind={item.kind}
                      >
                        <span className="rw-knowledge-item__icon" aria-hidden>
                          {isSkill ? <Sparkles className="rw-icon" /> : <ScrollText className="rw-icon" />}
                        </span>
                        <div className="rw-knowledge-item__main">
                          <div className="rw-knowledge-item__meta">
                            <span
                              className={cx('rw-pill', isSkill ? 'rw-pill--skill' : 'rw-pill--rule')}
                              data-testid="bot-knowledge-kind-badge"
                            >
                              {isSkill ? 'Skill' : 'Rule'}
                            </span>
                            {isSkill && item.name && (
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
                          </div>
                          <div
                            className="rw-knowledge-item__content selectable"
                            data-testid={isSkill ? 'bot-knowledge-description' : 'bot-knowledge-content'}
                          >
                            {isSkill ? item.description || item.content : item.content}
                          </div>
                        </div>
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
                            <button
                              type="button"
                              className="rw-icon-btn"
                              aria-label={`Edit ${item.name ?? 'skill'}`}
                              data-testid="bot-knowledge-edit"
                              onClick={() => setEditing({ mode: 'edit', skill: item })}
                            >
                              <Pencil className="rw-icon" aria-hidden />
                            </button>
                          )}
                          <button
                            type="button"
                            className="rw-icon-btn rw-icon-btn--danger"
                            aria-label={isSkill ? 'Remove skill' : 'Remove rule'}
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
          </div>
        </>
      )}
    </div>
  )
}
