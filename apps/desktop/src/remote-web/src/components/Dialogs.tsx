/**
 * Mobile-friendly modal / bottom-sheet dialogs for the Remote Web client:
 * - Create / Edit Bot (name, profile, model, MCP server checklist)
 * - Compact Conversation (optional focus instructions)
 * - Confirm destructive action (delete bot, attachment, knowledge)
 * - Full-screen Image Preview lightbox with download link
 */
import { useEffect, useState, type FormEvent } from 'react'
import { ChevronLeft, ChevronRight, Download, X } from 'lucide-react'
import type { AgentModelInfo } from '@shared/agentChat'
import { botNameError, type CreateBotInput, type UpdateBotInput } from '@shared/bots'
import type { RemoteWebBotSummary, RemoteWebMcpServerSummary } from '@shared/remoteWeb'
import { modelRefKey, parseModelRefKey } from '@shared/settings'
import { remoteErrorMessage } from '../api'
import type { RemoteImagePreviewItem } from './TranscriptView'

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
  models,
  defaultModel,
  mcpServers,
  onClose,
  onSave,
}: {
  bot: RemoteWebBotSummary | null
  models: readonly AgentModelInfo[]
  defaultModel: AgentModelInfo | null
  mcpServers: readonly RemoteWebMcpServerSummary[]
  onClose: () => void
  onSave: (data: CreateBotInput | UpdateBotInput) => Promise<void>
}) {
  useEscapeClose(onClose)

  const enabledServers = mcpServers.filter((s) => s.enabled)
  const initialSelectedMcp = bot
    ? [...(bot.mcpServers ?? [])]
    : enabledServers.filter((s) => s.defaultForNewBots).map((s) => s.name)

  const [name, setName] = useState(bot?.name ?? '')
  const [profile, setProfile] = useState(bot?.profile ?? '')
  const [modelValue, setModelValue] = useState(bot?.model ? modelRefKey(bot.model) : '')
  const [selectedMcp, setSelectedMcp] = useState<string[]>(initialSelectedMcp)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const extraAssigned = selectedMcp.filter((item) => !enabledServers.some((s) => s.name === item))

  const toggleMcp = (serverName: string, checked: boolean) => {
    setSelectedMcp((prev) =>
      checked ? (prev.includes(serverName) ? prev : [...prev, serverName]) : prev.filter((item) => item !== serverName),
    )
  }

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    const validationErr = botNameError(name)
    if (validationErr) {
      setError(validationErr)
      return
    }
    setSaving(true)
    setError(null)
    try {
      await onSave({
        name: name.trim(),
        profile,
        model: modelValue ? parseModelRefKey(modelValue) : null,
        mcpServers: selectedMcp,
      })
      onClose()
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
    <div className="rw-backdrop" role="dialog" aria-modal="true" aria-label={bot ? 'Edit bot' : 'New bot'} data-testid="bot-form-dialog" onClick={onClose}>
      <form className="rw-sheet" onClick={(e) => e.stopPropagation()} onSubmit={(e) => void handleSubmit(e)}>
        <div className="rw-sheet__head">
          <h2>{bot ? 'Edit bot' : 'New bot'}</h2>
          <button type="button" className="rw-icon-btn" aria-label="Close" onClick={onClose}>
            <X className="rw-icon" aria-hidden />
          </button>
        </div>
        <div className="rw-sheet__body">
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

          <label className="rw-field">
            <span className="rw-field__label">Profile</span>
            <textarea
              className="rw-textarea"
              data-testid="bot-dialog-profile"
              rows={5}
              value={profile}
              onChange={(e) => setProfile(e.target.value)}
              placeholder="Describe this bot’s role, expertise, and tone (Markdown)…"
              disabled={saving}
            />
          </label>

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
  confirmLabel,
  danger = true,
  onClose,
  onConfirm,
}: {
  title: string
  description: string
  confirmLabel: string
  danger?: boolean
  onClose: () => void
  onConfirm: () => Promise<void> | void
}) {
  useEscapeClose(onClose)
  const [busy, setBusy] = useState(false)

  const handleConfirm = async () => {
    setBusy(true)
    try {
      await onConfirm()
      onClose()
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
