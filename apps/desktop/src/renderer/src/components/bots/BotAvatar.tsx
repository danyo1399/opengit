import { useState } from 'react'
import { LoaderCircle } from 'lucide-react'
import {
  botAvatarMediaUrl,
  normalizeBotAvatarFields,
  type BotAvatarColorId,
  type BotAvatarKind,
} from '@shared/bots'
import { cx } from '@renderer/util/cx'

export interface BotAvatarSubject {
  id: string
  name: string
  avatarKind?: BotAvatarKind
  avatarColor?: BotAvatarColorId
  avatarEmoji?: string
  avatarImageVersion?: string | null
  /** Optional transient local object URL used by dialogs before upload. */
  avatarPreviewUrl?: string | null
  busy?: boolean
  waitingApproval?: boolean
}

/**
 * Circular bot avatar rendering either a custom image (`object-fit: cover`) or
 * a single-grapheme emoji over the bot's persisted palette backdrop color,
 * preserving busy and waiting-approval status badges.
 *
 * Uses `data-avatar-color` / `data-avatar-kind` attributes and CSS custom
 * properties (zero inline styles). Automatically falls back to the retained
 * emoji + color if the image fails to load.
 */
export function BotAvatar({
  bot,
  size = 'md',
  testId = 'bot-avatar',
}: {
  bot: BotAvatarSubject
  size?: 'sm' | 'md' | 'lg'
  testId?: string
}) {
  const normalized = normalizeBotAvatarFields(
    {
      avatarKind: bot.avatarKind,
      avatarColor: bot.avatarColor,
      avatarEmoji: bot.avatarEmoji,
      avatarImageVersion: bot.avatarImageVersion,
    },
    bot.id,
  )

  const imageSrc =
    bot.avatarPreviewUrl ??
    (normalized.avatarKind === 'image' && normalized.avatarImageVersion
      ? botAvatarMediaUrl(bot.id, normalized.avatarImageVersion)
      : null)

  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  const showImage = Boolean(imageSrc && failedSrc !== imageSrc)

  return (
    <span
      className={cx('og-bot-avatar', `og-bot-avatar--${size}`, showImage && 'og-bot-avatar--image')}
      data-testid={testId}
      data-avatar-kind={showImage ? 'image' : 'emoji'}
      data-avatar-color={normalized.avatarColor}
      aria-hidden
    >
      {showImage ? (
        <img
          className="og-bot-avatar__img"
          src={imageSrc!}
          alt=""
          onError={() => setFailedSrc(imageSrc)}
        />
      ) : (
        <span className="og-bot-avatar__emoji">{normalized.avatarEmoji}</span>
      )}
      {bot.busy && (
        <span className="og-bot-avatar__status og-bot-avatar__status--busy" data-testid="bot-working-indicator">
          <LoaderCircle className="og-chat__spin" />
        </span>
      )}
      {!bot.busy && bot.waitingApproval && (
        <span className="og-bot-avatar__status og-bot-avatar__status--waiting" data-testid="bot-waiting-indicator" />
      )}
    </span>
  )
}
