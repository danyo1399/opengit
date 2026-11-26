/**
 * The built-in agent's chat, for the checkout of this tab. The session lives in
 * the main process, so closing the view leaves the agent working and opening it
 * again finds the transcript as it was.
 */
import { useEffect, useRef, useState } from 'react'
import { Bot, Check, ChevronRight, CircleAlert, CircleHelp, LoaderCircle, Send, Square, SquarePen, Wrench, X } from 'lucide-react'
import { api, errorMessage, useAppEvent } from '@renderer/api/client'
import { useRepo, useRepoStore } from '@renderer/state/repoStore'
import { toast } from '@renderer/state/uiStore'
import { Button } from '@renderer/ui/Button'
import { EmptyState, Spinner } from '@renderer/ui/Misc'
import { MarkdownView } from '@renderer/components/code/MarkdownView'
import { cx } from '@renderer/util/cx'
import { applyPiEvent, type PiApproval, type PiApprovalState, type PiModelInfo, type PiSessionInfo, type PiTranscript, type PiTranscriptItem } from '@shared/piAgent'
import { ViewFrame } from './RepoView'
import '../styles/piAgent.css'

const modelKey = (model: PiModelInfo) => `${model.provider}/${model.id}`

/** The buttons that answer a tool call waiting for the user. */
function ApprovalActions({ requestId, tool }: { requestId: string; tool: string }) {
  const answer = (choice: PiApproval) => void api.pi.answer(requestId, choice).catch((error) => toast('error', 'The answer did not reach the agent', errorMessage(error)))
  return (
    <div className="og-pi__approval-actions" data-testid="pi-approval">
      <span className="og-pi__approval-ask">Run this?</span>
      <Button size="sm" variant="primary" icon={Check} onClick={() => answer('once')} data-testid="pi-allow">
        Allow
      </Button>
      <Button size="sm" onClick={() => answer('always')} data-testid="pi-allow-always">
        Always allow {tool}
      </Button>
      <Button size="sm" variant="ghost" icon={X} onClick={() => answer('deny')} data-testid="pi-deny">
        Deny
      </Button>
    </div>
  )
}

const ANSWERED: Record<PiApprovalState, string> = { pending: '', allowed: 'allowed', denied: 'denied' }

function ToolItem({ item }: { item: Extract<PiTranscriptItem, { kind: 'tool' }> }) {
  const [open, setOpen] = useState(false)
  const waiting = item.approval?.answer === 'pending'
  const Icon = waiting ? CircleHelp : item.status === 'running' ? LoaderCircle : item.status === 'error' ? CircleAlert : Wrench
  return (
    <div className={cx('og-pi__tool', `og-pi__tool--${item.status}`, waiting && 'og-pi__tool--waiting')} data-testid="pi-tool">
      <button type="button" className="og-pi__tool-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <ChevronRight className={cx('og-pi__chevron', open && 'og-pi__chevron--open')} aria-hidden />
        <Icon className={cx('og-btn__icon', item.status === 'running' && !waiting && 'og-pi__spin')} aria-hidden />
        <span className="og-pi__tool-name">{item.name}</span>
        <span className="og-pi__tool-summary">{item.summary}</span>
        {item.approval && !waiting && <span className={cx('og-pi__tool-answer', `og-pi__tool-answer--${item.approval.answer}`)}>{ANSWERED[item.approval.answer]}</span>}
      </button>
      {/* What is to run is shown in full while it waits: the line above may be cut short. */}
      {waiting && item.summary.length > 60 && <pre className="og-pi__tool-output selectable">{item.summary}</pre>}
      {waiting && item.approval && <ApprovalActions requestId={item.approval.requestId} tool={item.name} />}
      {open && item.output && <pre className="og-pi__tool-output selectable">{item.output}</pre>}
    </div>
  )
}

/** A call pi asks about before it has reported it as started. */
function ApprovalItem({ item }: { item: Extract<PiTranscriptItem, { kind: 'approval' }> }) {
  return (
    <div className={cx('og-pi__tool', item.answer === 'pending' && 'og-pi__tool--waiting')} data-testid="pi-tool">
      <div className="og-pi__tool-head">
        <CircleHelp className="og-btn__icon" aria-hidden />
        <span className="og-pi__tool-name">{item.tool}</span>
        <span className="og-pi__tool-summary">{item.summary}</span>
        {item.answer !== 'pending' && <span className={cx('og-pi__tool-answer', `og-pi__tool-answer--${item.answer}`)}>{ANSWERED[item.answer]}</span>}
      </div>
      {item.answer === 'pending' && <ApprovalActions requestId={item.requestId} tool={item.tool} />}
    </div>
  )
}

function Item({ item, repoPath, openFile }: { item: PiTranscriptItem; repoPath: string; openFile: (path: string) => void }) {
  switch (item.kind) {
    case 'user':
      return <div className="og-pi__user selectable">{item.text}</div>
    case 'assistant':
      return (
        <div className="og-pi__assistant" data-testid="pi-assistant">
          {item.thinking && (
            <details className="og-pi__thinking">
              <summary>Thinking</summary>
              <div className="selectable">{item.thinking}</div>
            </details>
          )}
          {item.text && <MarkdownView source={item.text} path="" repoPath={repoPath} onOpenFile={openFile} />}
          {item.streaming && !item.text && !item.thinking && <Spinner />}
          {item.error && <div className="og-pi__error selectable">{item.error}</div>}
        </div>
      )
    case 'tool':
      return <ToolItem item={item} />
    case 'approval':
      return <ApprovalItem item={item} />
    case 'notice':
      return <div className={cx('og-pi__notice', item.tone === 'error' && 'og-pi__notice--error')}>{item.text}</div>
  }
}

export function PiAgentView() {
  const store = useRepoStore()
  const repoPath = useRepo((state) => state.path)
  const [session, setSession] = useState<PiSessionInfo | null>(null)
  const [transcript, setTranscript] = useState<PiTranscript | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const end = useRef<HTMLDivElement>(null)

  const adopt = (info: PiSessionInfo) => {
    setSession(info)
    setTranscript(info.transcript)
  }

  useEffect(() => {
    let current = true
    setSession(null)
    setError(null)
    api.pi.open(repoPath).then(
      (info) => current && adopt(info),
      (cause) => current && setError(errorMessage(cause)),
    )
    return () => {
      current = false
    }
  }, [repoPath])

  useAppEvent('pi:event', ({ cwd, event }) => {
    if (cwd === repoPath) setTranscript((before) => (before ? applyPiEvent(before, event) : before))
  })

  // Keep the newest part in view as it is written.
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' })
  }, [transcript])

  const busy = transcript?.busy ?? false
  const send = async () => {
    const text = draft.trim()
    if (!text) return
    setDraft('')
    try {
      await api.pi.prompt(repoPath, text)
    } catch (cause) {
      setDraft(text)
      toast('error', 'The agent could not start', errorMessage(cause))
    }
  }
  const run = (action: () => Promise<PiSessionInfo | void>, failure: string) => async () => {
    try {
      const info = await action()
      if (info) adopt(info)
    } catch (cause) {
      toast('error', failure, errorMessage(cause))
    }
  }
  const openFile = (path: string) => store.getState().openView({ kind: 'file', path })

  const providers = new Map<string, PiModelInfo[]>()
  for (const model of session?.models ?? []) providers.set(model.provider, [...(providers.get(model.provider) ?? []), model])

  return (
    <ViewFrame
      className="og-pi"
      title={
        <span className="og-pi__title">
          <Bot className="og-btn__icon" aria-hidden />
          Agent (pi)
        </span>
      }
      onBack={() => store.getState().closeView()}
      actions={
        session && (
          <>
            <select
              className="og-pi__model"
              aria-label="Model"
              data-testid="pi-model"
              value={session.model ? modelKey(session.model) : ''}
              disabled={busy}
              onChange={(event) => {
                const [provider, ...rest] = event.target.value.split('/')
                void run(() => api.pi.setModel(repoPath, provider, rest.join('/')), 'The model could not be changed')()
              }}
            >
              {!session.model && <option value="">No model</option>}
              {[...providers].map(([provider, models]) => (
                <optgroup key={provider} label={provider}>
                  {models.map((model) => (
                    <option key={modelKey(model)} value={modelKey(model)}>
                      {model.name}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
            <Button size="sm" icon={SquarePen} disabled={busy} onClick={run(() => api.pi.reset(repoPath), 'A new chat could not be started')} data-testid="pi-new-chat">
              New chat
            </Button>
          </>
        )
      }
    >
      <div className="og-pi__body">
        <div className="og-pi__transcript" data-testid="pi-transcript">
          {error && <EmptyState title="The agent could not start">{error}</EmptyState>}
          {!error && !transcript && <EmptyState title="Starting the agent…" />}
          {transcript?.items.length === 0 && (
            <EmptyState title="Ask the agent about this checkout">
              It works in {repoPath} with pi's tools. Reading runs at once; commands and edits wait for you to allow them.
            </EmptyState>
          )}
          {transcript?.items.map((item, index) => <Item key={index} item={item} repoPath={repoPath} openFile={openFile} />)}
          <div ref={end} />
        </div>
        <form
          className="og-pi__composer"
          onSubmit={(event) => {
            event.preventDefault()
            void send()
          }}
        >
          <textarea
            className="og-pi__input"
            value={draft}
            rows={3}
            placeholder={busy ? 'Steer the agent while it works…' : 'Ask the agent to do something (Enter sends, Shift+Enter for a new line)'}
            aria-label="Message to the agent"
            data-testid="pi-input"
            disabled={!session}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault()
                void send()
              }
            }}
          />
          <div className="og-pi__composer-actions">
            {busy && (
              <Button type="button" size="sm" variant="danger" icon={Square} onClick={run(() => api.pi.abort(repoPath), 'The agent could not be stopped')} data-testid="pi-stop">
                Stop
              </Button>
            )}
            <Button type="submit" size="sm" variant="primary" icon={Send} disabled={!session || !draft.trim()} data-testid="pi-send">
              Send
            </Button>
          </div>
        </form>
      </div>
    </ViewFrame>
  )
}
