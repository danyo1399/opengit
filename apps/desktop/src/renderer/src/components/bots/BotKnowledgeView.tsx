/**
 * Unified per-bot Knowledge management panel inside the Bots pane.
 * Lists saved rules and skills with debounced FTS search, kind filter chips
 * (All · Rules · Skills), Show more/less collapse, source-message jump,
 * a rendered Markdown detail view for skills, per-item actions, and a
 * full-height Skill editor with attachment picker.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import {
  ArrowLeft,
  BookOpen,
  Ellipsis,
  ExternalLink,
  Eye,
  FolderOpen,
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
  botAttachmentMediaUrl,
  detectSkillScriptRuntime,
  formatAttachmentBytes,
  normalizeSkillDescription,
  skillContentError,
  skillNameError,
  skillScriptRuntimeLabel,
  validateSkillDescription,
  type BotAttachmentRecord,
  type BotKnowledgeItem,
  type BotKnowledgeKind,
  type BotSummary,
} from '@shared/bots'
import { api, errorMessage } from '@renderer/api/client'
import { useBots } from '@renderer/state/botStore'
import { openDropdown, toast, type MenuItem } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import type { ImagePreviewItem } from '@renderer/ui/ImagePreviewModal'
import { EmptyState } from '@renderer/ui/Misc'
import { MarkdownView } from '@renderer/components/code/MarkdownView'
import { cx } from '@renderer/util/cx'
import { joinPath } from '@renderer/util/paths'
import {
  pendingFiles,
  releasePendingAttachments,
  type PendingFileAttachment,
} from '@renderer/components/chat/useFileAttachments'
import { confirmDeleteKnowledge } from './botDialogs'
import {
  findActiveSkill,
  initialKnowledgeViewMode,
  knowledgeModeAfterCancel,
  knowledgeModeAfterSave,
  openEditSkillEditor,
  openNewSkillEditor,
  openSkillDetail,
  reconcileKnowledgeViewMode,
  type KnowledgeViewMode,
} from './botKnowledgeState'

const INITIAL_VISIBLE_ITEMS = 5
const SEARCH_DEBOUNCE_MS = 180
const EMPTY_KNOWLEDGE: BotKnowledgeItem[] = []
const EMPTY_ATTACHMENTS: BotAttachmentRecord[] = []

type KnowledgeFilter = 'all' | BotKnowledgeKind

interface SkillEditorProps {
  botId: string
  skill: BotKnowledgeItem | null
  existingAttachments: readonly BotAttachmentRecord[]
  onCancel: () => void
  onSaved: (saved: BotKnowledgeItem) => void
}

function SkillEditorForm({ botId, skill, existingAttachments, onCancel, onSaved }: SkillEditorProps) {
  const [name, setName] = useState(skill?.name ?? '')
  const [description, setDescription] = useState(skill?.description ?? '')
  const [content, setContent] = useState(skill?.content ?? '')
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
      const saved = await useBots.getState().saveBotSkill(botId, {
        ...(skill ? { id: skill.id } : {}),
        name: name.trim(),
        description: descResult.description,
        content: content.trim(),
        ...(addedFiles.length > 0 ? { addAttachments: addedFiles.map((item) => item.attachment) } : {}),
        ...(removedAttachmentIds.length > 0 ? { removeAttachmentIds: removedAttachmentIds } : {}),
      })
      releasePendingAttachments(addedFiles)
      setAddedFiles([])
      onSaved(saved)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setSaving(false)
    }
  }

  return (
    <form className="og-bots__skill-editor" data-testid="bot-skill-editor" onSubmit={(e) => void handleSubmit(e)}>
      <div className="og-bots__skill-editor-body">
        <div className="og-bots__skill-editor-head">
          <span className="og-bots__skill-editor-title">{skill ? `Edit skill: ${skill.name}` : 'New skill'}</span>
        </div>

        <label className="og-bots__skill-field">
          <span className="og-bots__skill-label">Name</span>
          <input
            type="text"
            className="og-bots__skill-input"
            data-testid="bot-skill-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. release-checklist"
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
              className={cx(
                'og-bots__skill-char-count',
                descriptionOverLimit && 'og-bots__skill-char-count--over',
              )}
              data-testid="bot-skill-description-count"
            >
              {descriptionLength} / {BOT_SKILL_DESCRIPTION_MAX_CHARS}
            </span>
          </span>
          <input
            type="text"
            className={cx('og-bots__skill-input', descriptionOverLimit && 'og-bots__skill-input--invalid')}
            data-testid="bot-skill-description"
            aria-invalid={descriptionOverLimit || undefined}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Concise summary shown in AGENTS.md (when to use this skill)"
            disabled={saving}
          />
          {descriptionOverLimit ? (
            <span
              className="og-bots__skill-field-warning"
              role="alert"
              data-testid="bot-skill-description-warning"
            >
              {legacyDescriptionOverLimit
                ? `Existing description exceeds ${BOT_SKILL_DESCRIPTION_MAX_CHARS} characters (${descriptionLength}/${BOT_SKILL_DESCRIPTION_MAX_CHARS}). Shorten it to ${BOT_SKILL_DESCRIPTION_MAX_CHARS} characters or fewer to save.`
                : `Description must be ${BOT_SKILL_DESCRIPTION_MAX_CHARS} characters or fewer (${descriptionLength}/${BOT_SKILL_DESCRIPTION_MAX_CHARS}).`}
            </span>
          ) : (
            <span className="og-bots__skill-hint">
              Single-line summary rendered verbatim in AGENTS.md (≤{BOT_SKILL_DESCRIPTION_MAX_CHARS} chars).
            </span>
          )}
        </label>

        <label className="og-bots__skill-field og-bots__skill-field--grow">
          <span className="og-bots__skill-label">Instructions (Markdown)</span>
          <textarea
            className="og-bots__skill-textarea"
            data-testid="bot-skill-content"
            value={content}
            onChange={(e) => setContent(e.target.value)}
            placeholder="Step-by-step instructions, checklists, examples, or tool usage notes…"
            disabled={saving}
          />
        </label>

        <div className="og-bots__skill-field og-bots__skill-field--attachments">
          <div className="og-bots__skill-att-head">
            <span className="og-bots__skill-att-heading">
              <span className="og-bots__skill-label">Attachments</span>
              <span
                className="og-bots__skill-hint og-bots__skill-script-hint"
                data-testid="bot-skill-script-hint"
                title={`Supported scripts (${BOT_SKILL_SCRIPT_EXTENSIONS.join(', ')}) run via run_skill_script; all linked files are staged alongside them.`}
              >
                · Scripts ({BOT_SKILL_SCRIPT_EXTENSIONS.join(', ')}) run via <code>run_skill_script</code>
              </span>
            </span>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              hidden
              data-testid="bot-skill-file-input"
              onChange={(e) => void handleFileChange(e)}
            />
            <Button
              type="button"
              size="sm"
              icon={Paperclip}
              disabled={saving}
              data-testid="bot-skill-attach"
              onClick={() => fileInputRef.current?.click()}
            >
              Attach files
            </Button>
          </div>
          {(visibleExistingAttachments.length > 0 || addedFiles.length > 0) && (
            <ul className="og-bots__skill-att-list" data-testid="bot-skill-attachments">
              {visibleExistingAttachments.map((att) => {
                const scriptRuntime = detectSkillScriptRuntime(att.originalName)
                return (
                  <li
                    key={att.id}
                    className={cx('og-bots__skill-att-chip', scriptRuntime && 'og-bots__skill-att-chip--script')}
                    data-testid="bot-skill-attachment-item"
                    data-attachment-id={att.id}
                    data-script-runtime={scriptRuntime ?? undefined}
                  >
                    {scriptRuntime ? (
                      <Terminal className="og-btn__icon" aria-hidden />
                    ) : (
                      <Paperclip className="og-btn__icon" aria-hidden />
                    )}
                    <span className="og-bots__skill-att-name" title={att.storedPath}>
                      {att.originalName}
                    </span>
                    {scriptRuntime && (
                      <span
                        className="og-bots__skill-script-badge"
                        data-testid="bot-skill-attachment-script-badge"
                        data-runtime={scriptRuntime}
                        title={`Runnable ${skillScriptRuntimeLabel(scriptRuntime)} script (run_skill_script)`}
                      >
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
                      data-testid="bot-skill-attachment-remove"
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
                    data-testid="bot-skill-attachment-pending"
                    data-script-runtime={scriptRuntime ?? undefined}
                  >
                    {scriptRuntime ? (
                      <Terminal className="og-btn__icon" aria-hidden />
                    ) : (
                      <Paperclip className="og-btn__icon" aria-hidden />
                    )}
                    <span className="og-bots__skill-att-name">{file.name}</span>
                    {scriptRuntime && (
                      <span
                        className="og-bots__skill-script-badge"
                        data-testid="bot-skill-attachment-script-badge"
                        data-runtime={scriptRuntime}
                        title={`Runnable ${skillScriptRuntimeLabel(scriptRuntime)} script (run_skill_script)`}
                      >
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
          <div className="og-bots__skill-error" role="alert" data-testid="bot-skill-error">
            {error}
          </div>
        )}

        <div className="og-bots__skill-actions">
          <Button type="button" size="sm" disabled={saving} data-testid="bot-skill-cancel" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" size="sm" variant="primary" disabled={saving} data-testid="bot-skill-save">
            {saving ? 'Saving…' : 'Save'}
          </Button>
        </div>
      </div>
    </form>
  )
}

interface SkillDetailProps {
  bot: BotSummary
  skill: BotKnowledgeItem
  attachments: readonly BotAttachmentRecord[]
  onBackToKnowledge: () => void
  onEdit: () => void
  onRemove: () => void
  onJumpToMessage: (messageId: number) => void
  onOpenBotFile: (rel: string) => void
  onPreviewImage?: (item: ImagePreviewItem) => void
}

function SkillDetailView({
  bot,
  skill,
  attachments,
  onBackToKnowledge,
  onEdit,
  onRemove,
  onJumpToMessage,
  onOpenBotFile,
  onPreviewImage,
}: SkillDetailProps) {
  const displayName = skill.name ?? `Skill #${skill.id}`

  return (
    <>
      <div className="og-bots__knowledge-header og-bots__skill-detail-header" data-testid="bot-skill-detail-header">
        <div className="og-bots__skill-detail-nav">
          <button
            type="button"
            className="og-bots__knowledge-back"
            data-testid="bot-skill-detail-back"
            onClick={onBackToKnowledge}
          >
            <ArrowLeft className="og-btn__icon" aria-hidden />
            <span>Back to Knowledge</span>
          </button>
          <div className="og-bots__skill-detail-actions">
            {skill.sourceMessageId !== null && (
              <IconButton
                icon={MessageSquare}
                label="Jump to source message"
                tip={`Jump to source message #${skill.sourceMessageId}`}
                size="sm"
                data-testid="bot-skill-detail-jump"
                onClick={() => onJumpToMessage(skill.sourceMessageId!)}
              />
            )}
            <Button size="sm" icon={Pencil} data-testid="bot-skill-detail-edit" onClick={onEdit}>
              Edit
            </Button>
            <Button size="sm" variant="danger" icon={Trash2} data-testid="bot-skill-detail-remove" onClick={onRemove}>
              Remove
            </Button>
          </div>
        </div>
        <div className="og-bots__skill-detail-title-row">
          <span className="og-bots__knowledge-badge og-bots__knowledge-badge--skill">Skill</span>
          <h2 className="og-bots__skill-detail-name" data-testid="bot-skill-detail-name" title={displayName}>
            {displayName}
          </h2>
        </div>
      </div>

      <div className="og-bots__knowledge-body og-bots__skill-detail-body" data-testid="bot-skill-detail">
        {skill.description?.trim() && (
          <p className="og-bots__skill-detail-description selectable" data-testid="bot-skill-detail-description">
            {skill.description}
          </p>
        )}

        {attachments.length > 0 && (
          <section
            className="og-bots__skill-detail-attachments"
            aria-label="Linked attachments"
            data-testid="bot-skill-detail-attachments"
          >
            <div className="og-bots__skill-detail-section-label">
              Attachments ({attachments.length})
            </div>
            <ul className="og-bots__skill-att-list og-bots__skill-detail-att-list">
              {attachments.map((att) => {
                const scriptRuntime = detectSkillScriptRuntime(att.originalName)
                return (
                  <li
                    key={att.id}
                    className={cx('og-bots__skill-att-chip', scriptRuntime && 'og-bots__skill-att-chip--script')}
                    data-testid="bot-skill-detail-attachment"
                    data-attachment-id={att.id}
                    data-script-runtime={scriptRuntime ?? undefined}
                  >
                    {scriptRuntime ? (
                      <Terminal className="og-btn__icon" aria-hidden />
                    ) : (
                      <Paperclip className="og-btn__icon" aria-hidden />
                    )}
                    <span className="og-bots__skill-att-name" title={att.storedPath}>
                      {att.originalName}
                    </span>
                    {scriptRuntime && (
                      <span
                        className="og-bots__skill-script-badge"
                        data-testid="bot-skill-detail-script-badge"
                        data-runtime={scriptRuntime}
                        title={`Runnable ${skillScriptRuntimeLabel(scriptRuntime)} script (run_skill_script)`}
                      >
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
                        data-testid="bot-skill-detail-attachment-preview"
                        onClick={() =>
                          onPreviewImage({
                            key: att.id,
                            name: att.originalName,
                            src: botAttachmentMediaUrl(bot.id, att.id),
                            detail: `${att.storedName} · ${formatAttachmentBytes(att.sizeBytes)}`,
                          })
                        }
                      />
                    )}
                    <IconButton
                      icon={FolderOpen}
                      label={`Reveal ${att.originalName} in folder`}
                      tip={`Reveal stored file\n${att.storedPath}`}
                      size="sm"
                      data-testid="bot-skill-detail-attachment-reveal"
                      onClick={() => void api.app.showItemInFolder(att.storedPath)}
                    />
                    <IconButton
                      icon={ExternalLink}
                      label={`Open ${att.originalName}`}
                      tip="Open with default app"
                      size="sm"
                      data-testid="bot-skill-detail-attachment-open"
                      onClick={() => void api.app.openPath(att.storedPath)}
                    />
                  </li>
                )
              })}
            </ul>
          </section>
        )}

        <div className="og-bots__skill-detail-content" data-testid="bot-skill-detail-content">
          <MarkdownView
            source={skill.content}
            path=""
            repoPath={bot.homeDir}
            onOpenFile={onOpenBotFile}
            copyCodeBlocks
          />
        </div>
      </div>
    </>
  )
}

export function BotKnowledgeView({
  bot,
  onBack,
  onJumpToMessage,
  onPreviewImage,
}: {
  bot: BotSummary
  onBack: () => void
  onJumpToMessage: (messageId: number) => void
  onPreviewImage?: (item: ImagePreviewItem) => void
}) {
  const allItems = useBots((state) => state.knowledgeByBot[bot.id] ?? EMPTY_KNOWLEDGE)
  const loaded = useBots((state) => Boolean(state.knowledgeLoadedByBot[bot.id]))
  const loading = useBots((state) => Boolean(state.knowledgeLoadingByBot[bot.id]))
  const loadError = useBots((state) => state.knowledgeErrorByBot[bot.id] ?? null)
  const allAttachments = useBots((state) => state.attachmentsByBot[bot.id] ?? EMPTY_ATTACHMENTS)
  const attachmentsLoaded = useBots((state) => Boolean(state.attachmentsLoadedByBot[bot.id]))

  const [filter, setFilter] = useState<KnowledgeFilter>('all')
  const [searchText, setSearchText] = useState('')
  const [searchResults, setSearchResults] = useState<BotKnowledgeItem[] | null>(null)
  const [searching, setSearching] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [mode, setMode] = useState<KnowledgeViewMode>(initialKnowledgeViewMode)

  useEffect(() => {
    setExpanded(false)
    setFilter('all')
    setSearchText('')
    setSearchResults(null)
    setMode(initialKnowledgeViewMode())
    void useBots.getState().loadBotKnowledge(bot.id)
  }, [bot.id])

  useEffect(() => {
    setMode((prev) => reconcileKnowledgeViewMode(prev, allItems, loaded))
  }, [allItems, loaded])

  const needsSkillAttachments = mode.view !== 'list' || allItems.some((item) => item.kind === 'skill')
  useEffect(() => {
    if (needsSkillAttachments && !attachmentsLoaded) {
      void useBots.getState().loadBotAttachments(bot.id)
    }
  }, [bot.id, needsSkillAttachments, attachmentsLoaded])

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
      void api.bots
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
    const map = new Map<number, BotAttachmentRecord[]>()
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

  const activeSkill = useMemo(() => findActiveSkill(mode, allItems), [mode, allItems])
  const isEditing = mode.view === 'edit'
  const isViewingDetail = mode.view === 'detail' && activeSkill !== null

  const handleOpenBotFile = useCallback(
    (rel: string) => {
      void api.app.openPath(joinPath(bot.homeDir, rel)).catch((cause) => {
        toast('error', 'Could not open file', errorMessage(cause))
      })
    },
    [bot.homeDir],
  )

  const handleRemoveFromDetail = useCallback(
    async (skill: BotKnowledgeItem) => {
      const deleted = await confirmDeleteKnowledge(bot.id, skill)
      if (deleted) {
        setMode({ view: 'list' })
      }
    },
    [bot.id],
  )

  return (
    <div className="og-bots__knowledge-view" data-testid="bot-knowledge-view">
      {isViewingDetail ? (
        <SkillDetailView
          bot={bot}
          skill={activeSkill}
          attachments={attachmentsByKnowledgeId.get(activeSkill.id) ?? EMPTY_ATTACHMENTS}
          onBackToKnowledge={() => setMode({ view: 'list' })}
          onEdit={() => setMode(openEditSkillEditor(activeSkill.id, 'detail'))}
          onRemove={() => void handleRemoveFromDetail(activeSkill)}
          onJumpToMessage={onJumpToMessage}
          onOpenBotFile={handleOpenBotFile}
          onPreviewImage={onPreviewImage}
        />
      ) : (
        <>
          <div className="og-bots__knowledge-header">
            <button
              type="button"
              className="og-bots__knowledge-back"
              data-testid="bot-knowledge-back"
              onClick={onBack}
            >
              <ArrowLeft className="og-btn__icon" aria-hidden />
              <span>Back to chat</span>
            </button>
            <div className="og-bots__knowledge-title-group">
              <BookOpen className="og-btn__icon" aria-hidden />
              <span className="og-bots__knowledge-title">Knowledge</span>
              <span className="og-bots__knowledge-count" data-testid="bot-knowledge-count">
                {counts.all} {counts.all === 1 ? 'item' : 'items'}
              </span>
            </div>
            {!isEditing && (
              <Button
                size="sm"
                variant="primary"
                icon={Plus}
                data-testid="bot-knowledge-new-skill"
                onClick={() => setMode(openNewSkillEditor())}
              >
                New skill
              </Button>
            )}
          </div>

          {isEditing ? (
            <div className="og-bots__knowledge-body og-bots__knowledge-body--editor">
              <SkillEditorForm
                key={activeSkill ? `edit-${activeSkill.id}` : 'new'}
                botId={bot.id}
                skill={activeSkill}
                existingAttachments={
                  activeSkill ? (attachmentsByKnowledgeId.get(activeSkill.id) ?? EMPTY_ATTACHMENTS) : EMPTY_ATTACHMENTS
                }
                onCancel={() => setMode((prev) => knowledgeModeAfterCancel(prev))}
                onSaved={(saved) => {
                  setMode((prev) => knowledgeModeAfterSave(prev, saved.id))
                  void useBots.getState().loadBotKnowledge(bot.id, { force: true })
                  void useBots.getState().loadBotAttachments(bot.id, { force: true })
                }}
              />
            </div>
          ) : (
            <>
              <div className="og-bots__knowledge-toolbar">
                <div className="og-bots__knowledge-search-wrap">
                  <Search className="og-bots__knowledge-search-icon" aria-hidden />
                  <input
                    type="search"
                    className="og-bots__knowledge-search"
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
                      className="og-bots__knowledge-search-clear"
                      aria-label="Clear search"
                      onClick={() => setSearchText('')}
                    >
                      <X className="og-btn__icon" aria-hidden />
                    </button>
                  )}
                </div>
                <div className="og-bots__knowledge-chips" role="tablist" aria-label="Filter knowledge by kind">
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
                      className={cx(
                        'og-bots__knowledge-chip',
                        filter === chip.id && 'og-bots__knowledge-chip--active',
                      )}
                      data-testid={`bot-knowledge-filter-${chip.id}`}
                      onClick={() => {
                        setFilter(chip.id)
                        setExpanded(false)
                      }}
                    >
                      <span>{chip.label}</span>
                      <span className="og-bots__knowledge-chip-count">{chip.count}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="og-bots__knowledge-body">
                {!loaded && loadError ? (
                  <EmptyState
                    title="Could not load knowledge"
                    actions={
                      <Button
                        size="sm"
                        data-testid="bot-knowledge-retry"
                        onClick={() => void useBots.getState().loadBotKnowledge(bot.id, { force: true })}
                      >
                        Retry
                      </Button>
                    }
                  >
                    <span data-testid="bot-knowledge-error">{loadError}</span>
                  </EmptyState>
                ) : !loaded || (loading && allItems.length === 0) ? (
                  <EmptyState title="Loading knowledge…" />
                ) : searching && searchResults === null ? (
                  <EmptyState title="Searching…" />
                ) : displayedItems.length === 0 ? (
                  trimmedQuery ? (
                    <EmptyState title="No matching knowledge">
                      No {filter === 'all' ? 'rules or skills' : filter === 'rule' ? 'rules' : 'skills'} matched “{trimmedQuery}”.
                    </EmptyState>
                  ) : filter === 'rule' ? (
                    <EmptyState title="No rules saved yet">
                      Bots add rules during conversation with <code>add_rule</code>.
                    </EmptyState>
                  ) : filter === 'skill' ? (
                    <EmptyState title="No skills saved yet">
                      Create a skill with <strong>New skill</strong> or let the bot save one with <code>add_skill</code>.
                    </EmptyState>
                  ) : (
                    <EmptyState title="No knowledge saved yet">
                      Bots add rules with <code>add_rule</code> and skills with <code>add_skill</code>, or you can author a skill with <strong>New skill</strong>.
                    </EmptyState>
                  )
                ) : (
                  <>
                    <ul className="og-bots__knowledge-list" data-testid="bot-knowledge-list">
                      {visibleItems.map((item) => {
                        const isSkill = item.kind === 'skill'
                        const linkedAtts = attachmentsByKnowledgeId.get(item.id) ?? EMPTY_ATTACHMENTS
                        const rowActions = (
                          <div className="og-bots__knowledge-row-actions">
                            {item.sourceMessageId !== null && (
                              <IconButton
                                icon={MessageSquare}
                                label="Jump to source message"
                                tip={`Jump to source message #${item.sourceMessageId}`}
                                size="sm"
                                data-testid="bot-knowledge-jump"
                                onClick={() => onJumpToMessage(item.sourceMessageId!)}
                              />
                            )}
                            <IconButton
                              icon={Ellipsis}
                              label={isSkill ? 'Skill actions' : 'Rule actions'}
                              tip={isSkill ? 'Skill actions' : 'Rule actions'}
                              size="sm"
                              data-testid="bot-knowledge-menu"
                              onClick={(event) => {
                                const menuItems: MenuItem[] = []
                                if (isSkill) {
                                  menuItems.push(
                                    {
                                      label: 'View',
                                      icon: <Eye />,
                                      onSelect: () => setMode(openSkillDetail(item.id)),
                                    },
                                    {
                                      label: 'Edit',
                                      icon: <Pencil />,
                                      onSelect: () => setMode(openEditSkillEditor(item.id, 'list')),
                                    },
                                  )
                                }
                                menuItems.push({
                                  label: 'Remove',
                                  icon: <Trash2 />,
                                  danger: true,
                                  onSelect: () => void confirmDeleteKnowledge(bot.id, item),
                                })
                                openDropdown(event.currentTarget, menuItems)
                              }}
                            />
                          </div>
                        )

                        if (isSkill) {
                          return (
                            <li
                              key={item.id}
                              className="og-bots__knowledge-item og-bots__knowledge-item--skill"
                              data-testid="bot-knowledge-item"
                              data-knowledge-id={item.id}
                              data-knowledge-kind={item.kind}
                            >
                              <button
                                type="button"
                                className="og-bots__knowledge-item-trigger"
                                data-testid="bot-knowledge-open"
                                aria-label={`View skill ${item.name ?? `#${item.id}`}`}
                                onClick={() => setMode(openSkillDetail(item.id))}
                              >
                                <span className="og-bots__knowledge-icon" aria-hidden>
                                  <Sparkles className="og-btn__icon" />
                                </span>
                                <span className="og-bots__knowledge-main">
                                  <span className="og-bots__knowledge-meta">
                                    <span
                                      className="og-bots__knowledge-badge og-bots__knowledge-badge--skill"
                                      data-testid="bot-knowledge-kind-badge"
                                    >
                                      Skill
                                    </span>
                                    {item.name && (
                                      <span
                                        className="og-bots__knowledge-skill-name"
                                        data-testid="bot-knowledge-skill-name"
                                      >
                                        {item.name}
                                      </span>
                                    )}
                                    {linkedAtts.length > 0 && (
                                      <span
                                        className="og-bots__knowledge-att-badge"
                                        data-testid="bot-knowledge-att-count"
                                        title={linkedAtts.map((a) => a.originalName).join(', ')}
                                      >
                                        <Paperclip className="og-btn__icon" aria-hidden />
                                        <span>{linkedAtts.length}</span>
                                      </span>
                                    )}
                                  </span>
                                  <span
                                    className="og-bots__knowledge-content"
                                    data-testid="bot-knowledge-description"
                                  >
                                    {item.description || item.content}
                                  </span>
                                </span>
                              </button>
                              {rowActions}
                            </li>
                          )
                        }

                        return (
                          <li
                            key={item.id}
                            className="og-bots__knowledge-item"
                            data-testid="bot-knowledge-item"
                            data-knowledge-id={item.id}
                            data-knowledge-kind={item.kind}
                          >
                            <span className="og-bots__knowledge-icon" aria-hidden>
                              <ScrollText className="og-btn__icon" />
                            </span>
                            <div className="og-bots__knowledge-main">
                              <div className="og-bots__knowledge-meta">
                                <span
                                  className="og-bots__knowledge-badge og-bots__knowledge-badge--rule"
                                  data-testid="bot-knowledge-kind-badge"
                                >
                                  Rule
                                </span>
                              </div>
                              <div
                                className="og-bots__knowledge-content selectable"
                                data-testid="bot-knowledge-content"
                              >
                                {item.content}
                              </div>
                            </div>
                            {rowActions}
                          </li>
                        )
                      })}
                    </ul>
                    {hasOverflow && (
                      <button
                        type="button"
                        className="og-bots__knowledge-toggle-more"
                        data-testid="bot-knowledge-show-more"
                        aria-expanded={expanded}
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
        </>
      )}
    </div>
  )
}
