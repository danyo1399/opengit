/**
 * Accessible, strictly CSP-safe (zero inline styles) full-view modal for
 * inspecting complete bot tool-call arguments and output without the 240px
 * inline preview height cap. Shared by Desktop Bot chat, Desktop read-only
 * channel transcript drawer, and Remote Web Bot chat.
 */
import { useEffect, useId, useRef } from 'react'
import { createPortal } from 'react-dom'
import {
  Check,
  CircleAlert,
  CircleHelp,
  Copy,
  LoaderCircle,
  Wrench,
  X,
} from 'lucide-react'
import {
  formatElapsed,
  formatToolSafetyCapNotice,
  LEGACY_TOOL_ARGS_UNAVAILABLE_NOTE,
  TOOL_DETAIL_LOADING_LABEL,
  toolCallSectionLabel,
  type AgentApprovalState,
  type AgentTranscriptItem,
  type ResolvedToolCallDetails,
} from '@shared/agentChat'
import { projectLegacyAntigravityToolItem } from '@shared/antigravityTools'
import { cx } from '@renderer/util/cx'

export type ToolCopyPhase = 'idle' | 'loading' | 'copied'

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'textarea:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ')

const STATUS_LABELS: Record<'running' | 'done' | 'error', string> = {
  running: 'Running',
  done: 'Completed',
  error: 'Error',
}

const APPROVAL_LABELS: Record<AgentApprovalState, string> = {
  pending: 'Awaiting approval',
  allowed: 'Allowed',
  denied: 'Denied',
}

export interface ToolDetailDialogProps {
  item: Extract<AgentTranscriptItem, { kind: 'tool' }>
  resolved: ResolvedToolCallDetails
  actorLabel?: string
  loadingFull?: boolean
  /** True when the card still holds only a transport preview (unhydrated or failed fetch). */
  needsFetch?: boolean
  loadFullError?: string | null
  onRetryLoad?: () => void
  copyStates: {
    all: ToolCopyPhase
    input: ToolCopyPhase
    output: ToolCopyPhase
  }
  onCopyAll: () => void
  onCopyInput: () => void
  onCopyOutput: () => void
  onClose: () => void
  variant: 'desktop' | 'remote-web'
  testIdPrefix?: string
}

export function ToolDetailDialog({
  item: rawItem,
  resolved,
  actorLabel,
  loadingFull = false,
  needsFetch = false,
  loadFullError = null,
  onRetryLoad,
  copyStates,
  onCopyAll,
  onCopyInput,
  onCopyOutput,
  onClose,
  variant,
  testIdPrefix = 'bot',
}: ToolDetailDialogProps) {
  const item = projectLegacyAntigravityToolItem(rawItem)
  const titleId = useId()
  const panelRef = useRef<HTMLDivElement>(null)
  const closeBtnRef = useRef<HTMLButtonElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  // Move initial focus inside the dialog and restore focus to the invoking control on close.
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    ;(closeBtnRef.current ?? panelRef.current)?.focus()
    return () => {
      if (previous?.isConnected) {
        previous.focus()
      }
    }
  }, [])

  // Keyboard focus trap (Tab / Shift+Tab) and Escape-to-close (capturing so underlying drawers stay open).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onCloseRef.current()
        return
      }
      if (event.key !== 'Tab') return
      const panel = panelRef.current
      if (!panel) return
      const focusables = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
        (el) => el.offsetParent !== null || el === document.activeElement,
      )
      if (focusables.length === 0) {
        event.preventDefault()
        panel.focus()
        return
      }
      const first = focusables[0]!
      const last = focusables[focusables.length - 1]!
      const active = document.activeElement as HTMLElement | null
      if (!active || !panel.contains(active)) {
        event.preventDefault()
        ;(event.shiftKey ? last : first).focus()
        return
      }
      if (event.shiftKey) {
        if (active === first || active === panel) {
          event.preventDefault()
          last.focus()
        }
      } else if (active === last) {
        event.preventDefault()
        first.focus()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])

  const waiting = item.approval?.answer === 'pending'
  const running = item.status === 'running' && !waiting
  const Icon = waiting ? CircleHelp : running ? LoaderCircle : item.status === 'error' ? CircleAlert : Wrench
  const p = variant === 'desktop' ? 'og-tool-modal' : 'rw-tool-modal'
  const iconCls = variant === 'desktop' ? 'og-btn__icon' : 'rw-icon'
  const spinCls = variant === 'desktop' ? 'og-chat__spin' : 'rw-spin'
  const inputLabel = toolCallSectionLabel(item.name)
  const canCopyInput = Boolean(resolved.inputText || resolved.isLegacyMissingRawArgs || item.inputTruncated || item.hasRawArgs)
  const canCopyOutput = Boolean(resolved.outputText || item.outputTruncated)

  const renderCopyIcon = (phase: ToolCopyPhase) => {
    if (phase === 'loading') return <LoaderCircle className={cx(iconCls, spinCls)} aria-hidden />
    if (phase === 'copied') return <Check className={iconCls} aria-hidden />
    return <Copy className={iconCls} aria-hidden />
  }

  const dialogNode = (
    <div
      className={`${p}__backdrop`}
      data-testid={`${testIdPrefix}-tool-modal-backdrop`}
      onClick={onClose}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={cx(p, `${p}--${item.status}`)}
        data-testid={`${testIdPrefix}-tool-modal`}
        onClick={(event) => event.stopPropagation()}
      >
        <div className={`${p}__head`}>
          <div className={`${p}__title-wrap`}>
            <Icon className={cx(iconCls, running && spinCls)} aria-hidden />
            {actorLabel && <span className={`${p}__actor`}>{actorLabel}</span>}
            <h2 id={titleId} className={`${p}__title`}>
              {item.name}
            </h2>
            {item.rawToolName && item.rawToolName !== item.name && (
              <span className={`${p}__badge`} data-testid={`${testIdPrefix}-tool-modal-raw-name`}>
                {item.rawToolName}
              </span>
            )}
            <span className={cx(`${p}__status`, `${p}__status--${item.status}`)}>
              {STATUS_LABELS[item.status]}
            </span>
            {item.approval && (
              <span className={cx(`${p}__approval`, `${p}__approval--${item.approval.answer}`)}>
                {APPROVAL_LABELS[item.approval.answer]}
              </span>
            )}
            {!waiting && item.durationMs !== undefined && (
              <span className={`${p}__duration`}>{formatElapsed(item.durationMs)}</span>
            )}
          </div>
          <div className={`${p}__head-actions`}>
            <button
              type="button"
              className={cx(`${p}__btn`, copyStates.all === 'copied' && `${p}__btn--copied`)}
              aria-label={
                copyStates.all === 'loading'
                  ? TOOL_DETAIL_LOADING_LABEL
                  : copyStates.all === 'copied'
                    ? 'Copied tool call'
                    : 'Copy tool call'
              }
              disabled={copyStates.all === 'loading'}
              data-testid={`${testIdPrefix}-tool-modal-copy-all`}
              onClick={onCopyAll}
            >
              {renderCopyIcon(copyStates.all)}
              <span>
                {copyStates.all === 'loading' ? 'Loading…' : copyStates.all === 'copied' ? 'Copied' : 'Copy all'}
              </span>
            </button>
            <button
              ref={closeBtnRef}
              type="button"
              className={`${p}__close`}
              aria-label="Close full view"
              data-testid={`${testIdPrefix}-tool-modal-close`}
              onClick={onClose}
            >
              <X className={iconCls} aria-hidden />
            </button>
          </div>
        </div>

        <div className={`${p}__body`}>
          {item.summary.trim() && (
            <div className={`${p}__summary selectable`} data-testid={`${testIdPrefix}-tool-modal-summary`}>
              {item.summary}
            </div>
          )}

          {loadingFull && (
            <div className={`${p}__loading`} role="status" data-testid={`${testIdPrefix}-tool-modal-loading`}>
              <LoaderCircle className={cx(iconCls, spinCls)} aria-hidden />
              <span>{TOOL_DETAIL_LOADING_LABEL}</span>
            </div>
          )}

          {loadFullError && (
            <div className={`${p}__error`} role="alert" data-testid={`${testIdPrefix}-tool-modal-error`}>
              <span>{loadFullError}</span>
              {onRetryLoad && (
                <button
                  type="button"
                  className={`${p}__btn`}
                  data-testid={`${testIdPrefix}-tool-modal-retry`}
                  onClick={onRetryLoad}
                >
                  Retry
                </button>
              )}
            </div>
          )}

          <section className={`${p}__section`}>
            <div className={`${p}__section-head`}>
              <div className={`${p}__section-title`}>
                <span>{inputLabel}</span>
                {resolved.hasRawArgs && <span className={`${p}__badge`}>JSON</span>}
              </div>
              {canCopyInput && (
                <button
                  type="button"
                  className={cx(`${p}__btn`, copyStates.input === 'copied' && `${p}__btn--copied`)}
                  aria-label={
                    copyStates.input === 'copied'
                      ? `Copied ${inputLabel.toLowerCase()}`
                      : `Copy ${inputLabel.toLowerCase()}`
                  }
                  disabled={copyStates.input === 'loading'}
                  data-testid={`${testIdPrefix}-tool-modal-copy-input`}
                  onClick={onCopyInput}
                >
                  {renderCopyIcon(copyStates.input)}
                  <span>
                    {copyStates.input === 'loading'
                      ? 'Loading…'
                      : copyStates.input === 'copied'
                        ? 'Copied'
                        : `Copy ${inputLabel.toLowerCase()}`}
                  </span>
                </button>
              )}
            </div>
            {!loadingFull && !needsFetch && resolved.inputStorageTruncated && (
              <div
                className={cx(`${p}__note`, `${p}__note--warning`)}
                data-testid={`${testIdPrefix}-tool-modal-input-truncated`}
              >
                {formatToolSafetyCapNotice(resolved.inputText.length, resolved.inputTotalChars)}
              </div>
            )}
            {!loadingFull && !needsFetch && !resolved.inputStorageTruncated && resolved.isLegacyMissingRawArgs && (
              <div className={`${p}__note`} data-testid={`${testIdPrefix}-tool-modal-legacy-note`}>
                {LEGACY_TOOL_ARGS_UNAVAILABLE_NOTE}
              </div>
            )}
            {resolved.inputText ? (
              <pre className={`${p}__pre selectable`} data-testid={`${testIdPrefix}-tool-modal-input`}>
                {resolved.inputText}
              </pre>
            ) : (
              <div className={`${p}__empty`}>No arguments recorded.</div>
            )}
          </section>

          <section className={`${p}__section`}>
            <div className={`${p}__section-head`}>
              <div className={`${p}__section-title`}>
                <span>Output</span>
              </div>
              {canCopyOutput && (
                <button
                  type="button"
                  className={cx(`${p}__btn`, copyStates.output === 'copied' && `${p}__btn--copied`)}
                  aria-label={copyStates.output === 'copied' ? 'Copied output' : 'Copy output'}
                  disabled={copyStates.output === 'loading'}
                  data-testid={`${testIdPrefix}-tool-modal-copy-output`}
                  onClick={onCopyOutput}
                >
                  {renderCopyIcon(copyStates.output)}
                  <span>
                    {copyStates.output === 'loading'
                      ? 'Loading…'
                      : copyStates.output === 'copied'
                        ? 'Copied'
                        : 'Copy output'}
                  </span>
                </button>
              )}
            </div>
            {!loadingFull && !needsFetch && resolved.outputStorageTruncated && (
              <div
                className={cx(`${p}__note`, `${p}__note--warning`)}
                data-testid={`${testIdPrefix}-tool-modal-output-truncated`}
              >
                {formatToolSafetyCapNotice(resolved.outputText.length, resolved.outputTotalChars)}
              </div>
            )}
            {resolved.outputText ? (
              <pre className={`${p}__pre selectable`} data-testid={`${testIdPrefix}-tool-modal-output`}>
                {resolved.outputText}
              </pre>
            ) : (
              <div className={`${p}__empty`}>
                {item.status === 'running' ? 'Tool is still running…' : 'No output.'}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  )

  if (typeof document === 'undefined' || !document.body) return dialogNode
  return createPortal(dialogNode, document.body)
}
