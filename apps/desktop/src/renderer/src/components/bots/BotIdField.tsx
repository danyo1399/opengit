import { useEffect, useId, useRef, useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { errorMessage } from '@renderer/api/client'
import { toast } from '@renderer/state/uiStore'
import { Button } from '@renderer/ui/Button'
import { writeClipboardText } from '@renderer/util/clipboard'
import { cx } from '@renderer/util/cx'

export type BotIdToastFn = (tone: 'success' | 'error', title: string, detail?: string) => void

/** Copy a bot's canonical ID to the clipboard and report success/error via toast. */
export async function copyBotIdValue(
  botId: string,
  options?: {
    writeClipboard?: (text: string) => Promise<void>
    onToast?: BotIdToastFn
  },
): Promise<boolean> {
  const writer = options?.writeClipboard ?? writeClipboardText
  const notify = options?.onToast ?? toast
  try {
    await writer(botId)
    notify('success', 'Bot ID copied')
    return true
  } catch (cause) {
    notify('error', 'Could not copy bot ID', errorMessage(cause))
    return false
  }
}

export interface BotIdFieldProps {
  /** Exact stable canonical bot ID (`bot.id`). */
  botId: string
  /** Optional clipboard writer override for testing. */
  writeClipboard?: (text: string) => Promise<void>
  /** Optional toast callback override for testing. */
  onToast?: BotIdToastFn
}

/**
 * Read-only Bot ID display row with an accessible one-click Copy button,
 * rendered inside the Desktop "Edit bot" and "Edit sub-bot" dialogs.
 */
export function BotIdField({ botId, writeClipboard, onToast }: BotIdFieldProps) {
  const labelId = useId()
  const [copied, setCopied] = useState(false)
  const mountedRef = useRef(true)
  const resetTimerRef = useRef<number | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current)
        resetTimerRef.current = null
      }
    }
  }, [])

  const handleCopy = async () => {
    const ok = await copyBotIdValue(botId, { writeClipboard, onToast })
    if (!mountedRef.current) return
    if (resetTimerRef.current !== null) {
      window.clearTimeout(resetTimerRef.current)
      resetTimerRef.current = null
    }
    if (ok) {
      setCopied(true)
      resetTimerRef.current = window.setTimeout(() => {
        if (!mountedRef.current) return
        setCopied(false)
        resetTimerRef.current = null
      }, 2000)
    } else {
      setCopied(false)
    }
  }

  return (
    <div className="og-field" data-testid="bot-edit-id-row">
      <span className="og-field__label" id={labelId}>
        Bot ID
      </span>
      <div className="og-bots__id-row">
        <code
          className="og-bots__id-value selectable"
          aria-labelledby={labelId}
          data-testid="bot-edit-id-value"
        >
          {botId}
        </code>
        <Button
          size="sm"
          icon={copied ? Check : Copy}
          className={cx('og-bots__id-copy', copied && 'og-bots__id-copy--done')}
          aria-label={copied ? 'Copied bot ID' : 'Copy bot ID'}
          data-testid="bot-edit-id-copy"
          onClick={() => void handleCopy()}
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      <span className="og-hint">Stable canonical identifier; renaming the bot does not change it.</span>
    </div>
  )
}
