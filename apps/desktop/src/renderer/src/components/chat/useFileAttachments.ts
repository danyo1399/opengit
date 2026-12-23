/**
 * Shared file/image attachment state hook for chat composers (`AgentChatView`
 * and `BotsPane`). Handles path resolution via `window.opengit.pathForFile`,
 * `IMAGE_FILE` detection, base64 fallback for pasted images, OS clipboard file
 * resolution, drag & drop state, and object-URL cleanup.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type RefObject,
} from 'react'
import { api, errorMessage } from '@renderer/api/client'
import { toast } from '@renderer/state/uiStore'
import type { ImagePreviewItem } from '@renderer/ui/ImagePreviewModal'
import type { AgentAttachment } from '@shared/agentChat'

/** A file or image waiting in the composer to go with the next message. */
export interface PendingFileAttachment {
  key: number
  name: string
  attachment: AgentAttachment
  /** It is an image. */
  image: boolean
  /** An object URL or data URL to show the image by, where there is one. */
  preview?: string
}

export const IMAGE_FILE = /\.(png|jpe?g|gif|webp|bmp|tiff?|heic|heif|avif)$/i

const baseName = (file: string) => file.split(/[\\/]/).pop() || file
let nextKey = 0
let pastedImages = 0

function readBlobAsBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''))
    reader.onerror = () => reject(reader.error ?? new Error('The file could not be read.'))
    reader.readAsDataURL(file)
  })
}

/**
 * Convert `File` objects given by picker, paste, or drop into pending attachments.
 * Files with no disk path that are not images cannot be sent and show an error toast.
 */
export async function pendingFiles(files: File[]): Promise<PendingFileAttachment[]> {
  const pending: PendingFileAttachment[] = []
  try {
    for (const file of files) {
      const mime = file.type.trim().toLowerCase().split(';')[0] ?? ''
      const image = (mime.startsWith('image/') && mime !== 'image/svg+xml') || IMAGE_FILE.test(file.name)
      const preview = image ? URL.createObjectURL(file) : undefined
      const filePath = window.opengit.pathForFile(file)
      if (filePath) {
        pending.push({
          key: nextKey++,
          name: file.name || baseName(filePath),
          attachment: { path: filePath },
          image,
          preview,
        })
      } else if (image) {
        let data: string
        try {
          data = await readBlobAsBase64(file)
        } catch (error) {
          if (preview?.startsWith('blob:')) URL.revokeObjectURL(preview)
          throw error
        }
        // A pasted image comes as `image.png` whatever it is.
        const name =
          file.name && file.name !== 'image.png'
            ? file.name
            : `Pasted image ${++pastedImages}.${file.type.split('/')[1] || 'png'}`
        pending.push({
          key: nextKey++,
          name,
          attachment: { name, mimeType: file.type || 'image/png', data },
          image,
          preview,
        })
      } else {
        toast('error', `${file.name || 'The file'} could not be attached`, 'It is not a file on this computer.')
      }
    }
    return pending
  } catch (error) {
    releasePendingAttachments(pending)
    throw error
  }
}

/** Revoke object URLs held by pending attachments to avoid blob leaks. */
export function releasePendingAttachments(items: readonly PendingFileAttachment[]): void {
  for (const item of items) {
    if (item.preview?.startsWith('blob:')) URL.revokeObjectURL(item.preview)
  }
}

export interface UseFileAttachmentsOptions {
  /**
   * When provided, clears pending attachments and releases their object URLs
   * whenever `scopeKey` changes (e.g. switching between bots).
   */
  scopeKey?: string
  /** Disable drag/drop attachment handling when composer input is unavailable. */
  disabled?: boolean
  /** Optional callback fired when a specific pending attachment is removed (receives next previewable key or null). */
  onDetach?: (removedKey: number, replacementPreviewKey: number | null) => void
  /** Optional callback fired when pending attachments are cleared (e.g. on scope switch). */
  onClear?: () => void
}

export function useFileAttachments(options: UseFileAttachmentsOptions = {}) {
  const { scopeKey, disabled = false, onDetach, onClear } = options
  const [attached, setAttached] = useState<PendingFileAttachment[]>([])
  const [dropping, setDropping] = useState(false)
  const pickerRef = useRef<HTMLInputElement>(null)
  const attachedRef = useRef(attached)
  attachedRef.current = attached
  const mountedRef = useRef(true)
  const scopeVersionRef = useRef(0)
  const prevScopeRef = useRef(scopeKey)
  const onClearRef = useRef(onClear)
  onClearRef.current = onClear

  // Release any remaining object URLs on unmount and invalidate in-flight async work.
  useEffect(
    () => {
      mountedRef.current = true
      return () => {
        mountedRef.current = false
        scopeVersionRef.current++
        releasePendingAttachments(attachedRef.current)
      }
    },
    [],
  )

  // Clear pending attachments on scope change (e.g. switching bots).
  useEffect(() => {
    if (scopeKey === undefined) return
    if (prevScopeRef.current !== scopeKey) {
      prevScopeRef.current = scopeKey
      scopeVersionRef.current++
      const prev = attachedRef.current
      if (prev.length > 0) {
        releasePendingAttachments(prev)
        attachedRef.current = []
        setAttached([])
      }
      setDropping(false)
      onClearRef.current?.()
    }
  }, [scopeKey])

  const attach = useCallback((items: PendingFileAttachment[]) => {
    if (!items.length) return
    setAttached((before) => {
      const next = [...before, ...items]
      attachedRef.current = next
      return next
    })
  }, [])

  const detach = useCallback(
    (key: number) => {
      const current = attachedRef.current
      const removed = current.filter((item) => item.key === key)
      const next = current.filter((item) => item.key !== key)
      const currentPreviewable = current.filter((item) => Boolean(item.preview))
      const removedIndex = currentPreviewable.findIndex((item) => item.key === key)
      const nextPreviewable = next.filter((item) => Boolean(item.preview))
      const replacement = nextPreviewable[removedIndex] ?? nextPreviewable[removedIndex - 1] ?? null
      releasePendingAttachments(removed)
      attachedRef.current = next
      setAttached(next)
      onDetach?.(key, replacement ? replacement.key : null)
    },
    [onDetach],
  )

  const clear = useCallback(() => {
    const prev = attachedRef.current
    if (prev.length > 0) {
      releasePendingAttachments(prev)
    }
    attachedRef.current = []
    setAttached([])
    onClearRef.current?.()
  }, [])

  /** Detach and return the current list for sending without revoking object URLs yet. */
  const takeForSend = useCallback((): PendingFileAttachment[] => {
    const current = attachedRef.current
    attachedRef.current = []
    setAttached([])
    return current
  }, [])

  const getScopeVersion = useCallback(() => scopeVersionRef.current, [])

  /** Restore a previously taken list after a failed send; releases URLs if scope changed or unmounted. */
  const restore = useCallback((items: PendingFileAttachment[], expectedScopeVersion?: number) => {
    if (!items.length) return
    if (!mountedRef.current || (expectedScopeVersion !== undefined && scopeVersionRef.current !== expectedScopeVersion)) {
      releasePendingAttachments(items)
      return
    }
    setAttached((before) => {
      const next = [...items, ...before]
      attachedRef.current = next
      return next
    })
  }, [])

  const attachFiles = useCallback(
    (files: File[]) => {
      if (!files.length) return
      const version = scopeVersionRef.current
      void pendingFiles(files).then(
        (items) => {
          if (scopeVersionRef.current !== version) {
            releasePendingAttachments(items)
            return
          }
          attach(items)
        },
        (cause) => {
          if (scopeVersionRef.current !== version) return
          toast('error', 'The files could not be attached', errorMessage(cause))
        },
      )
    },
    [attach],
  )

  /** Paste handler: attaches pasted files (or Finder/Explorer copied files); leaves plain text alone. */
  const createPasteHandler = useCallback(
    (inputRef: RefObject<HTMLTextAreaElement | null>) => (event: ClipboardEvent<HTMLTextAreaElement>) => {
      const files = [...event.clipboardData.files]
      if (!files.length) return
      event.preventDefault()
      const text = event.clipboardData.getData('text/plain')
      const version = scopeVersionRef.current
      void (async () => {
        const copied = await api.terminal.clipboardFiles(false).catch(() => [])
        if (scopeVersionRef.current !== version) return
        if (copied.length) {
          const items = await Promise.all(
            copied.map(async (filePath) => {
              const image = IMAGE_FILE.test(filePath)
              const preview = image ? ((await api.app.readImage(filePath).catch(() => null)) ?? undefined) : undefined
              return { key: nextKey++, name: baseName(filePath), attachment: { path: filePath }, image, preview }
            }),
          )
          if (scopeVersionRef.current !== version) {
            releasePendingAttachments(items)
            return
          }
          attach(items)
          return
        }
        if (text) {
          inputRef.current?.focus()
          document.execCommand('insertText', false, text)
          return
        }
        attachFiles(files)
      })()
    },
    [attach, attachFiles],
  )

  const onDragOver = useCallback(
    (event: DragEvent<HTMLElement>) => {
      if (disabled || !event.dataTransfer.types.includes('Files')) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'copy'
      setDropping(true)
    },
    [disabled],
  )

  const onDragLeave = useCallback((event: DragEvent<HTMLElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false)
  }, [])

  const onDrop = useCallback(
    (event: DragEvent<HTMLElement>) => {
      setDropping(false)
      if (disabled || !event.dataTransfer.files.length) return
      event.preventDefault()
      attachFiles([...event.dataTransfer.files])
    },
    [attachFiles, disabled],
  )

  const onFileInputChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      attachFiles([...(event.target.files ?? [])])
      event.target.value = ''
    },
    [attachFiles],
  )

  const openPicker = useCallback(() => {
    pickerRef.current?.click()
  }, [])

  const hasImages = useMemo(() => attached.some((item) => item.image), [attached])

  const pendingPreviewItems: ImagePreviewItem[] = useMemo(
    () =>
      attached
        .filter((item): item is PendingFileAttachment & { preview: string } => Boolean(item.preview))
        .map((item) => ({
          key: item.key,
          name: item.name,
          src: item.preview,
          detail: 'path' in item.attachment ? item.attachment.path : 'Pasted image',
        })),
    [attached],
  )

  return {
    attached,
    dropping,
    pickerRef,
    hasImages,
    pendingPreviewItems,
    attach,
    detach,
    clear,
    takeForSend,
    getScopeVersion,
    restore,
    attachFiles,
    createPasteHandler,
    onDragOver,
    onDragLeave,
    onDrop,
    onFileInputChange,
    openPicker,
  }
}
