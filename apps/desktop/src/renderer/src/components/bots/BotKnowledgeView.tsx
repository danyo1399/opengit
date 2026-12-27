/**
 * Unified per-bot Knowledge management panel inside the Bots pane.
 * Lists saved rules and skills with debounced FTS search, kind filter chips
 * (All · Rules · Skills), Show more/less collapse, source-message jump,
 * per-item actions, and an inline Skill editor with attachment picker.
 */
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import {
  ArrowLeft,
  BookOpen,
  Ellipsis,
  MessageSquare,
  Paperclip,
  Pencil,
  Plus,
  ScrollText,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react'
import {
  formatAttachmentBytes,
  skillContentError,
  skillDescriptionError,
  skillNameError,
  type BotAttachmentRecord,
  type BotKnowledgeItem,
  type BotKnowledgeKind,
  type BotSummary,
} from '@shared/bots'
import { api, errorMessage } from '@renderer/api/client'
import { useBots } from '@renderer/state/botStore'
import { openDropdown, type MenuItem } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { EmptyState } from '@renderer/ui/Misc'
import { cx } from '@renderer/util/cx'
import {
  pendingFiles,
  releasePendingAttachments,
  type PendingFileAttachment,
} from '@renderer/components/chat/useFileAttachments'
import { confirmDeleteKnowledge } from './botDialogs'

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
  onSaved: () => void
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
    const validationErr =
      skillNameError(name) ?? skillDescriptionError(description) ?? skillContentError(content)
    if (validationErr) {
      setError(validationErr)
      return
    }
    setSaving(true)
    setError(null)
    try {
      await useBots.getState().saveBotSkill(botId, {
        ...(skill ? { id: skill.id } : {}),
        name: name.trim(),
        description: description.trim(),
        content: content.trim(),
        ...(addedFiles.length > 0 ? { addAttachments: addedFiles.map((item) => item.attachment) } : {}),
        ...(removedAttachmentIds.length > 0 ? { removeAttachmentIds: removedAttachmentIds } : {}),
      })
      releasePendingAttachments(addedFiles)
      setAddedFiles([])
      onSaved()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setSaving(false)
    }
  }

  return (
    <form className="og-bots__skill-editor" data-testid="bot-skill-editor" onSubmit={(e) => void handleSubmit(e)}>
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
        <span className="og-bots__skill-label">Description</span>
        <input
          type="text"
          className="og-bots__skill-input"
          data-testid="bot-skill-description"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="Describe what this skill does and when the bot should use it"
          maxLength={1024}
          disabled={saving}
        />
      </label>

      <label className="og-bots__skill-field">
        <span className="og-bots__skill-label">Instructions (Markdown)</span>
        <textarea
          className="og-bots__skill-textarea"
          data-testid="bot-skill-content"
          rows={8}
          value={content}
          onChange={(e) => setContent(e.target.value)}
          placeholder="Step-by-step instructions, checklists, examples, or tool usage notes…"
          disabled={saving}
        />
      </label>

      <div className="og-bots__skill-field">
        <div className="og-bots__skill-att-head">
          <span className="og-bots__skill-label">Attachments</span>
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
            {visibleExistingAttachments.map((att) => (
              <li
                key={att.id}
                className="og-bots__skill-att-chip"
                data-testid="bot-skill-attachment-item"
                data-attachment-id={att.id}
              >
                <Paperclip className="og-btn__icon" aria-hidden />
                <span className="og-bots__skill-att-name" title={att.storedPath}>
                  {att.originalName}
                </span>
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
            ))}
            {addedFiles.map((file) => (
              <li
                key={file.key}
                className="og-bots__skill-att-chip og-bots__skill-att-chip--pending"
                data-testid="bot-skill-attachment-pending"
              >
                <Paperclip className="og-btn__icon" aria-hidden />
                <span className="og-bots__skill-att-name">{file.name}</span>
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
            ))}
          </ul>
        )}
      </div>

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
    </form>
  )
}

export function BotKnowledgeView({
  bot,
  onBack,
  onJumpToMessage,
}: {
  bot: BotSummary
  onBack: () => void
  onJumpToMessage: (messageId: number) => void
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
  const [editing, setEditing] = useState<{ mode: 'new' } | { mode: 'edit'; skill: BotKnowledgeItem } | null>(null)

  useEffect(() => {
    setExpanded(false)
    setFilter('all')
    setSearchText('')
    setSearchResults(null)
    setEditing(null)
    void useBots.getState().loadBotKnowledge(bot.id)
  }, [bot.id])

  const needsSkillAttachments = editing !== null || allItems.some((item) => item.kind === 'skill')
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

  const editingSkill = editing?.mode === 'edit' ? editing.skill : null

  return (
    <div className="og-bots__knowledge-view" data-testid="bot-knowledge-view">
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
        {!editing && (
          <Button
            size="sm"
            variant="primary"
            icon={Plus}
            data-testid="bot-knowledge-new-skill"
            onClick={() => setEditing({ mode: 'new' })}
          >
            New skill
          </Button>
        )}
      </div>

      {editing ? (
        <div className="og-bots__knowledge-body">
          <SkillEditorForm
            key={editingSkill ? `edit-${editingSkill.id}` : 'new'}
            botId={bot.id}
            skill={editingSkill}
            existingAttachments={editingSkill ? (attachmentsByKnowledgeId.get(editingSkill.id) ?? EMPTY_ATTACHMENTS) : EMPTY_ATTACHMENTS}
            onCancel={() => setEditing(null)}
            onSaved={() => {
              setEditing(null)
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
                    return (
                      <li
                        key={item.id}
                        className="og-bots__knowledge-item"
                        data-testid="bot-knowledge-item"
                        data-knowledge-id={item.id}
                        data-knowledge-kind={item.kind}
                      >
                        <span className="og-bots__knowledge-icon" aria-hidden>
                          {isSkill ? <Sparkles className="og-btn__icon" /> : <ScrollText className="og-btn__icon" />}
                        </span>
                        <div className="og-bots__knowledge-main">
                          <div className="og-bots__knowledge-meta">
                            <span
                              className={cx(
                                'og-bots__knowledge-badge',
                                isSkill ? 'og-bots__knowledge-badge--skill' : 'og-bots__knowledge-badge--rule',
                              )}
                              data-testid="bot-knowledge-kind-badge"
                            >
                              {isSkill ? 'Skill' : 'Rule'}
                            </span>
                            {isSkill && item.name && (
                              <span className="og-bots__knowledge-skill-name" data-testid="bot-knowledge-skill-name">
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
                          </div>
                          {isSkill ? (
                            <div
                              className="og-bots__knowledge-content selectable"
                              data-testid="bot-knowledge-description"
                            >
                              {item.description || item.content}
                            </div>
                          ) : (
                            <div
                              className="og-bots__knowledge-content selectable"
                              data-testid="bot-knowledge-content"
                            >
                              {item.content}
                            </div>
                          )}
                        </div>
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
                                menuItems.push({
                                  label: 'Edit',
                                  icon: <Pencil />,
                                  onSelect: () => setEditing({ mode: 'edit', skill: item }),
                                })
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
    </div>
  )
}
