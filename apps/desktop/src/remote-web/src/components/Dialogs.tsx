/**
 * Mobile-friendly modal / bottom-sheet dialogs for the Remote Web client:
 * - Create / Edit Bot (name, about, model, MCP server checklist)
 * - Compact Conversation (optional focus instructions)
 * - Confirm destructive action (delete bot, attachment, knowledge)
 * - Full-screen Image Preview lightbox with download link
 */
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { AlertTriangle, Check, ChevronLeft, ChevronRight, Copy, Download, Image as ImageIcon, ShieldAlert, ShieldCheck, Smile, Terminal, Trash2, Upload, X } from 'lucide-react'
import type { AgentModelInfo } from '@shared/agentChat'
import {
  ANTIGRAVITY_CLI_REASONING_EFFORTS,
  ANTIGRAVITY_CLI_REASONING_EFFORT_LABELS,
  BOT_AVATAR_ACCEPT_ATTR,
  BOT_AVATAR_COLORS,
  BOT_AVATAR_EMOJIS,
  botNameError,
  cliBotHarnessDisplayName,
  listTeamMembers,
  pickNextBotAvatarDefaults,
  validateBotAvatarEmoji,
  validateBotAvatarImageFile,
  validateCliBotModel,
  validateCliBotReasoningEffort,
  validateTeamMemberNameUniqueness,
  type BotAvatarColorId,
  type BotAvatarKind,
  type BotBackendKind,
  type BotCliHarnessInfo,
  type BotGroup,
  type CreateBotInput,
  type UpdateBotInput,
} from '@shared/bots'
import type { RemoteWebBotSummary, RemoteWebMcpServerSummary } from '@shared/remoteWeb'
import { validateBotInstructions } from '@shared/botTemplates'
import { modelRefKey, parseModelRefKey } from '@shared/settings'
import { cx } from '@renderer/util/cx'
import { remoteErrorMessage } from '../api'
import { BotAvatar, type RemoteImagePreviewItem } from './TranscriptView'

function useEscapeClose(onClose: () => void) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
}

export function BotFormDialog({
  bot,
  existingBots,
  groups = [],
  models,
  defaultModel,
  cliHarnesses = [],
  mcpServers,
  onClose,
  onCreate,
  onUpdate,
  onSetAdminAccess,
  onUploadAvatarImage,
  onRemoveAvatarImage,
  onCreateImageUploadError,
  onToast,
}: {
  bot: RemoteWebBotSummary | null
  existingBots: readonly RemoteWebBotSummary[]
  groups?: readonly BotGroup[]
  models: readonly AgentModelInfo[]
  defaultModel: AgentModelInfo | null
  cliHarnesses?: readonly BotCliHarnessInfo[]
  mcpServers: readonly RemoteWebMcpServerSummary[]
  onClose: () => void
  onCreate: (data: CreateBotInput) => Promise<RemoteWebBotSummary>
  onUpdate: (botId: string, data: UpdateBotInput) => Promise<RemoteWebBotSummary>
  onSetAdminAccess?: (botId: string, adminAccess: boolean) => Promise<RemoteWebBotSummary | null>
  onUploadAvatarImage: (botId: string, file: File) => Promise<RemoteWebBotSummary>
  onRemoveAvatarImage: (botId: string) => Promise<RemoteWebBotSummary>
  onCreateImageUploadError?: (botName: string, message: string) => void
  onToast?: (tone: 'info' | 'error', title: string, detail?: string) => void
}) {
  useEscapeClose(onClose)

  const enabledServers = mcpServers.filter((s) => s.enabled)
  const initialSelectedMcp = bot
    ? [...(bot.mcpServers ?? [])]
    : enabledServers.filter((s) => s.defaultForNewBots).map((s) => s.name)

  const suggested = bot ? null : pickNextBotAvatarDefaults(existingBots)
  const hadExistingImage = Boolean(bot && bot.avatarKind === 'image' && bot.avatarImageVersion)
  const initialColor: BotAvatarColorId = bot?.avatarColor ?? suggested!.avatarColor
  const initialEmoji: string = bot?.avatarEmoji ?? suggested!.avatarEmoji

  const isSubBot = Boolean(bot && bot.parentBotId !== null)
  const parentBot = isSubBot
    ? (existingBots.find((candidate) => candidate.id === bot!.parentBotId) ?? null)
    : null
  const parentBotName = isSubBot ? (parentBot?.name ?? bot!.parentBotId) : null
  const inheritedSectionName =
    isSubBot && parentBot?.groupId
      ? (groups.find((group) => group.id === parentBot.groupId)?.name ?? null)
      : null

  const [name, setName] = useState(bot?.name ?? '')
  const [about, setAbout] = useState(bot?.about ?? '')
  const [instructions, setInstructions] = useState(bot?.instructions ?? '')
  const [backend, setBackend] = useState<BotBackendKind>(bot?.backend ?? 'pi')
  const [cliModel, setCliModel] = useState(bot?.cliModel ?? '')
  const [cliReasoningEffort, setCliReasoningEffort] = useState(bot?.cliReasoningEffort ?? '')
  const [modelValue, setModelValue] = useState(bot?.model ? modelRefKey(bot.model) : '')
  const [selectedMcp, setSelectedMcp] = useState<string[]>(initialSelectedMcp)
  const [adminAccess, setAdminAccess] = useState<boolean>(Boolean(bot?.adminAccess))
  const isCli = backend === 'cli-agent'
  const antigravityInfo = cliHarnesses.find((h) => h.id === (bot?.cliHarnessId ?? 'antigravity'))
  const harnessUnavailable = isCli && antigravityInfo && !antigravityInfo.available
  const harnessVersionWarning = isCli && antigravityInfo?.available ? antigravityInfo.versionWarning : null
  const harnessVersionBlocked = isCli && antigravityInfo?.available && antigravityInfo.versionStatus === 'blocked'

  const [avatarMode, setAvatarMode] = useState<BotAvatarKind>(hadExistingImage ? 'image' : 'emoji')
  const [avatarColor, setAvatarColor] = useState<BotAvatarColorId>(initialColor)
  const [avatarEmoji, setAvatarEmoji] = useState<string>(initialEmoji)
  const [customEmoji, setCustomEmoji] = useState<string>(() =>
    (BOT_AVATAR_EMOJIS as readonly string[]).includes(initialEmoji) ? '' : initialEmoji,
  )
  const [emojiError, setEmojiError] = useState<string | null>(null)
  const [pendingImageFile, setPendingImageFile] = useState<File | null>(null)
  const previewUrlRef = useRef<string | null>(null)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [removeExistingImage, setRemoveExistingImage] = useState(false)
  const [imageError, setImageError] = useState<string | null>(null)

  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [copiedBotId, setCopiedBotId] = useState(false)
  const botIdLabelId = useId()
  const mountedRef = useRef(true)
  const copyTimerRef = useRef<number | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  const handleCopyBotId = async () => {
    if (!bot) return
    try {
      if (typeof navigator === 'undefined' || typeof navigator.clipboard?.writeText !== 'function') {
        throw new Error('Clipboard access is unavailable in this browser context.')
      }
      await navigator.clipboard.writeText(bot.id)
      if (!mountedRef.current) return
      setCopiedBotId(true)
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => {
        if (!mountedRef.current) return
        setCopiedBotId(false)
        copyTimerRef.current = null
      }, 2000)
      onToast?.('info', 'Bot ID copied')
    } catch (cause) {
      if (!mountedRef.current) return
      setCopiedBotId(false)
      onToast?.('error', 'Could not copy bot ID', remoteErrorMessage(cause))
    }
  }

  const replacePreviewUrl = (nextFile: File | null) => {
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current)
      previewUrlRef.current = null
    }
    const nextUrl = nextFile ? URL.createObjectURL(nextFile) : null
    previewUrlRef.current = nextUrl
    setPreviewUrl(nextUrl)
  }

  useEffect(() => {
    return () => {
      if (previewUrlRef.current) {
        URL.revokeObjectURL(previewUrlRef.current)
        previewUrlRef.current = null
      }
    }
  }, [])

  const extraAssigned = selectedMcp.filter((item) => !enabledServers.some((s) => s.name === item))
  const hasExistingImage = Boolean(hadExistingImage && !removeExistingImage)
  const hasActiveImage = Boolean(pendingImageFile || hasExistingImage)
  const previewKind: BotAvatarKind = avatarMode === 'image' && hasActiveImage ? 'image' : 'emoji'

  const toggleMcp = (serverName: string, checked: boolean) => {
    setSelectedMcp((prev) =>
      checked ? (prev.includes(serverName) ? prev : [...prev, serverName]) : prev.filter((item) => item !== serverName),
    )
  }

  const handleColorKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft' && event.key !== 'Home' && event.key !== 'End') {
      return
    }
    event.preventDefault()
    const total = BOT_AVATAR_COLORS.length
    const nextIndex =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? total - 1
          : event.key === 'ArrowRight'
            ? (index + 1) % total
            : (index - 1 + total) % total
    setAvatarColor(BOT_AVATAR_COLORS[nextIndex].id)
    const buttons = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]')
    buttons?.[nextIndex]?.focus()
  }

  const handleSelectCuratedEmoji = (emoji: string) => {
    setCustomEmoji('')
    setAvatarEmoji(emoji)
    setEmojiError(null)
    setAvatarMode('emoji')
  }

  const handleCustomEmojiChange = (raw: string) => {
    setCustomEmoji(raw)
    if (!raw) {
      setEmojiError(null)
      return
    }
    const check = validateBotAvatarEmoji(raw)
    if (check.ok) {
      setAvatarEmoji(check.emoji)
      setEmojiError(null)
      setAvatarMode('emoji')
    } else {
      setEmojiError(check.error)
    }
  }

  const handleImageFileSelected = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    const validationErr = validateBotAvatarImageFile(file)
    if (validationErr) {
      setAvatarMode('image')
      setImageError(validationErr)
      return
    }
    replacePreviewUrl(file)
    setAvatarMode('image')
    setPendingImageFile(file)
    setRemoveExistingImage(false)
    setImageError(null)
  }

  const handleRemoveImage = () => {
    replacePreviewUrl(null)
    setPendingImageFile(null)
    if (hadExistingImage) setRemoveExistingImage(true)
    setImageError(null)
  }

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    const trimmedName = name.trim()
    const isRename = !bot || trimmedName !== bot.name.trim()
    if (isRename) {
      const validationErr = botNameError(trimmedName)
      if (validationErr) {
        setError(validationErr)
        return
      }
      if (bot) {
        const teamId = bot.parentBotId ?? bot.id
        const uniqueness = validateTeamMemberNameUniqueness({
          name: trimmedName,
          teamMembers: listTeamMembers(teamId, existingBots),
          excludeBotId: bot.id,
        })
        if (!uniqueness.ok) {
          setError(uniqueness.reason)
          return
        }
      }
    }
    if (emojiError) {
      setError(emojiError)
      return
    }
    if (imageError) {
      setError(imageError)
      return
    }
    if (isCli) {
      const modelCheck = validateCliBotModel(cliModel)
      if (!modelCheck.ok) {
        setError(modelCheck.error)
        return
      }
      const effortCheck = validateCliBotReasoningEffort(cliReasoningEffort, 'antigravity')
      if (!effortCheck.ok) {
        setError(effortCheck.error)
        return
      }
    }
    const instrCheck = validateBotInstructions(instructions)
    if (!instrCheck.ok) {
      setError(instrCheck.error)
      return
    }
    setSaving(true)
    setError(null)
    try {
      if (!bot) {
        const created = await onCreate({
          name: name.trim(),
          about,
          ...(instrCheck.value !== null ? { instructions: instrCheck.value } : {}),
          backend,
          ...(isCli
            ? {
                harnessId: 'antigravity',
                cliModel: cliModel.trim() || null,
                cliReasoningEffort: cliReasoningEffort.trim() || null,
              }
            : {
                model: modelValue ? parseModelRefKey(modelValue) : null,
                mcpServers: selectedMcp,
              }),
          avatarColor,
          avatarEmoji,
        })
        if (avatarMode === 'image' && pendingImageFile) {
          try {
            await onUploadAvatarImage(created.id, pendingImageFile)
          } catch (uploadCause) {
            onCreateImageUploadError?.(created.name, remoteErrorMessage(uploadCause))
          }
        }
        onClose()
      } else {
        await onUpdate(bot.id, {
          name: name.trim(),
          about,
          instructions: instrCheck.value,
          ...(isCli
            ? {
                cliModel: cliModel.trim() || null,
                cliReasoningEffort: cliReasoningEffort.trim() || null,
              }
            : {
                model: modelValue ? parseModelRefKey(modelValue) : null,
                mcpServers: selectedMcp,
              }),
          avatarColor,
          avatarEmoji,
        })
        const shouldUpload = avatarMode === 'image' && Boolean(pendingImageFile)
        const shouldRemove = hadExistingImage && (removeExistingImage || avatarMode === 'emoji')
        if (shouldUpload && pendingImageFile) {
          await onUploadAvatarImage(bot.id, pendingImageFile)
        } else if (shouldRemove) {
          await onRemoveAvatarImage(bot.id)
        }
        if (onSetAdminAccess && adminAccess !== Boolean(bot.adminAccess)) {
          await onSetAdminAccess(bot.id, adminAccess)
        }
        onClose()
      }
    } catch (cause) {
      setError(remoteErrorMessage(cause))
    } finally {
      setSaving(false)
    }
  }

  const overrideMissing = Boolean(
    bot?.model && !models.some((m) => m.provider === bot.model!.provider && m.id === bot.model!.id),
  )

  return (
    <div className="rw-backdrop" role="dialog" aria-modal="true" aria-label={bot ? (isSubBot ? 'Edit team member' : 'Edit bot') : 'New bot'} data-testid="bot-form-dialog" onClick={onClose}>
      <form className="rw-sheet" onClick={(e) => e.stopPropagation()} onSubmit={(e) => void handleSubmit(e)}>
        <div className="rw-sheet__head">
          <h2>{bot ? (isSubBot ? 'Edit team member' : 'Edit bot') : 'New bot'}</h2>
          <button type="button" className="rw-icon-btn" aria-label="Close" onClick={onClose}>
            <X className="rw-icon" aria-hidden />
          </button>
        </div>
        <div className="rw-sheet__body">
          <div className="rw-appearance" data-testid="bot-appearance-picker">
            <div className="rw-appearance__preview-row">
              <div className="rw-appearance__preview-wrap" data-testid="bot-appearance-preview">
                <BotAvatar
                  bot={{
                    id: bot?.id ?? 'new-bot-preview',
                    name: name.trim() || 'Bot',
                    avatarKind: previewKind,
                    avatarColor,
                    avatarEmoji,
                    avatarImageVersion: hasExistingImage ? bot?.avatarImageVersion ?? null : null,
                    avatarPreviewUrl: avatarMode === 'image' ? previewUrl : null,
                    busy: bot?.busy ?? false,
                    waitingApproval: bot?.waitingApproval ?? false,
                  }}
                  size="lg"
                  testId="bot-appearance-preview-avatar"
                />
              </div>
              <div className="rw-appearance__preview-meta">
                <span className="rw-field__label">Appearance</span>
                <div className="rw-appearance__modes" role="group" aria-label="Avatar type">
                  <button
                    type="button"
                    className={cx('rw-btn rw-btn--sm', avatarMode === 'emoji' && 'rw-btn--active')}
                    aria-pressed={avatarMode === 'emoji'}
                    data-testid="bot-avatar-mode-emoji"
                    disabled={saving}
                    onClick={() => {
                      setAvatarMode('emoji')
                      setImageError(null)
                    }}
                  >
                    <Smile className="rw-icon" aria-hidden />
                    <span>Emoji</span>
                  </button>
                  <button
                    type="button"
                    className={cx('rw-btn rw-btn--sm', avatarMode === 'image' && 'rw-btn--active')}
                    aria-pressed={avatarMode === 'image'}
                    data-testid="bot-avatar-mode-image"
                    disabled={saving}
                    onClick={() => setAvatarMode('image')}
                  >
                    <ImageIcon className="rw-icon" aria-hidden />
                    <span>Image</span>
                  </button>
                </div>
              </div>
            </div>

            <div className="rw-field">
              <span className="rw-field__label">Color</span>
              <div
                className="rw-appearance__colors"
                role="radiogroup"
                aria-label="Avatar color"
                data-testid="bot-avatar-color-list"
              >
                {BOT_AVATAR_COLORS.map((color, index) => {
                  const selected = avatarColor === color.id
                  return (
                    <button
                      key={color.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      aria-label={color.label}
                      title={color.label}
                      tabIndex={selected ? 0 : -1}
                      disabled={saving}
                      className={cx('rw-appearance__swatch', selected && 'rw-appearance__swatch--selected')}
                      data-avatar-color={color.id}
                      data-selected={selected ? 'true' : 'false'}
                      data-testid={`bot-avatar-color-${color.id}`}
                      onClick={() => setAvatarColor(color.id)}
                      onKeyDown={(e) => handleColorKeyDown(e, index)}
                    >
                      {selected && <Check className="rw-appearance__swatch-check" aria-hidden />}
                    </button>
                  )
                })}
              </div>
            </div>

            {avatarMode === 'emoji' ? (
              <div className="rw-field">
                <span className="rw-field__label">Emoji</span>
                <div className="rw-appearance__emoji-grid" role="group" aria-label="Choose an emoji" data-testid="bot-avatar-emoji-grid">
                  {BOT_AVATAR_EMOJIS.map((emoji) => {
                    const selected = avatarEmoji === emoji && !emojiError
                    return (
                      <button
                        key={emoji}
                        type="button"
                        disabled={saving}
                        className={cx('rw-appearance__emoji-btn', selected && 'rw-appearance__emoji-btn--selected')}
                        aria-label={`Emoji ${emoji}`}
                        aria-pressed={selected}
                        data-emoji={emoji}
                        data-testid="bot-avatar-emoji-option"
                        onClick={() => handleSelectCuratedEmoji(emoji)}
                      >
                        {emoji}
                      </button>
                    )
                  })}
                </div>
                <input
                  type="text"
                  className="rw-input"
                  aria-label="Custom emoji"
                  placeholder="Or type / paste a custom emoji…"
                  value={customEmoji}
                  data-testid="bot-avatar-custom-emoji"
                  disabled={saving}
                  onChange={(e) => handleCustomEmojiChange(e.target.value)}
                />
                {emojiError && (
                  <div className="rw-form-error" role="alert" data-testid="bot-avatar-emoji-error">
                    {emojiError}
                  </div>
                )}
              </div>
            ) : (
              <div className="rw-field" data-testid="bot-avatar-image-panel">
                <span className="rw-field__label">Avatar image</span>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept={BOT_AVATAR_ACCEPT_ATTR}
                  className="rw-file-input"
                  data-testid="bot-avatar-image-input"
                  disabled={saving}
                  onChange={handleImageFileSelected}
                />
                <div className="rw-appearance__image-actions">
                  <button
                    type="button"
                    className="rw-btn rw-btn--sm"
                    disabled={saving}
                    data-testid="bot-avatar-upload-btn"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <Upload className="rw-icon" aria-hidden />
                    <span>{hasActiveImage ? 'Replace image…' : 'Choose image…'}</span>
                  </button>
                  {hasActiveImage && (
                    <button
                      type="button"
                      className="rw-btn rw-btn--sm"
                      disabled={saving}
                      data-testid="bot-avatar-remove-btn"
                      onClick={handleRemoveImage}
                    >
                      <Trash2 className="rw-icon" aria-hidden />
                      <span>Remove image</span>
                    </button>
                  )}
                </div>
                <span className="rw-field__hint">
                  PNG, JPEG, or WebP up to 5 MB. Color remains visible behind transparent images.
                </span>
                {pendingImageFile && (
                  <span className="rw-appearance__file-name" data-testid="bot-avatar-pending-file">
                    Selected: {pendingImageFile.name}
                  </span>
                )}
                {imageError && (
                  <div className="rw-form-error" role="alert" data-testid="bot-avatar-image-error">
                    {imageError}
                  </div>
                )}
              </div>
            )}
          </div>

          <label className="rw-field">
            <span className="rw-field__label">Name</span>
            <input
              type="text"
              className="rw-input"
              data-testid="bot-dialog-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Reviewer, Docs Helper"
              autoFocus
              disabled={saving}
            />
          </label>

          {bot && (
            <div className="rw-field" data-testid="bot-edit-id-row">
              <span className="rw-field__label" id={botIdLabelId}>
                Bot ID
              </span>
              <div className="rw-bot-id-row">
                <code
                  className="rw-bot-id-row__value"
                  aria-labelledby={botIdLabelId}
                  data-testid="bot-edit-id-value"
                >
                  {bot.id}
                </code>
                <button
                  type="button"
                  className={cx('rw-btn rw-btn--sm rw-bot-id-row__copy', copiedBotId && 'rw-btn--active')}
                  aria-label={copiedBotId ? 'Copied bot ID' : 'Copy bot ID'}
                  data-testid="bot-edit-id-copy"
                  disabled={saving}
                  onClick={() => void handleCopyBotId()}
                >
                  {copiedBotId ? <Check className="rw-icon" aria-hidden /> : <Copy className="rw-icon" aria-hidden />}
                  <span>{copiedBotId ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
              <span className="rw-field__hint">Stable canonical identifier; renaming the bot does not change it.</span>
            </div>
          )}

          <label className="rw-field">
            <span className="rw-field__label">About</span>
            <textarea
              className="rw-textarea"
              data-testid="bot-dialog-about"
              rows={5}
              value={about}
              onChange={(e) => setAbout(e.target.value)}
              placeholder="Describe this bot — role, expertise, how it should respond (Markdown)…"
              disabled={saving}
            />
          </label>

          <label className="rw-field">
            <span className="rw-field__label">Instructions (optional)</span>
            <textarea
              className="rw-textarea"
              data-testid="bot-dialog-instructions"
              rows={4}
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              placeholder="Behavior instructions rendered under ## Instructions in AGENTS.md…"
              disabled={saving}
            />
            <span className="rw-field__hint">Editable behavior instructions (UTF-8, max 32 KiB).</span>
          </label>

          {!bot ? (
            <label className="rw-field">
              <span className="rw-field__label">Implementation backend</span>
              <select
                className="rw-select"
                data-testid="bot-backend-select"
                value={backend}
                onChange={(e) => setBackend(e.target.value === 'cli-agent' ? 'cli-agent' : 'pi')}
                disabled={saving}
              >
                <option value="pi">Pi (Built-in AI backend)</option>
                <option value="cli-agent">CLI Agent — Antigravity CLI (agy)</option>
              </select>
            </label>
          ) : (
            <>
              {isSubBot && parentBotName && (
                <div className="rw-subbot-readonly-meta" data-testid="bot-subbot-readonly-meta">
                  <div className="rw-field">
                    <span className="rw-field__label">Parent bot</span>
                    <span className="rw-field__hint" data-testid="bot-edit-parent-readonly">
                      {parentBotName} (fixed)
                    </span>
                  </div>
                  <div className="rw-field">
                    <span className="rw-field__label">Section</span>
                    <span className="rw-field__hint" data-testid="bot-edit-section-readonly">
                      {inheritedSectionName
                        ? `${inheritedSectionName} (inherited from ${parentBotName})`
                        : `Ungrouped (inherited from ${parentBotName})`}
                    </span>
                  </div>
                </div>
              )}
              <div className="rw-field" data-testid="bot-backend-fixed">
                <span className="rw-field__label">Implementation backend</span>
                <span className="rw-field__hint">
                  {isCli
                    ? `${cliBotHarnessDisplayName(bot.cliHarnessId)} (fixed at creation)`
                    : 'Pi (Built-in, fixed at creation)'}
                </span>
              </div>
            </>
          )}

          {isCli ? (
            <div className="rw-cli-fields" data-testid="bot-cli-fields">
              <div className="rw-cli-identity" data-testid="bot-cli-harness-identity">
                <Terminal className="rw-icon-xs" aria-hidden />
                <span>
                  Harness: <strong>{antigravityInfo?.name ?? cliBotHarnessDisplayName(bot?.cliHarnessId)}</strong> (
                  <code>{antigravityInfo?.command ?? 'agy'}</code>
                  {antigravityInfo?.version ? <> v{antigravityInfo.version}</> : null})
                </span>
              </div>

              {harnessUnavailable && (
                <div className="rw-form-error" role="alert" data-testid="bot-cli-unavailable-warning">
                  <AlertTriangle className="rw-icon-xs" aria-hidden />{' '}
                  {antigravityInfo.reason || 'Antigravity CLI ("agy") is unavailable.'}
                </div>
              )}

              {harnessVersionWarning && (
                <div
                  className={harnessVersionBlocked ? 'rw-form-error' : 'rw-cli-identity'}
                  role={harnessVersionBlocked ? 'alert' : 'status'}
                  data-testid="bot-cli-version-warning"
                  data-version-status={antigravityInfo?.versionStatus}
                >
                  <AlertTriangle className="rw-icon-xs" aria-hidden /> {harnessVersionWarning}
                </div>
              )}

              <label className="rw-field">
                <span className="rw-field__label">CLI model</span>
                <input
                  type="text"
                  className="rw-input"
                  data-testid="bot-cli-model"
                  value={cliModel}
                  onChange={(e) => setCliModel(e.target.value)}
                  placeholder={antigravityInfo?.modelPlaceholder ?? 'e.g. gemini-2.5-pro (blank for default)'}
                  disabled={saving}
                />
              </label>

              <label className="rw-field">
                <span className="rw-field__label">Reasoning effort</span>
                <select
                  className="rw-select"
                  data-testid="bot-cli-reasoning"
                  value={cliReasoningEffort}
                  onChange={(e) => setCliReasoningEffort(e.target.value)}
                  disabled={saving}
                >
                  <option value="">Default (omit --effort)</option>
                  {ANTIGRAVITY_CLI_REASONING_EFFORTS.map((level) => (
                    <option key={level} value={level}>
                      {ANTIGRAVITY_CLI_REASONING_EFFORT_LABELS[level]} ({level})
                    </option>
                  ))}
                </select>
              </label>
            </div>
          ) : (
            <>
              <label className="rw-field">
                <span className="rw-field__label">Model</span>
                <select
                  className="rw-select"
                  data-testid="bot-dialog-model"
                  value={modelValue}
                  onChange={(e) => setModelValue(e.target.value)}
                  disabled={saving}
                >
                  <option value="">{defaultModel ? `App default (${defaultModel.name})` : 'App default'}</option>
                  {overrideMissing && bot?.model && (
                    <option value={modelRefKey(bot.model)}>
                      {bot.model.provider}/{bot.model.id} (unavailable)
                    </option>
                  )}
                  {models.map((model) => {
                    const key = modelRefKey(model)
                    return (
                      <option key={key} value={key}>
                        {model.providerName || model.provider} — {model.name}
                      </option>
                    )
                  })}
                </select>
              </label>

              {(enabledServers.length > 0 || extraAssigned.length > 0) && (
                <div className="rw-field" data-testid="bot-mcp-servers-section">
                  <span className="rw-field__label">MCP servers</span>
                  <div className="rw-checklist">
                    {enabledServers.map((server) => (
                      <label key={server.name} className="rw-check-row">
                        <input
                          type="checkbox"
                          checked={selectedMcp.includes(server.name)}
                          data-testid={`bot-mcp-server-${server.name}`}
                          onChange={(e) => toggleMcp(server.name, e.target.checked)}
                        />
                        <span className="rw-check-row__text">
                          <span>{server.name}</span>
                          {server.description && <span className="rw-field__hint">{server.description}</span>}
                        </span>
                      </label>
                    ))}
                    {extraAssigned.map((serverName) => (
                      <label key={serverName} className="rw-check-row">
                        <input
                          type="checkbox"
                          checked={selectedMcp.includes(serverName)}
                          data-testid={`bot-mcp-server-${serverName}`}
                          onChange={(e) => toggleMcp(serverName, e.target.checked)}
                        />
                        <span>{serverName} (disabled or removed)</span>
                      </label>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}

          {bot?.templateProvenance && (
            <div className="rw-field" data-testid="remote-bot-template-provenance">
              <span className="rw-field__label">Created from Bot Template (read-only)</span>
              <div className="rw-readonly-templates">
                <div className="rw-readonly-template-row">
                  <span className="rw-readonly-template-row__name">{bot.templateProvenance.templateName}</span>
                  <span className="rw-readonly-template-row__meta">
                    {bot.templateProvenance.templateId} · rev {bot.templateProvenance.templateRevision}
                  </span>
                </div>
              </div>
            </div>
          )}

          {bot && (
            <div className="rw-field" data-testid="remote-bot-templates">
              <span className="rw-field__label">Assigned Bot Templates (read-only)</span>
              {bot.botTemplates && bot.botTemplates.length > 0 ? (
                <div className="rw-readonly-templates">
                  {bot.botTemplates.map((tpl) => (
                    <div
                      key={tpl.id}
                      className="rw-readonly-template-row"
                      data-testid={`remote-bot-creation-template-${tpl.id}`}
                    >
                      <span className="rw-readonly-template-row__name">{tpl.name}</span>
                      <span className="rw-readonly-template-row__meta">
                        {tpl.backend === 'cli-agent'
                          ? `CLI · ${tpl.cliModel ?? 'default'}${tpl.cliReasoningEffort ? ` · ${tpl.cliReasoningEffort}` : ''}`
                          : `${tpl.model ? `${tpl.model.provider}/${tpl.model.id}` : 'Pi'}${tpl.reasoningEffort ? ` · ${tpl.reasoningEffort}` : ''}`}
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="rw-field__hint">No Bot Templates assigned to this bot.</div>
              )}
              <div className="rw-field__hint">
                Bot Templates and bot assignments are managed in Desktop OpenGit (Preferences › Bot Templates and Edit
                bot).
              </div>
            </div>
          )}

          {bot && (
            <div className="rw-field" data-testid="remote-bot-cli-agent-templates">
              <span className="rw-field__label">CLI Agent Templates (read-only)</span>
              {bot.cliAgentTemplates && bot.cliAgentTemplates.length > 0 ? (
                <div className="rw-readonly-templates">
                  {bot.cliAgentTemplates.map((tpl) => (
                    <div
                      key={tpl.id}
                      className="rw-readonly-template-row"
                      data-testid={`remote-bot-template-${tpl.id}`}
                    >
                      <span className="rw-readonly-template-row__name">{tpl.name}</span>
                      <span className="rw-readonly-template-row__meta">
                        {tpl.harnessName} · {tpl.model}
                        {tpl.reasoningEffort ? ` · ${tpl.reasoningEffort}` : ''}
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="rw-field__hint">No CLI Agent Templates assigned to this bot.</div>
              )}
              <div className="rw-field__hint">
                CLI Agent Templates and bot assignments are managed in Desktop OpenGit (Preferences › CLI Agent
                Templates and Edit bot).
              </div>
            </div>
          )}

          {bot && (
            <section className="rw-admin-section" data-testid="bot-admin-access-section">
              <div className="rw-admin-section__head">
                <span className="rw-admin-section__label">
                  <ShieldCheck className="rw-icon-xs rw-admin-section__icon" aria-hidden />
                  <span>Admin access</span>
                </span>
              </div>
              <label className="rw-admin-section__toggle">
                <input
                  type="checkbox"
                  checked={adminAccess}
                  disabled={saving}
                  data-testid="bot-admin-access-toggle"
                  aria-describedby="rw-bot-admin-access-warning"
                  onChange={(e) => setAdminAccess(e.target.checked)}
                />
                <span>Grant Admin access to this {isSubBot ? 'team member' : 'bot'}</span>
              </label>
              <div
                id="rw-bot-admin-access-warning"
                className="rw-admin-section__warning"
                role="note"
                data-testid="bot-admin-access-warning"
              >
                <ShieldAlert className="rw-icon-xs rw-admin-section__warning-icon" aria-hidden />
                <p className="rw-admin-section__warning-text">
                  <strong>High-trust permission:</strong> Admin bots act on your behalf and can manage profile
                  configuration — Bot templates, CLI Agent templates, text-only managed Skill Library skills, and
                  profile MCP servers (including <strong>stdio MCP server commands</strong> that run local programs).
                  Admin access is never inherited by sub-bots, and only you can grant or revoke it here.
                </p>
              </div>
            </section>
          )}

          {error && (
            <div className="rw-form-error" role="alert" data-testid="bot-dialog-error">
              {error}
            </div>
          )}
        </div>
        <div className="rw-sheet__foot">
          <button type="button" className="rw-btn" disabled={saving} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="rw-btn rw-btn--primary" disabled={saving} data-testid="bot-dialog-submit">
            {saving ? 'Saving…' : bot ? 'Save changes' : 'Create bot'}
          </button>
        </div>
      </form>
    </div>
  )
}

export function CompactDialog({
  botName,
  onClose,
  onConfirm,
}: {
  botName: string
  onClose: () => void
  onConfirm: (instructions?: string) => Promise<void>
}) {
  useEscapeClose(onClose)
  const [instructions, setInstructions] = useState('')
  const [submitting, setSubmitting] = useState(false)

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    setSubmitting(true)
    try {
      await onConfirm(instructions.trim() || undefined)
      onClose()
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="rw-backdrop" role="dialog" aria-modal="true" aria-label="Compact conversation" data-testid="compact-dialog" onClick={onClose}>
      <form className="rw-sheet" onClick={(e) => e.stopPropagation()} onSubmit={(e) => void handleSubmit(e)}>
        <div className="rw-sheet__head">
          <h2>Compact conversation</h2>
          <button type="button" className="rw-icon-btn" aria-label="Close" onClick={onClose}>
            <X className="rw-icon" aria-hidden />
          </button>
        </div>
        <div className="rw-sheet__body">
          <p className="rw-sheet__desc">
            Summarize older turns in &ldquo;{botName}&rdquo; into a compact rolling summary. The full transcript stays
            intact and searchable.
          </p>
          <label className="rw-field">
            <span className="rw-field__label">Focus instructions (optional)</span>
            <textarea
              className="rw-textarea"
              data-testid="compact-instructions"
              rows={3}
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              placeholder="e.g. Preserve key architectural decisions and open questions…"
              autoFocus
              disabled={submitting}
            />
          </label>
        </div>
        <div className="rw-sheet__foot">
          <button type="button" className="rw-btn" disabled={submitting} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="rw-btn rw-btn--primary" disabled={submitting} data-testid="compact-submit">
            {submitting ? 'Compacting…' : 'Compact now'}
          </button>
        </div>
      </form>
    </div>
  )
}

export function ConfirmDialog({
  title,
  description,
  body,
  confirmLabel,
  danger = true,
  onClose,
  onConfirm,
}: {
  title: string
  description: string
  body?: ReactNode
  confirmLabel: string
  danger?: boolean
  onClose: () => void
  onConfirm: () => Promise<void> | void
}) {
  useEscapeClose(onClose)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleConfirm = async () => {
    setBusy(true)
    setError(null)
    try {
      await onConfirm()
      onClose()
    } catch (cause) {
      setError(remoteErrorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="rw-backdrop" role="dialog" aria-modal="true" aria-label={title} data-testid="confirm-dialog" onClick={onClose}>
      <div className="rw-sheet rw-sheet--sm" onClick={(e) => e.stopPropagation()}>
        <div className="rw-sheet__head">
          <h2>{title}</h2>
          <button type="button" className="rw-icon-btn" aria-label="Close" onClick={onClose}>
            <X className="rw-icon" aria-hidden />
          </button>
        </div>
        <div className="rw-sheet__body">
          <p className="rw-sheet__desc">{description}</p>
          {body}
          {error && (
            <div className="rw-form-error" role="alert" data-testid="confirm-error">
              {error}
            </div>
          )}
        </div>
        <div className="rw-sheet__foot">
          <button type="button" className="rw-btn" disabled={busy} data-testid="confirm-cancel" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className={danger ? 'rw-btn rw-btn--danger' : 'rw-btn rw-btn--primary'}
            disabled={busy}
            data-testid="confirm-ok"
            onClick={() => void handleConfirm()}
          >
            {busy ? 'Working…' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}

export function ImageLightbox({
  items,
  activeIndex,
  onSelect,
  onClose,
}: {
  items: readonly RemoteImagePreviewItem[]
  activeIndex: number
  onSelect: (index: number) => void
  onClose: () => void
}) {
  useEscapeClose(onClose)
  const item = items[activeIndex]
  if (!item) return null
  const hasMultiple = items.length > 1

  return (
    <div className="rw-lightbox" role="dialog" aria-modal="true" aria-label={item.name} data-testid="image-preview-modal" onClick={onClose}>
      <div className="rw-lightbox__bar" onClick={(e) => e.stopPropagation()}>
        <span className="rw-lightbox__title">{item.name}</span>
        <div className="rw-lightbox__actions">
          {item.downloadUrl && (
            <a
              className="rw-icon-btn"
              href={item.downloadUrl}
              download={item.name}
              aria-label={`Download ${item.name}`}
              data-testid="image-preview-download"
            >
              <Download className="rw-icon" aria-hidden />
            </a>
          )}
          <button type="button" className="rw-icon-btn" aria-label="Close preview" data-testid="image-preview-close" onClick={onClose}>
            <X className="rw-icon" aria-hidden />
          </button>
        </div>
      </div>
      <div className="rw-lightbox__stage" onClick={(e) => e.stopPropagation()}>
        {hasMultiple && (
          <button
            type="button"
            className="rw-icon-btn rw-lightbox__nav"
            aria-label="Previous image"
            onClick={() => onSelect((activeIndex - 1 + items.length) % items.length)}
          >
            <ChevronLeft className="rw-icon" aria-hidden />
          </button>
        )}
        <img className="rw-lightbox__img" src={item.src} alt={item.name} />
        {hasMultiple && (
          <button
            type="button"
            className="rw-icon-btn rw-lightbox__nav"
            aria-label="Next image"
            onClick={() => onSelect((activeIndex + 1) % items.length)}
          >
            <ChevronRight className="rw-icon" aria-hidden />
          </button>
        )}
      </div>
      {item.detail && <div className="rw-lightbox__caption">{item.detail}</div>}
    </div>
  )
}
