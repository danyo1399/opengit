/**
 * Center view for creating a new issue on the repository's hosting service
 * (GitHub, GitLab, or Azure DevOps), with searchable label and assignee
 * selectors and an option to immediately create and check out a branch for it.
 */
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
} from 'react'
import { Check, ChevronDown, CircleDot, ImagePlus, X } from 'lucide-react'
import type {
  IssueAssigneeOption,
  IssueCreateProgress,
  IssueImageAttachment,
  IssueLabelOption,
} from '@shared/types'
import {
  ISSUE_IMAGE_ACCEPT,
  MAX_ISSUE_IMAGES,
  defaultIssueImageAlt,
  detectIssueImageMimeType,
  formatImageSize,
  insertImagePlaceholders,
  issueImagePlaceholder,
  removeImagePlaceholder,
  validateIssueImage,
} from '@shared/issueImages'
import { errorMessage, useAppEvent } from '@renderer/api/client'
import { createBranchForIssueDirect } from '@renderer/state/actions/github'
import { forgeKind, hasIssues, useForge, type ForgeKind } from '@renderer/state/forge'
import { issueScopeKey, issuesChanged } from '@renderer/state/issueSync'
import { useRepo, useRepoStore } from '@renderer/state/repoStore'
import { toast } from '@renderer/state/uiStore'
import { Button } from '@renderer/ui/Button'
import { ImagePreviewModal, type ImagePreviewItem } from '@renderer/ui/ImagePreviewModal'
import { EmptyState, Spinner } from '@renderer/ui/Misc'
import { cx } from '@renderer/util/cx'
import { ViewFrame } from './RepoView'
import '../styles/issues.css'

interface MultiSelectOption {
  value: string
  label: string
  color?: string
  description?: string
  avatarUrl?: string
}

function ForgeMark({ kind }: { kind: ForgeKind | null }) {
  if (kind === 'github') {
    return (
      <svg className="og-create-issue__provider-icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
        <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
      </svg>
    )
  }
  if (kind === 'gitlab') {
    return (
      <svg className="og-create-issue__provider-icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
        <path d="m15.7 9.3-.9-2.8L13 1.1a.4.4 0 0 0-.8 0l-1.8 5.4H5.6L3.8 1.1a.4.4 0 0 0-.8 0L1.2 6.5.3 9.3a.8.8 0 0 0 .3.9L8 15.5l7.4-5.3a.8.8 0 0 0 .3-.9Z" />
      </svg>
    )
  }
  return <CircleDot className="og-create-issue__provider-icon" aria-hidden />
}

interface IssueMultiSelectProps {
  label: string
  placeholder: string
  options: MultiSelectOption[]
  selected: string[]
  onChange: (next: string[]) => void
  loading?: boolean
  disabled?: boolean
  testId: string
  emptyText: string
}

function IssueMultiSelect({
  label,
  placeholder,
  options,
  selected,
  onChange,
  loading = false,
  disabled = false,
  testId,
  emptyText,
}: IssueMultiSelectProps) {
  const inputId = useId()
  const rootRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)

  const optionByLower = useMemo(() => {
    const map = new Map<string, MultiSelectOption>()
    for (const option of options) map.set(option.value.toLowerCase(), option)
    return map
  }, [options])

  const selectedSet = useMemo(() => new Set(selected.map((item) => item.toLowerCase())), [selected])

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (!needle) return options
    return options.filter(
      (option) =>
        option.label.toLowerCase().includes(needle) ||
        (option.description && option.description.toLowerCase().includes(needle)),
    )
  }, [options, query])

  const customValue = query.trim()
  const showCustomAdd =
    customValue.length > 0 &&
    !optionByLower.has(customValue.toLowerCase()) &&
    !selectedSet.has(customValue.toLowerCase())

  const totalItems = filtered.length + (showCustomAdd ? 1 : 0)

  useEffect(() => {
    setActiveIndex(0)
  }, [query, open])

  useEffect(() => {
    if (!open) return
    const onMouseDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    window.addEventListener('mousedown', onMouseDown)
    return () => window.removeEventListener('mousedown', onMouseDown)
  }, [open])

  const toggleValue = (value: string) => {
    const lower = value.toLowerCase()
    if (selectedSet.has(lower)) {
      onChange(selected.filter((item) => item.toLowerCase() !== lower))
    } else {
      onChange([...selected, value])
    }
    setQuery('')
    inputRef.current?.focus()
  }

  const removeValue = (value: string) => {
    const lower = value.toLowerCase()
    onChange(selected.filter((item) => item.toLowerCase() !== lower))
    inputRef.current?.focus()
  }

  const onInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      if (open) {
        event.preventDefault()
        event.stopPropagation()
        setOpen(false)
      }
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (!open) {
        setOpen(true)
        setActiveIndex(0)
      } else if (totalItems > 0) {
        setActiveIndex((current) => (current + 1) % totalItems)
      }
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (!open) {
        setOpen(true)
        setActiveIndex(Math.max(0, totalItems - 1))
      } else if (totalItems > 0) {
        setActiveIndex((current) => (current - 1 + totalItems) % totalItems)
      }
      return
    }
    if (event.key === 'Enter') {
      if (open && totalItems > 0) {
        event.preventDefault()
        if (activeIndex < filtered.length) {
          toggleValue(filtered[activeIndex].value)
        } else if (showCustomAdd) {
          toggleValue(customValue)
        }
      } else if (query.trim()) {
        event.preventDefault()
        setOpen(true)
      }
      return
    }
    if (event.key === 'Backspace' && query === '' && selected.length > 0) {
      event.preventDefault()
      onChange(selected.slice(0, -1))
    }
  }

  return (
    <div
      className="og-field og-combobox"
      ref={rootRef}
      data-testid={testId}
      onBlur={(event) => {
        if (!rootRef.current?.contains(event.relatedTarget as Node | null)) setOpen(false)
      }}
    >
      <label className="og-create-issue__label" htmlFor={inputId}>
        {label}
      </label>
      <div
        className={cx('og-combobox__control', open && 'og-combobox__control--open', disabled && 'og-combobox__control--disabled')}
        onClick={() => {
          if (disabled) return
          inputRef.current?.focus()
          setOpen(true)
        }}
      >
        <div className="og-combobox__pills">
          {selected.map((value) => {
            const meta = optionByLower.get(value.toLowerCase())
            return (
              <span key={value} className="og-combobox__pill" data-testid={`${testId}-pill-${value}`}>
                {meta?.color && <span className="og-combobox__dot" style={{ backgroundColor: `#${meta.color}` }} aria-hidden />}
                {meta?.avatarUrl && <img className="og-combobox__avatar" src={meta.avatarUrl} alt="" aria-hidden />}
                <span className="og-truncate">{meta?.label ?? value}</span>
                <button
                  type="button"
                  className="og-combobox__pill-remove"
                  aria-label={`Remove ${meta?.label ?? value}`}
                  disabled={disabled}
                  onClick={(event) => {
                    event.stopPropagation()
                    removeValue(value)
                  }}
                >
                  <X aria-hidden />
                </button>
              </span>
            )
          })}
          <input
            ref={inputRef}
            id={inputId}
            type="text"
            className="og-combobox__input"
            role="combobox"
            aria-expanded={open}
            aria-autocomplete="list"
            placeholder={selected.length === 0 ? placeholder : ''}
            value={query}
            disabled={disabled}
            data-testid={`${testId}-input`}
            onFocus={() => setOpen(true)}
            onChange={(event) => {
              setQuery(event.target.value)
              if (!open) setOpen(true)
            }}
            onKeyDown={onInputKeyDown}
          />
        </div>
        <span className="og-combobox__divider" aria-hidden />
        <button
          type="button"
          className="og-combobox__toggle"
          aria-label={`Toggle ${label.toLowerCase()}`}
          aria-expanded={open}
          disabled={disabled}
          onClick={(event) => {
            event.stopPropagation()
            if (disabled) return
            const next = !open
            setOpen(next)
            if (next) inputRef.current?.focus()
          }}
        >
          <ChevronDown className={cx('og-combobox__chevron', open && 'og-combobox__chevron--open')} aria-hidden />
        </button>
      </div>
      {open && !disabled && (
        <div className="og-combobox__menu" role="listbox" aria-label={label} data-testid={`${testId}-menu`}>
          {loading && options.length === 0 && (
            <div className="og-combobox__status">
              <Spinner />
              <span>Loading…</span>
            </div>
          )}
          {filtered.map((option, index) => {
            const isSelected = selectedSet.has(option.value.toLowerCase())
            return (
              <button
                key={option.value}
                type="button"
                role="option"
                aria-selected={isSelected}
                className={cx(
                  'og-combobox__option',
                  index === activeIndex && 'og-combobox__option--active',
                  isSelected && 'og-combobox__option--selected',
                )}
                data-testid={`${testId}-option-${option.value}`}
                onMouseEnter={() => setActiveIndex(index)}
                onMouseDown={(event) => {
                  event.preventDefault()
                  toggleValue(option.value)
                  setOpen(false)
                }}
              >
                <span className="og-combobox__check" aria-hidden>
                  {isSelected && <Check />}
                </span>
                {option.color && <span className="og-combobox__dot" style={{ backgroundColor: `#${option.color}` }} aria-hidden />}
                {option.avatarUrl && <img className="og-combobox__avatar" src={option.avatarUrl} alt="" aria-hidden />}
                <span className="og-combobox__option-text">
                  <span className="og-combobox__option-label">{option.label}</span>
                  {option.description && <span className="og-combobox__option-desc og-truncate">{option.description}</span>}
                </span>
              </button>
            )
          })}
          {showCustomAdd && (
            <button
              type="button"
              role="option"
              aria-selected={false}
              className={cx('og-combobox__option', activeIndex === filtered.length && 'og-combobox__option--active')}
              data-testid={`${testId}-add-custom`}
              onMouseEnter={() => setActiveIndex(filtered.length)}
              onMouseDown={(event) => {
                event.preventDefault()
                toggleValue(customValue)
                setOpen(false)
              }}
            >
              <span className="og-combobox__check" aria-hidden />
              <span className="og-combobox__option-label">Add &ldquo;{customValue}&rdquo;</span>
            </button>
          )}
          {!loading && totalItems === 0 && <div className="og-combobox__empty">{emptyText}</div>}
        </div>
      )}
    </div>
  )
}

type ConnectionState =
  | { status: 'checking' }
  | { status: 'ready'; slug: string; login: string }
  | { status: 'unavailable'; reason: string }

interface StagedIssueImage extends IssueImageAttachment {
  size: number
  previewUrl: string
}

const MIME_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
}

function readFileBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''))
    reader.onerror = () => reject(reader.error ?? new Error('The image could not be read.'))
    reader.readAsDataURL(file)
  })
}

export function CreateIssueView() {
  const store = useRepoStore()
  const repoPath = useRepo((state) => state.path)
  const found = useForge(repoPath)
  const forge = hasIssues(found) ? found : null
  const kind = forgeKind(forge)
  const supportsImages = Boolean(forge?.supportsIssueImages)

  const titleId = useId()
  const descId = useId()

  const [connection, setConnection] = useState<ConnectionState>({ status: 'checking' })
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [selectedLabels, setSelectedLabels] = useState<string[]>([])
  const [selectedAssignees, setSelectedAssignees] = useState<string[]>([])
  const [createBranch, setCreateBranch] = useState(false)
  const [labels, setLabels] = useState<IssueLabelOption[]>([])
  const [assignees, setAssignees] = useState<IssueAssigneeOption[]>([])
  const [loadingMeta, setLoadingMeta] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState('')
  const [stagedImages, setStagedImages] = useState<StagedIssueImage[]>([])
  const [imageError, setImageError] = useState('')
  const [dropping, setDropping] = useState(false)
  const [previewId, setPreviewId] = useState<string | null>(null)
  const [uploadProgress, setUploadProgress] = useState<IssueCreateProgress | null>(null)

  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const stagedImagesRef = useRef<StagedIssueImage[]>([])
  stagedImagesRef.current = stagedImages
  const nextImageSeqRef = useRef(0)
  const pastedImageSeqRef = useRef(0)

  useEffect(() => {
    return () => {
      for (const item of stagedImagesRef.current) {
        URL.revokeObjectURL(item.previewUrl)
      }
    }
  }, [])

  useEffect(() => {
    for (const item of stagedImagesRef.current) {
      URL.revokeObjectURL(item.previewUrl)
    }
    setStagedImages([])
    setImageError('')
    setPreviewId(null)
    setUploadProgress(null)
  }, [repoPath])

  useAppEvent('issue:createProgress', (progress) => {
    if (progress.repoPath === repoPath) {
      setUploadProgress(progress)
    }
  })

  useEffect(() => {
    if (found === undefined) {
      setConnection({ status: 'checking' })
      return
    }
    if (!forge) {
      setConnection({ status: 'unavailable', reason: 'Issues are available for repositories hosted on GitHub, GitLab, or Azure DevOps.' })
      return
    }
    let cancelled = false
    setConnection({ status: 'checking' })
    setLabels([])
    setAssignees([])
    void (async () => {
      try {
        const result = await forge.connection(repoPath)
        if (cancelled) return
        if (!result.ready || !result.slug) {
          setConnection({ status: 'unavailable', reason: result.reason || `${forge.words.on} is not connected for this repository.` })
          return
        }
        setConnection({ status: 'ready', slug: result.slug, login: result.login })
        if (forge.issueMetadata) {
          setLoadingMeta(true)
          try {
            const meta = await forge.issueMetadata(repoPath)
            if (cancelled) return
            setLabels(meta.labels)
            if (meta.assignees.length > 0) {
              setAssignees(meta.assignees)
            } else if (result.login) {
              setAssignees([{ id: result.login, label: result.login }])
            }
          } catch {
            if (!cancelled && result.login) {
              setAssignees([{ id: result.login, label: result.login }])
            }
          } finally {
            if (!cancelled) setLoadingMeta(false)
          }
        } else if (result.login) {
          setAssignees([{ id: result.login, label: result.login }])
        }
      } catch (cause) {
        if (!cancelled) {
          setConnection({ status: 'unavailable', reason: errorMessage(cause) })
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [found, forge, repoPath])

  const labelOptions = useMemo<MultiSelectOption[]>(
    () => labels.map((item) => ({ value: item.name, label: item.name, color: item.color, description: item.description })),
    [labels],
  )
  const assigneeOptions = useMemo<MultiSelectOption[]>(
    () => assignees.map((item) => ({ value: item.id, label: item.label, description: item.secondary, avatarUrl: item.avatarUrl })),
    [assignees],
  )

  const stageFiles = async (files: File[]) => {
    if (!supportsImages || submitting || files.length === 0) return
    const remainingSlots = MAX_ISSUE_IMAGES - stagedImagesRef.current.length
    const errors: string[] = []
    if (remainingSlots <= 0) {
      setImageError(`At most ${MAX_ISSUE_IMAGES} images can be attached to an issue.`)
      return
    }
    const candidates = files.slice(0, remainingSlots)
    if (files.length > remainingSlots) {
      errors.push(`At most ${MAX_ISSUE_IMAGES} images can be attached to an issue.`)
    }

    const textarea = textareaRef.current
    const selectionStart = textarea?.selectionStart ?? body.length
    const selectionEnd = textarea?.selectionEnd ?? selectionStart

    const added: StagedIssueImage[] = []
    for (const file of candidates) {
      const mimeType = detectIssueImageMimeType(file.name, file.type)
      const validationError = validateIssueImage({
        name: file.name || 'image',
        mimeType: mimeType ?? '',
        sizeBytes: file.size,
      })
      if (validationError || !mimeType) {
        errors.push(validationError ?? `${file.name || 'File'}: unsupported image format.`)
        continue
      }
      try {
        const data = await readFileBase64(file)
        const id = `img-${++nextImageSeqRef.current}`
        const ext = MIME_EXTENSIONS[mimeType] ?? 'png'
        const name =
          file.name && file.name !== 'image.png'
            ? file.name
            : `pasted-image-${++pastedImageSeqRef.current}.${ext}`
        const alt = defaultIssueImageAlt(name)
        const previewUrl = URL.createObjectURL(file)
        added.push({ id, name, mimeType, data, alt, size: file.size, previewUrl })
      } catch (cause) {
        errors.push(`${file.name || 'Image'}: ${errorMessage(cause)}`)
      }
    }

    if (added.length > 0) {
      setStagedImages((current) => [...current, ...added])
      const placeholders = added.map((item) => issueImagePlaceholder(item.id, item.alt ?? 'image'))
      let nextCursor = selectionEnd
      setBody((current) => {
        const result = insertImagePlaceholders(current, selectionStart, selectionEnd, placeholders)
        nextCursor = result.cursor
        return result.body
      })
      requestAnimationFrame(() => {
        if (textareaRef.current) {
          textareaRef.current.focus()
          textareaRef.current.setSelectionRange(nextCursor, nextCursor)
        }
      })
    }

    setImageError(errors.join(' '))
  }

  const removeImage = (id: string) => {
    if (submitting) return
    const current = stagedImagesRef.current
    const removed = current.find((item) => item.id === id)
    const next = current.filter((item) => item.id !== id)
    if (previewId === id) {
      const removedIndex = current.findIndex((item) => item.id === id)
      const replacement = next[removedIndex] ?? next[removedIndex - 1] ?? null
      setPreviewId(replacement ? replacement.id : null)
    }
    if (removed) URL.revokeObjectURL(removed.previewUrl)
    setStagedImages(next)
    setBody((text) => removeImagePlaceholder(text, id))
    setImageError('')
  }

  const previewItems: ImagePreviewItem[] = stagedImages.map((item) => ({
    key: item.id,
    name: item.name,
    src: item.previewUrl,
    detail: formatImageSize(item.size),
  }))
  const activePreviewIndex = previewId === null ? -1 : previewItems.findIndex((item) => String(item.key) === previewId)

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!supportsImages) return
    const items = [...(event.clipboardData?.items ?? [])]
    let files = items
      .filter((item) => item.kind === 'file')
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null)
    if (files.length === 0 && event.clipboardData?.files?.length) {
      files = [...event.clipboardData.files]
    }
    if (files.length === 0) return
    event.preventDefault()
    void stageFiles(files)
  }

  const submit = async () => {
    const trimmedTitle = title.trim()
    if (!forge || !trimmedTitle || submitting || connection.status !== 'ready') return
    setSubmitting(true)
    setSubmitError('')
    setImageError('')
    setUploadProgress(
      stagedImages.length > 0
        ? { repoPath, phase: 'uploading', current: 1, total: stagedImages.length, fileName: stagedImages[0].name }
        : null,
    )
    try {
      const images: IssueImageAttachment[] = stagedImages.map(({ id, name, mimeType, data, alt }) => ({
        id,
        name,
        mimeType,
        data,
        ...(alt ? { alt } : {}),
      }))
      const issue = await forge.createIssue(repoPath, {
        title: trimmedTitle,
        body,
        ...(selectedLabels.length > 0 ? { labels: selectedLabels } : {}),
        ...(selectedAssignees.length > 0 ? { assignees: selectedAssignees } : {}),
        ...(images.length > 0 ? { images } : {}),
      })
      issuesChanged(issueScopeKey(repoPath))
      toast('success', `Issue #${issue.number} created`)
      if (createBranch) {
        await createBranchForIssueDirect(store, issue)
      }
      store.getState().openView({ kind: 'issue', number: issue.number })
    } catch (cause) {
      setUploadProgress(null)
      setSubmitError(errorMessage(cause))
      setSubmitting(false)
    }
  }

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    void submit()
  }

  const handleFormKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && title.trim() && !submitting) {
      event.preventDefault()
      void submit()
    }
  }

  return (
    <ViewFrame
      className="og-create-issue"
      title={
        <span className="og-create-issue__header-title">
          <ForgeMark kind={kind} />
          <span>Create New Issue</span>
          {connection.status === 'ready' && <span className="og-create-issue__slug og-faint">{connection.slug}</span>}
        </span>
      }
      onBack={() => store.getState().closeView()}
    >
      {connection.status === 'unavailable' ? (
        <EmptyState title={`${forge?.words.on ?? 'Issues'} unavailable`}>{connection.reason}</EmptyState>
      ) : (
        <div className="og-create-issue__scroll">
          <form
            className="og-create-issue__form"
            data-testid="create-issue-view"
            onSubmit={handleSubmit}
            onKeyDown={handleFormKeyDown}
            onDragOver={(event) => {
              if (!supportsImages || submitting) return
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
              if (!supportsImages || submitting || !event.dataTransfer.files.length) return
              event.preventDefault()
              void stageFiles([...event.dataTransfer.files])
            }}
          >
            <div className="og-field">
              <div className="og-create-issue__label-row">
                <label className="og-create-issue__label" htmlFor={titleId}>
                  Title
                </label>
                <span className="og-create-issue__required" aria-hidden="true">
                  *
                </span>
              </div>
              <input
                id={titleId}
                type="text"
                className="og-input og-create-issue__input"
                placeholder="Enter a title"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                autoFocus
                required
                disabled={submitting}
                data-testid="create-issue-title-input"
              />
            </div>

            <div className="og-field">
              <label className="og-create-issue__label" htmlFor={descId}>
                Description
              </label>
              {supportsImages ? (
                <div className={cx('og-create-issue__composer', dropping && 'og-create-issue__composer--dropping')}>
                  <textarea
                    ref={textareaRef}
                    id={descId}
                    className="og-textarea og-create-issue__textarea"
                    placeholder="Enter a description (paste, drop, or attach images)"
                    rows={8}
                    value={body}
                    onChange={(event) => setBody(event.target.value)}
                    onPaste={handlePaste}
                    disabled={submitting}
                    data-testid="create-issue-description-input"
                  />
                  {stagedImages.length > 0 && (
                    <div className="og-create-issue__images" data-testid="create-issue-images">
                      {stagedImages.map((item) => (
                        <span key={item.id} className="og-create-issue__image-chip" data-testid="create-issue-image-chip">
                          <button
                            type="button"
                            className="og-create-issue__image-trigger"
                            aria-label={`Preview ${item.name}`}
                            data-tip={`Preview ${item.name}`}
                            data-testid="create-issue-image-preview"
                            onClick={() => setPreviewId(item.id)}
                          >
                            <img className="og-create-issue__image-thumb" src={item.previewUrl} alt="" />
                            <span className="og-create-issue__image-name og-truncate">{item.name}</span>
                            <span className="og-create-issue__image-size">{formatImageSize(item.size)}</span>
                          </button>
                          <button
                            type="button"
                            className="og-create-issue__image-remove"
                            aria-label={`Remove ${item.name}`}
                            disabled={submitting}
                            data-testid="create-issue-image-remove"
                            onClick={() => removeImage(item.id)}
                          >
                            <X aria-hidden />
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                  <div className="og-create-issue__composer-bar">
                    <input
                      ref={fileInputRef}
                      type="file"
                      multiple
                      accept={ISSUE_IMAGE_ACCEPT}
                      hidden
                      data-testid="create-issue-image-input"
                      onChange={(event) => {
                        void stageFiles([...(event.target.files ?? [])])
                        event.target.value = ''
                      }}
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={submitting}
                      data-testid="create-issue-attach-image"
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <ImagePlus className="og-btn__icon" aria-hidden />
                      <span>Attach images</span>
                    </Button>
                    <span className="og-create-issue__composer-hint">
                      Paste, drop, or select PNG, JPG, GIF, WebP, or SVG (max 10 MB)
                    </span>
                  </div>
                </div>
              ) : (
                <textarea
                  ref={textareaRef}
                  id={descId}
                  className="og-textarea og-create-issue__textarea"
                  placeholder="Enter a description"
                  rows={8}
                  value={body}
                  onChange={(event) => setBody(event.target.value)}
                  disabled={submitting}
                  data-testid="create-issue-description-input"
                />
              )}
              {imageError && (
                <div className="og-error-text" role="alert" data-testid="create-issue-image-error">
                  {imageError}
                </div>
              )}
            </div>

            {forge?.supportsIssueLabels && (
              <IssueMultiSelect
                label="Labels"
                placeholder="Search labels"
                options={labelOptions}
                selected={selectedLabels}
                onChange={setSelectedLabels}
                loading={loadingMeta}
                disabled={submitting}
                testId="create-issue-labels"
                emptyText="No labels found."
              />
            )}

            {forge?.supportsIssueAssignees && (
              <IssueMultiSelect
                label="Assignees"
                placeholder="Search assignees"
                options={assigneeOptions}
                selected={selectedAssignees}
                onChange={setSelectedAssignees}
                loading={loadingMeta}
                disabled={submitting}
                testId="create-issue-assignees"
                emptyText="No assignees found."
              />
            )}

            <label className="og-check og-create-issue__branch">
              <input
                type="checkbox"
                className="og-check__input"
                checked={createBranch}
                disabled={submitting}
                data-testid="create-issue-branch-checkbox"
                onChange={(event) => setCreateBranch(event.target.checked)}
              />
              <span>Create a Branch for This Issue</span>
            </label>

            {submitting && uploadProgress && (
              <div className="og-create-issue__progress" role="status" aria-live="polite" data-testid="create-issue-upload-progress">
                <Spinner />
                <span>
                  {uploadProgress.phase === 'uploading'
                    ? `Uploading image ${uploadProgress.current} of ${uploadProgress.total}${uploadProgress.fileName ? ` (${uploadProgress.fileName})` : ''}…`
                    : 'Creating issue…'}
                </span>
              </div>
            )}

            {submitError && (
              <div className="og-error-text" role="alert" data-testid="create-issue-error">
                {submitError}
              </div>
            )}

            <div className="og-create-issue__actions">
              <Button
                variant="outline"
                size="lg"
                onClick={() => store.getState().closeView()}
                disabled={submitting}
                data-testid="create-issue-cancel"
              >
                Cancel
              </Button>
              <Button
                type="submit"
                size="lg"
                className="og-create-issue__submit"
                disabled={submitting || !title.trim() || connection.status !== 'ready'}
                data-testid="create-issue-submit"
              >
                {submitting ? (uploadProgress?.phase === 'uploading' ? 'Uploading…' : 'Creating…') : 'Create issue'}
              </Button>
            </div>

            <div className="og-create-issue__legend">
              <span className="og-create-issue__required" aria-hidden="true">
                *
              </span>{' '}
              Required Field
            </div>
          </form>
        </div>
      )}
      {activePreviewIndex >= 0 && (
        <ImagePreviewModal
          items={previewItems}
          activeIndex={activePreviewIndex}
          onSelect={(index) => {
            const next = previewItems[index]
            if (next) setPreviewId(String(next.key))
          }}
          onClose={() => setPreviewId(null)}
          onRemove={submitting ? undefined : (item) => removeImage(String(item.key))}
        />
      )}
    </ViewFrame>
  )
}
