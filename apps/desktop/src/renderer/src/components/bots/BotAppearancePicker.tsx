import { useEffect, useRef, useState } from 'react'
import { Check, Image as ImageIcon, Smile, Trash2, Upload } from 'lucide-react'
import {
  BOT_AVATAR_ACCEPT_ATTR,
  BOT_AVATAR_COLORS,
  BOT_AVATAR_EMOJIS,
  validateBotAvatarEmoji,
  validateBotAvatarImageFile,
  type BotAvatarColorId,
  type BotAvatarKind,
} from '@shared/bots'
import { cx } from '@renderer/util/cx'
import { Button } from '@renderer/ui/Button'
import { BotAvatar } from './BotAvatar'

export interface BotAppearanceDraft {
  mode: BotAvatarKind
  avatarColor: BotAvatarColorId
  avatarEmoji: string
  /** Existing persisted image version on the bot (null for new bots or bots without an image). */
  existingImageVersion: string | null
  /** True when the user clicked Remove image on an existing bot image. */
  removeExistingImage: boolean
  /** Newly selected image file waiting to be uploaded on submit. */
  pendingImageFile: File | null
  /** Inline validation error blocking submission when custom emoji input is invalid. */
  emojiError: string | null
  /** Inline validation error for an invalid chosen image file. */
  imageError: string | null
}

/**
 * Shared desktop appearance editor for New Bot and Edit Bot dialogs:
 * live preview, 10-color accessible swatch row, Emoji / Image mode toggle,
 * curated emoji grid + custom single-grapheme input, and PNG/JPEG/WebP image upload/replace/remove.
 */
export function BotAppearancePicker({
  botId,
  botName,
  busy = false,
  waitingApproval = false,
  draft,
  onChange,
}: {
  botId: string
  botName: string
  busy?: boolean
  waitingApproval?: boolean
  draft: BotAppearanceDraft
  onChange: (next: BotAppearanceDraft) => void
}) {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [customInput, setCustomInput] = useState<string>(() =>
    (BOT_AVATAR_EMOJIS as readonly string[]).includes(draft.avatarEmoji) ? '' : draft.avatarEmoji,
  )
  const previewUrlRef = useRef<string | null>(null)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)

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

  const hasExistingImage = Boolean(draft.existingImageVersion && !draft.removeExistingImage)
  const hasActiveImage = Boolean(draft.pendingImageFile || hasExistingImage)
  const previewKind: BotAvatarKind = draft.mode === 'image' && hasActiveImage ? 'image' : 'emoji'

  const selectColor = (colorId: BotAvatarColorId) => {
    onChange({ ...draft, avatarColor: colorId })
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
    const nextColor = BOT_AVATAR_COLORS[nextIndex]
    selectColor(nextColor.id)
    const parent = event.currentTarget.parentElement
    const buttons = parent?.querySelectorAll<HTMLButtonElement>('[role="radio"]')
    buttons?.[nextIndex]?.focus()
  }

  const selectCuratedEmoji = (emoji: string) => {
    setCustomInput('')
    onChange({
      ...draft,
      mode: 'emoji',
      avatarEmoji: emoji,
      emojiError: null,
    })
  }

  const handleCustomEmojiChange = (raw: string) => {
    setCustomInput(raw)
    if (!raw) {
      onChange({ ...draft, emojiError: null })
      return
    }
    const check = validateBotAvatarEmoji(raw)
    if (check.ok) {
      onChange({
        ...draft,
        mode: 'emoji',
        avatarEmoji: check.emoji,
        emojiError: null,
      })
    } else {
      onChange({
        ...draft,
        emojiError: check.error,
      })
    }
  }

  const handleFileSelected = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    const err = validateBotAvatarImageFile(file)
    if (err) {
      onChange({
        ...draft,
        mode: 'image',
        imageError: err,
      })
      return
    }
    replacePreviewUrl(file)
    onChange({
      ...draft,
      mode: 'image',
      pendingImageFile: file,
      removeExistingImage: false,
      imageError: null,
    })
  }

  const handleRemoveImage = () => {
    replacePreviewUrl(null)
    onChange({
      ...draft,
      pendingImageFile: null,
      removeExistingImage: Boolean(draft.existingImageVersion),
      imageError: null,
    })
  }

  return (
    <div className="og-bot-appearance" data-testid="bot-appearance-picker">
      <div className="og-bot-appearance__preview-row">
        <div className="og-bot-appearance__preview-wrap" data-testid="bot-appearance-preview">
          <BotAvatar
            bot={{
              id: botId,
              name: botName.trim() || 'Bot',
              avatarKind: previewKind,
              avatarColor: draft.avatarColor,
              avatarEmoji: draft.avatarEmoji,
              avatarImageVersion: hasExistingImage ? draft.existingImageVersion : null,
              avatarPreviewUrl: draft.mode === 'image' ? previewUrl : null,
              busy,
              waitingApproval,
            }}
            size="lg"
            testId="bot-appearance-preview-avatar"
          />
        </div>
        <div className="og-bot-appearance__preview-meta">
          <div className="og-bot-appearance__preview-title">Appearance</div>
          <div className="og-bot-appearance__preview-sub">
            {previewKind === 'image'
              ? 'Custom image over selected color backdrop'
              : 'Color and emoji shown across bot lists and chat'}
          </div>
          <div className="og-bot-appearance__mode-tabs" role="group" aria-label="Avatar type">
            <button
              type="button"
              className={cx('og-bot-appearance__mode-btn', draft.mode === 'emoji' && 'og-bot-appearance__mode-btn--active')}
              aria-pressed={draft.mode === 'emoji'}
              data-testid="bot-avatar-mode-emoji"
              onClick={() => onChange({ ...draft, mode: 'emoji', imageError: null })}
            >
              <Smile className="og-btn__icon" aria-hidden />
              <span>Emoji</span>
            </button>
            <button
              type="button"
              className={cx('og-bot-appearance__mode-btn', draft.mode === 'image' && 'og-bot-appearance__mode-btn--active')}
              aria-pressed={draft.mode === 'image'}
              data-testid="bot-avatar-mode-image"
              onClick={() => onChange({ ...draft, mode: 'image' })}
            >
              <ImageIcon className="og-btn__icon" aria-hidden />
              <span>Image</span>
            </button>
          </div>
        </div>
      </div>

      <div className="og-bot-appearance__section">
        <span className="og-field__label">Color</span>
        <div
          className="og-bot-appearance__colors"
          role="radiogroup"
          aria-label="Avatar color"
          data-testid="bot-avatar-color-list"
        >
          {BOT_AVATAR_COLORS.map((color, index) => {
            const selected = draft.avatarColor === color.id
            return (
              <button
                key={color.id}
                type="button"
                role="radio"
                aria-checked={selected}
                aria-label={color.label}
                title={color.label}
                tabIndex={selected ? 0 : -1}
                className={cx('og-bot-appearance__swatch', selected && 'og-bot-appearance__swatch--selected')}
                data-avatar-color={color.id}
                data-selected={selected ? 'true' : 'false'}
                data-testid={`bot-avatar-color-${color.id}`}
                onClick={() => selectColor(color.id)}
                onKeyDown={(e) => handleColorKeyDown(e, index)}
              >
                {selected && <Check className="og-bot-appearance__swatch-check" aria-hidden />}
              </button>
            )
          })}
        </div>
      </div>

      {draft.mode === 'emoji' ? (
        <div className="og-bot-appearance__section">
          <span className="og-field__label">Emoji</span>
          <div className="og-bot-appearance__emoji-grid" role="group" aria-label="Choose an emoji" data-testid="bot-avatar-emoji-grid">
            {BOT_AVATAR_EMOJIS.map((emoji) => {
              const selected = draft.avatarEmoji === emoji && !draft.emojiError
              return (
                <button
                  key={emoji}
                  type="button"
                  className={cx('og-bot-appearance__emoji-btn', selected && 'og-bot-appearance__emoji-btn--selected')}
                  aria-label={`Emoji ${emoji}`}
                  aria-pressed={selected}
                  data-emoji={emoji}
                  data-testid="bot-avatar-emoji-option"
                  onClick={() => selectCuratedEmoji(emoji)}
                >
                  {emoji}
                </button>
              )
            })}
          </div>
          <div className="og-bot-appearance__custom-emoji">
            <input
              type="text"
              className={cx('og-input og-bot-appearance__custom-input', draft.emojiError && 'og-input--error')}
              aria-label="Custom emoji"
              placeholder="Or type / paste a custom emoji…"
              value={customInput}
              data-testid="bot-avatar-custom-emoji"
              onChange={(e) => handleCustomEmojiChange(e.target.value)}
            />
            {draft.emojiError && (
              <span className="og-error-text" role="alert" data-testid="bot-avatar-emoji-error">
                {draft.emojiError}
              </span>
            )}
          </div>
        </div>
      ) : (
        <div className="og-bot-appearance__section" data-testid="bot-avatar-image-panel">
          <span className="og-field__label">Avatar image</span>
          <input
            ref={fileInputRef}
            type="file"
            accept={BOT_AVATAR_ACCEPT_ATTR}
            className="og-bot-appearance__file-input"
            data-testid="bot-avatar-image-input"
            onChange={handleFileSelected}
          />
          <div className="og-bot-appearance__image-actions">
            <Button
              type="button"
              size="sm"
              onClick={() => fileInputRef.current?.click()}
              data-testid="bot-avatar-upload-btn"
            >
              <Upload className="og-btn__icon" aria-hidden />
              <span>{hasActiveImage ? 'Replace image…' : 'Choose image…'}</span>
            </Button>
            {hasActiveImage && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={handleRemoveImage}
                data-testid="bot-avatar-remove-btn"
              >
                <Trash2 className="og-btn__icon" aria-hidden />
                <span>Remove image</span>
              </Button>
            )}
          </div>
          <span className="og-hint">
            PNG, JPEG, or WebP up to 5 MB. Cropped to circle center-cover; color remains visible behind transparency.
          </span>
          {draft.pendingImageFile && (
            <span className="og-bot-appearance__file-name" data-testid="bot-avatar-pending-file">
              Selected: {draft.pendingImageFile.name}
            </span>
          )}
          {draft.imageError && (
            <span className="og-error-text" role="alert" data-testid="bot-avatar-image-error">
              {draft.imageError}
            </span>
          )}
        </div>
      )}
    </div>
  )
}
