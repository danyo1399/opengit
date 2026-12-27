import { useEffect, useId, useLayoutEffect, useRef, useState, type ClipboardEvent } from 'react'
import { FileText, GitFork, Paperclip, X } from 'lucide-react'
import {
  MAX_SESSION_NAME_LENGTH,
  normalizeSessionName,
  sanitizeSessionNameInput,
  sessionNameError,
} from '@shared/agents'
import type { StagedAttachmentInput } from '@shared/api'
import { IconButton } from '@renderer/ui/Button'
import { FilterableSelect, TextField } from '@renderer/ui/Field'
import type { DialogForm } from '@renderer/ui/dialogs'
import { ImagePreviewModal, type ImagePreviewItem } from '@renderer/ui/ImagePreviewModal'
import { toast } from '@renderer/state/uiStore'
import { cx } from '@renderer/util/cx'
import { refNameError, refNameTaken, spacesToDashes } from '@renderer/util/refs'
import { syncDialogTextAreaHeight } from '@renderer/util/textarea'

export interface PendingSessionAttachment {
  key: number
  name: string
  input: StagedAttachmentInput
  preview?: string
}

export interface SessionDialogDraft {
  prompt: string
  sessionName: string
  attachments: PendingSessionAttachment[]
  branch: string
  newWorktree: boolean
  newBranch: string
}

const IMAGE_FILE = /\.(png|jpe?g|gif|webp|bmp|tiff?|heic|heif|avif)$/i
const baseName = (file: string) => file.split(/[\\/]/).pop() || file
let nextKey = 0
let pastedImages = 0

function readBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''))
    reader.onerror = () => reject(reader.error ?? new Error('The file could not be read.'))
    reader.readAsDataURL(file)
  })
}

async function pendingFiles(files: File[]): Promise<PendingSessionAttachment[]> {
  const pending: PendingSessionAttachment[] = []
  for (const file of files) {
    const image = file.type.startsWith('image/') || IMAGE_FILE.test(file.name)
    const preview = image ? URL.createObjectURL(file) : undefined
    const filePath = window.opengit.pathForFile(file)
    if (filePath) {
      pending.push({
        key: nextKey++,
        name: file.name || baseName(filePath),
        input: { path: filePath, image },
        preview,
      })
    } else if (image) {
      const data = await readBase64(file)
      const name = file.name && file.name !== 'image.png' ? file.name : `Pasted image ${++pastedImages}.${file.type.split('/')[1] || 'png'}`
      pending.push({
        key: nextKey++,
        name,
        input: { name, mimeType: file.type || 'image/png', data, image: true },
        preview,
      })
    } else {
      if (preview) URL.revokeObjectURL(preview)
      toast('error', `${file.name || 'The file'} could not be attached`, 'It is not a file on this computer.')
    }
  }
  return pending
}

export interface StartAgentSessionBodyProps {
  form: DialogForm
  draftRef: { current: SessionDialogDraft }
  branches: readonly string[]
  checkedOutBranches: ReadonlySet<string>
  fallbackBranch: string
  issueContext?: { ref: string; title: string; provider: string }
  contextNotice?: string
  promptPlaceholder?: string
}

/**
 * Prompt composer with file/image attachments, branch picker, and "Work in a New Worktree"
 * toggle rendered inside the Start an Agent Session dialog.
 */
export function StartAgentSessionBody({
  form,
  draftRef,
  branches,
  checkedOutBranches,
  fallbackBranch,
  issueContext,
  contextNotice,
  promptPlaceholder,
}: StartAgentSessionBodyProps) {
  const [prompt, setPrompt] = useState(draftRef.current.prompt)
  const [sessionName, setSessionName] = useState(draftRef.current.sessionName)
  const [attachments, setAttachments] = useState<PendingSessionAttachment[]>(draftRef.current.attachments)
  const [branch, setBranch] = useState(draftRef.current.branch)
  const [newWorktree, setNewWorktree] = useState(draftRef.current.newWorktree)
  const [newBranch, setNewBranch] = useState(draftRef.current.newBranch)
  const [dropping, setDropping] = useState(false)
  const [previewKey, setPreviewKey] = useState<number | null>(null)
  const promptId = useId()
  const sessionNameId = useId()
  const sessionNameHintId = useId()
  const worktreeId = useId()
  const pickerRef = useRef<HTMLInputElement>(null)
  const promptRef = useRef<HTMLTextAreaElement>(null)
  const attachmentsRef = useRef(attachments)
  attachmentsRef.current = attachments

  useEffect(() => {
    return () => {
      for (const item of attachmentsRef.current) {
        if (item.preview) URL.revokeObjectURL(item.preview)
      }
    }
  }, [])

  const updatePrompt = (value: string) => {
    setPrompt(value)
    draftRef.current.prompt = value
  }

  const updateSessionName = (value: string) => {
    const next = sanitizeSessionNameInput(value)
    setSessionName(next)
    draftRef.current.sessionName = next
  }

  const updateBranch = (value: string) => {
    setBranch(value)
    draftRef.current.branch = value
  }

  const updateNewWorktree = (value: boolean) => {
    setNewWorktree(value)
    draftRef.current.newWorktree = value
  }

  const updateNewBranch = (value: string) => {
    const next = spacesToDashes(value)
    setNewBranch(next)
    draftRef.current.newBranch = next
  }

  const attachFiles = (files: File[]) => {
    if (files.length === 0) return
    void pendingFiles(files).then((added) => {
      if (added.length === 0) return
      setAttachments((current) => {
        const next = [...current, ...added]
        draftRef.current.attachments = next
        return next
      })
    })
  }

  const detach = (key: number) => {
    const current = attachmentsRef.current
    const removed = current.find((item) => item.key === key)
    const next = current.filter((item) => item.key !== key)
    if (previewKey === key) {
      const currentPreviewable = current.filter((item) => Boolean(item.preview))
      const removedIndex = currentPreviewable.findIndex((item) => item.key === key)
      const nextPreviewable = next.filter((item) => Boolean(item.preview))
      const replacement = nextPreviewable[removedIndex] ?? nextPreviewable[removedIndex - 1] ?? null
      setPreviewKey(replacement ? replacement.key : null)
    }
    if (removed?.preview) URL.revokeObjectURL(removed.preview)
    draftRef.current.attachments = next
    setAttachments(next)
  }

  const previewItems: ImagePreviewItem[] = attachments
    .filter((item): item is PendingSessionAttachment & { preview: string } => Boolean(item.preview))
    .map((item) => ({
      key: item.key,
      name: item.name,
      src: item.preview,
      detail: 'path' in item.input ? item.input.path : 'Pasted image',
    }))
  const activePreviewIndex = previewKey === null ? -1 : previewItems.findIndex((item) => item.key === previewKey)

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = [...(event.clipboardData?.items ?? [])]
    const files = items.filter((item) => item.kind === 'file').map((item) => item.getAsFile()).filter((file): file is File => file !== null)
    if (files.length === 0) return
    event.preventDefault()
    attachFiles(files)
  }

  const hasPromptOrFiles = Boolean(prompt.trim() || attachments.length > 0)
  const normalizedSessionName = normalizeSessionName(sessionName)
  const sessionNameValidationError = sessionNameError(sessionName)
  const hasBranches = branches.length > 0
  const trimmedNewBranch = newBranch.trim()
  const newBranchError = trimmedNewBranch ? (refNameError(trimmedNewBranch) ?? refNameTaken(trimmedNewBranch, branches)) : undefined
  const branchHint = !hasBranches
    ? 'Starts a session in this repository checkout.'
    : newWorktree
      ? trimmedNewBranch
        ? `Creates a new worktree off ${branch} on branch ${trimmedNewBranch}.`
        : hasPromptOrFiles
          ? normalizedSessionName
            ? `Creates a new worktree off ${branch} with an AI-generated branch name.`
            : `Creates a new worktree off ${branch} with an AI-generated branch and session name.`
          : `Creates a new worktree off ${branch} (e.g. ${fallbackBranch}).`
    : checkedOutBranches.has(branch)
      ? `Runs directly in the existing checkout of ${branch}.`
      : `Switches this checkout to ${branch} and runs there.`

  useLayoutEffect(() => {
    if (promptRef.current) syncDialogTextAreaHeight(promptRef.current)
  }, [prompt, sessionName, sessionNameValidationError, attachments, branch, newWorktree, newBranch, newBranchError, hasBranches, issueContext, contextNotice, form.values.agent])

  useEffect(() => {
    const textarea = promptRef.current
    if (!textarea) return
    const sync = () => syncDialogTextAreaHeight(textarea)
    window.addEventListener('resize', sync)

    let observer: ResizeObserver | undefined
    if (typeof ResizeObserver !== 'undefined') {
      let lastWidth = textarea.offsetWidth
      observer = new ResizeObserver((entries) => {
        for (const entry of entries) {
          if (entry.target === textarea) {
            const width = textarea.offsetWidth
            if (width === lastWidth) continue
            lastWidth = width
          }
          sync()
          break
        }
      })
      observer.observe(textarea)
      const dialog = textarea.closest('.og-dialog')
      const header = dialog?.querySelector('.og-dialog__header')
      const footer = dialog?.querySelector('.og-dialog__footer')
      if (header) observer.observe(header)
      if (footer) observer.observe(footer)
    }

    return () => {
      window.removeEventListener('resize', sync)
      observer?.disconnect()
    }
  }, [])

  return (
    <div className="og-session-dialog">
      {issueContext && (
        <div className="og-session-issue" data-testid="session-issue-context">
          <span className="og-badge og-badge--accent">{issueContext.provider}</span>
          <span className="og-session-issue__ref">{issueContext.ref}</span>
          <span className="og-session-issue__title og-truncate" title={issueContext.title}>
            {issueContext.title}
          </span>
        </div>
      )}
      {contextNotice && (
        <div className="og-session-notice" data-testid="session-auth-hint">
          {contextNotice}
        </div>
      )}
      <div className="og-field">
        <label className="og-field__label" htmlFor={promptId}>
          Prompt
        </label>
        <div
          className={cx('og-session-composer', dropping && 'og-session-composer--dropping')}
          onDragOver={(event) => {
            if (!event.dataTransfer.types.includes('Files')) return
            event.preventDefault()
            event.dataTransfer.dropEffect = 'copy'
            setDropping(true)
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false)
          }}
          onDrop={(event) => {
            setDropping(false)
            if (!event.dataTransfer.files.length) return
            event.preventDefault()
            attachFiles([...event.dataTransfer.files])
          }}
        >
          {attachments.length > 0 && (
            <div className="og-chat__attachments og-session-composer__attachments" data-testid="session-attachments">
              {attachments.map((item) =>
                item.preview ? (
                  <span
                    key={item.key}
                    className="og-chat__chip og-chat__chip--image og-session-attachment--previewable"
                    data-testid="session-attachment-chip"
                  >
                    <button
                      type="button"
                      className="og-session-attachment__trigger"
                      aria-label={`Preview ${item.name}`}
                      data-tip={`Preview ${item.name}`}
                      data-testid="session-attachment-preview"
                      onClick={() => setPreviewKey(item.key)}
                    >
                      <img className="og-chat__chip-thumb" src={item.preview} alt="" />
                      <span className="og-chat__chip-name">{item.name}</span>
                    </button>
                    <button
                      type="button"
                      className="og-chat__chip-remove"
                      aria-label={`Remove ${item.name}`}
                      onClick={() => detach(item.key)}
                    >
                      <X aria-hidden />
                    </button>
                  </span>
                ) : (
                  <span
                    key={item.key}
                    className="og-chat__chip"
                    data-testid="session-attachment-chip"
                    title={'path' in item.input ? item.input.path : item.name}
                  >
                    <FileText className="og-btn__icon" aria-hidden />
                    <span className="og-chat__chip-name">{item.name}</span>
                    <button
                      type="button"
                      className="og-chat__chip-remove"
                      aria-label={`Remove ${item.name}`}
                      onClick={() => detach(item.key)}
                    >
                      <X aria-hidden />
                    </button>
                  </span>
                ),
              )}
            </div>
          )}
          <textarea
            ref={promptRef}
            id={promptId}
            className="og-session-composer__input"
            aria-label="Prompt"
            data-testid="session-prompt"
            autoFocus
            rows={4}
            placeholder={promptPlaceholder ?? 'Describe what the agent should do (optional — paste or drop files/images)'}
            value={prompt}
            onChange={(event) => updatePrompt(event.target.value)}
            onPaste={handlePaste}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
                event.preventDefault()
                form.submit()
              }
            }}
          />
          <div className="og-session-composer__bar">
            <input
              ref={pickerRef}
              type="file"
              multiple
              hidden
              data-testid="session-file-input"
              onChange={(event) => {
                attachFiles([...(event.target.files ?? [])])
                event.target.value = ''
              }}
            />
            <IconButton
              icon={Paperclip}
              label="Attach files"
              tip="Attach files or images"
              size="sm"
              onClick={() => pickerRef.current?.click()}
              data-testid="session-attach"
            />
            <span className="og-session-composer__hint">Drop or paste images &amp; files · ⌘/Ctrl+Enter to start</span>
          </div>
        </div>
      </div>

      <div className={cx(hasBranches && 'og-session-row')}>
        <div className="og-field">
          <div className="og-session-name__label-row">
            <label className="og-field__label" htmlFor={sessionNameId}>
              Session name
            </label>
            <span id={sessionNameHintId} className="og-session-name__hint" data-testid="session-name-hint">
              {normalizedSessionName
                ? `${normalizedSessionName.length}/${MAX_SESSION_NAME_LENGTH}`
                : `Optional · max ${MAX_SESSION_NAME_LENGTH}`}
            </span>
          </div>
          <div className="og-input-wrap">
            <input
              id={sessionNameId}
              className={cx('og-input', sessionNameValidationError && 'og-input--invalid')}
              aria-label="Session name"
              aria-describedby={sessionNameHintId}
              aria-invalid={sessionNameValidationError ? true : undefined}
              data-testid="session-name"
              placeholder="Leave blank to auto-name"
              value={sessionName}
              onChange={(event) => updateSessionName(event.target.value)}
            />
          </div>
          {sessionNameValidationError && <div className="og-error-text">{sessionNameValidationError}</div>}
        </div>

        {hasBranches && (
          <FilterableSelect
            label="Branch"
            aria-label="Branch"
            filterPlaceholder="Filter branches…"
            value={branch}
            options={branches.map((name) => ({ value: name, label: name }))}
            onChange={updateBranch}
          />
        )}
      </div>

      <div className="og-field">
        <label className={cx('og-session-worktree', newWorktree && 'og-session-worktree--checked', !hasBranches && 'og-session-worktree--disabled')} htmlFor={worktreeId}>
          <GitFork className="og-session-worktree__icon" aria-hidden />
          <span className="og-session-worktree__text">
            <span className="og-session-worktree__title">Work in a New Worktree</span>
            <span className="og-session-worktree__subtitle">Keeps your checkout untouched</span>
          </span>
          <input
            id={worktreeId}
            type="checkbox"
            className="og-check__input og-session-worktree__check"
            aria-label="Work in a New Worktree"
            data-testid="session-new-worktree"
            checked={newWorktree}
            disabled={!hasBranches}
            onChange={(event) => updateNewWorktree(event.target.checked)}
          />
        </label>
        {(!hasBranches || !newWorktree) && (
          <div className="og-hint" data-testid="session-branch-hint">
            {branchHint}
          </div>
        )}
      </div>

      {hasBranches && newWorktree && (
        <TextField
          label="New branch name"
          aria-label="New branch name"
          data-testid="session-new-branch"
          placeholder={hasPromptOrFiles ? 'Optional — leave empty to auto-generate from prompt' : `Optional (e.g. ${fallbackBranch})`}
          value={newBranch}
          error={newBranchError}
          hint={<span data-testid="session-branch-hint">{branchHint}</span>}
          onChange={(event) => updateNewBranch(event.target.value)}
        />
      )}

      {activePreviewIndex >= 0 && (
        <ImagePreviewModal
          items={previewItems}
          activeIndex={activePreviewIndex}
          onSelect={(index) => {
            const next = previewItems[index]
            if (next) setPreviewKey(Number(next.key))
          }}
          onClose={() => setPreviewKey(null)}
          onRemove={(item) => detach(Number(item.key))}
        />
      )}
    </div>
  )
}
