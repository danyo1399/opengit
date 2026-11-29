/**
 * The built-in agent's chat, for the checkout of this tab. The session lives in
 * the main process, so closing the view leaves the agent working and opening it
 * again finds the transcript as it was.
 */
import { useEffect, useRef, useState, type ClipboardEvent } from 'react'
import { Bot, Check, ChevronRight, CircleAlert, CircleHelp, FileText, LoaderCircle, Paperclip, Send, Square, SquarePen, Wrench, X } from 'lucide-react'
import { api, errorMessage, useAppEvent } from '@renderer/api/client'
import { useRepo, useRepoStore } from '@renderer/state/repoStore'
import { toast } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { EmptyState, Spinner } from '@renderer/ui/Misc'
import { MarkdownView } from '@renderer/components/code/MarkdownView'
import { cx } from '@renderer/util/cx'
import {
  applyPiEvent,
  type PiApproval,
  type PiApprovalState,
  type PiAttachment,
  type PiAttachmentInfo,
  type PiModelInfo,
  type PiSessionInfo,
  type PiTranscript,
  type PiTranscriptItem,
} from '@shared/piAgent'
import { ViewFrame } from './RepoView'
import '../styles/piAgent.css'

const modelKey = (model: PiModelInfo) => `${model.provider}/${model.id}`

/** A file or image waiting in the composer to go with the next message. */
interface Pending {
  key: number
  name: string
  attachment: PiAttachment
  /** It is an image. */
  image: boolean
  /** An object URL to show the image by, where there is one. */
  preview?: string
}

const IMAGE_FILE = /\.(png|jpe?g|gif|webp|bmp|tiff?|heic|heif|avif)$/i
const baseName = (file: string) => file.split(/[\\/]/).pop() || file
let nextKey = 0
let pastedImages = 0

/** Files given to the page, by drop, paste or the file picker, as attachments. Files with no path that are not images cannot be sent. */
async function pendingFiles(files: File[]): Promise<Pending[]> {
  const pending: Pending[] = []
  for (const file of files) {
    const image = file.type.startsWith('image/') || IMAGE_FILE.test(file.name)
    const preview = image ? URL.createObjectURL(file) : undefined
    const path = window.opengit.pathForFile(file)
    if (path) {
      pending.push({ key: nextKey++, name: file.name || baseName(path), attachment: { path }, image, preview })
    } else if (image) {
      const data = await base64(file)
      // A pasted image comes as `image.png` whatever it is.
      const name = file.name && file.name !== 'image.png' ? file.name : `Pasted image ${++pastedImages}.${file.type.split('/')[1] || 'png'}`
      pending.push({ key: nextKey++, name, attachment: { name, mimeType: file.type || 'image/png', data }, image, preview })
    } else {
      toast('error', `${file.name || 'The file'} could not be attached`, 'It is not a file on this computer.')
    }
  }
  return pending
}

function base64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''))
    reader.onerror = () => reject(reader.error ?? new Error('The file could not be read.'))
    reader.readAsDataURL(file)
  })
}

const release = (items: Pending[]) => items.forEach((item) => item.preview && URL.revokeObjectURL(item.preview))

/** The files and images a message was sent with. */
function Attachments({ items }: { items: PiAttachmentInfo[] }) {
  return (
    <div className="og-pi__attachments">
      {items.map((item, index) =>
        item.image ? (
          <img key={index} className="og-pi__attachment-image" src={item.image} alt={item.name} title={item.path ?? item.name} />
        ) : (
          <span key={index} className="og-pi__chip" title={item.path ?? item.name}>
            <FileText className="og-btn__icon" aria-hidden />
            <span className="og-pi__chip-name">{item.name}</span>
          </span>
        ),
      )}
    </div>
  )
}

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
      return (
        <div className="og-pi__user selectable" data-testid="pi-user">
          {item.attachments?.length ? <Attachments items={item.attachments} /> : null}
          {item.text}
        </div>
      )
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
  const [attached, setAttached] = useState<Pending[]>([])
  const [dropping, setDropping] = useState(false)
  const end = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  // What is still attached when the view goes is let go of with it.
  const attachedNow = useRef(attached)
  attachedNow.current = attached
  useEffect(() => () => release(attachedNow.current), [])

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
  const attach = (items: Pending[]) => items.length && setAttached((before) => [...before, ...items])
  const detach = (key: number) =>
    setAttached((before) => {
      release(before.filter((item) => item.key === key))
      return before.filter((item) => item.key !== key)
    })
  const attachFiles = (files: File[]) => void pendingFiles(files).then(attach, (cause) => toast('error', 'The files could not be attached', errorMessage(cause)))
  /** A paste of files attaches them; a paste of text is left to the box. */
  const paste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...event.clipboardData.files]
    if (!files.length) return
    event.preventDefault()
    const text = event.clipboardData.getData('text/plain')
    void (async () => {
      // Files copied in the Finder or Explorer come as their icons: the files themselves are what was meant.
      const copied = await api.terminal.clipboardFiles(false).catch(() => [])
      if (copied.length) return attach(copied.map((path) => ({ key: nextKey++, name: baseName(path), attachment: { path }, image: IMAGE_FILE.test(path) })))
      // An image that comes with text, as a cell copied from a spreadsheet does, is only another form of the text.
      if (text) {
        input.current?.focus()
        document.execCommand('insertText', false, text)
        return
      }
      attachFiles(files)
    })()
  }
  const imagesUnsupported = !!session?.model && !session.model.images && attached.some((item) => item.image)
  const canSend = !!session && (!!draft.trim() || attached.length > 0) && !imagesUnsupported
  const send = async () => {
    const text = draft.trim()
    const sending = attached
    if (!canSend) return
    setDraft('')
    setAttached([])
    try {
      await api.pi.prompt(repoPath, text, sending.map((item) => item.attachment))
      release(sending)
    } catch (cause) {
      setDraft(text)
      setAttached(sending)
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
          className={cx('og-pi__composer', dropping && 'og-pi__composer--dropping')}
          data-testid="pi-composer"
          onSubmit={(event) => {
            event.preventDefault()
            void send()
          }}
          onDragOver={(event) => {
            if (!session || !event.dataTransfer.types.includes('Files')) return
            event.preventDefault()
            event.dataTransfer.dropEffect = 'copy'
            setDropping(true)
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false)
          }}
          onDrop={(event) => {
            setDropping(false)
            if (!session || !event.dataTransfer.files.length) return
            event.preventDefault()
            attachFiles([...event.dataTransfer.files])
          }}
        >
          {attached.length > 0 && (
            <div className="og-pi__attachments og-pi__attachments--pending" data-testid="pi-attachments">
              {attached.map((item) => (
                <span key={item.key} className={cx('og-pi__chip', item.preview && 'og-pi__chip--image')} title={'path' in item.attachment ? item.attachment.path : item.name}>
                  {item.preview ? <img className="og-pi__chip-thumb" src={item.preview} alt="" /> : <FileText className="og-btn__icon" aria-hidden />}
                  <span className="og-pi__chip-name">{item.name}</span>
                  <button type="button" className="og-pi__chip-remove" aria-label={`Take off ${item.name}`} onClick={() => detach(item.key)}>
                    <X aria-hidden />
                  </button>
                </span>
              ))}
            </div>
          )}
          {imagesUnsupported && session?.model && (
            <div className="og-pi__composer-note" data-testid="pi-no-images">
              {session.model.name} cannot be given images. Pick a model that can, or take the images off.
            </div>
          )}
          <textarea
            ref={input}
            className="og-pi__input"
            value={draft}
            rows={3}
            placeholder={busy ? 'Steer the agent while it works…' : 'Ask the agent to do something (Enter sends, Shift+Enter for a new line; paste or drop files to attach them)'}
            aria-label="Message to the agent"
            data-testid="pi-input"
            disabled={!session}
            onChange={(event) => setDraft(event.target.value)}
            onPaste={paste}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault()
                void send()
              }
            }}
          />
          <div className="og-pi__composer-actions">
            <input
              ref={picker}
              type="file"
              multiple
              hidden
              data-testid="pi-file-input"
              onChange={(event) => {
                attachFiles([...(event.target.files ?? [])])
                event.target.value = ''
              }}
            />
            <IconButton icon={Paperclip} label="Attach files" size="sm" className="og-pi__attach" disabled={!session} onClick={() => picker.current?.click()} data-testid="pi-attach" />
            {busy && (
              <Button type="button" size="sm" variant="danger" icon={Square} onClick={run(() => api.pi.abort(repoPath), 'The agent could not be stopped')} data-testid="pi-stop">
                Stop
              </Button>
            )}
            <Button type="submit" size="sm" variant="primary" icon={Send} disabled={!canSend} data-testid="pi-send">
              Send
            </Button>
          </div>
        </form>
      </div>
    </ViewFrame>
  )
}
