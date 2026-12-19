import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FileContent, TextEncoding } from '@opengit/core'
import { ExternalLink, ImageOff, MessageSquarePlus, Redo2, RefreshCw, Replace, Save, Search, Undo2, WrapText, X } from 'lucide-react'
import { api, errorMessage } from '@renderer/api/client'
import { languageForPath } from '@renderer/components/diff/highlight'
import { beginEditing, saveFile } from '@renderer/state/actions'
import { addCodeSelectionToChat, addFileToChat } from '@renderer/state/actions/chatContext'
import { useApp } from '@renderer/state/appStore'
import { useUi, toast } from '@renderer/state/uiStore'
import { useRepo, useRepoStore } from '@renderer/state/repoStore'
import { joinPath } from '@renderer/util/paths'
import { fileTextOf, isDraftDirty, normalizeEditorText } from '@renderer/util/fileText'
import { countLabel, fileSize, shortSha } from '@renderer/util/format'
import { Button, IconButton } from '@renderer/ui/Button'
import { EmptyState, SegmentedControl, shortcutLabel } from '@renderer/ui/Misc'
import { prompt } from '@renderer/ui/prompt'
import { ViewFrame } from './RepoView'
import { DiffToolbar } from './DiffPage'
import { CodeEditor, type CodeEditorHandle, type CursorPosition } from '@renderer/components/code/CodeEditor'
import { CodeView, splitLines, type CodeViewHandle } from '@renderer/components/code/CodeView'
import { isPlatformModKey } from '@renderer/components/code/codeSelection'
import { isFormatDocumentShortcut, noFormatterDetail } from '@renderer/components/code/editorFormat'
import { FileFindBar, FileGotoBar } from '@renderer/components/code/FileFindBar'
import {
  findEditorMatches,
  matchesByLine,
  nearestMatchIndex,
  offsetForPosition,
  parseLineTarget,
  replaceAllMatches,
  replaceMatch,
} from '@renderer/components/code/editorSearch'
import { isMarkdownPath, MarkdownView } from '@renderer/components/code/MarkdownView'
import { HtmlView } from '@renderer/components/code/HtmlView'
import { isHtmlPath } from '@renderer/components/code/htmlUtils'
import { ImageView } from '@renderer/components/code/ImageView'
import { dataUrlMeta, isRasterImagePath, isSvgPath, MAX_IMAGE_VIEW_BYTES, svgToDataUrl } from '@renderer/components/code/imageUtils'

/** Files larger than this are shown, but edited in an editor of the user's own. */
const EDIT_MAX_LINES = 20_000
const EDIT_MAX_BYTES = 2 * 1024 * 1024

/** The encodings a file is shown in and saved in, by their names. */
const ENCODINGS: readonly (readonly [TextEncoding, string])[] = [
  ['utf-8', 'UTF-8'],
  ['utf-8-bom', 'UTF-8 with BOM'],
  ['utf-16le', 'UTF-16 LE'],
  ['utf-16be', 'UTF-16 BE'],
  ['windows-1252', 'Windows-1252'],
]

type ExternalChange = { kind: 'modified'; content: FileContent } | { kind: 'deleted' }

function sameFileContent(a: FileContent | null, b: FileContent | null): boolean {
  if (!a || !b) return a === b
  return a.content === b.content && a.encoding === b.encoding && a.binary === b.binary && a.size === b.size && a.truncated === b.truncated
}

/** A file as it is in the working tree or at a commit. A file of the working tree can be edited in place. */
export function FileView({ path, rev, line, editing }: { path: string; rev?: string; line?: number; editing?: boolean }) {
  const store = useRepoStore()
  const repoPath = useRepo((state) => state.path)
  const draft = useRepo((state) => (rev ? undefined : state.drafts[path]))
  const worktreeChangeSeq = useRepo((state) => state.worktreeChangeSeq)
  const isRasterImage = isRasterImagePath(path)
  const isSvg = isSvgPath(path)
  const isMarkdown = isMarkdownPath(path)
  const isHtml = isHtmlPath(path)
  const [content, setContent] = useState<FileContent | null>(null)
  const [imageUrl, setImageUrl] = useState<string | null>(null)
  // The file as of now, for the keyboard's save: its handler was made while the file might still be loading.
  const contentNow = useRef(content)
  contentNow.current = content
  const imageUrlNow = useRef(imageUrl)
  imageUrlNow.current = imageUrl
  const [missing, setMissing] = useState(false)
  const [error, setError] = useState('')
  const [externalChange, setExternalChange] = useState<ExternalChange | null>(null)
  // A Markdown or SVG file opens rendered; its text is a switch away, and editing starts from the text.
  const [mode, setMode] = useState<'view' | 'edit' | 'preview'>(editing && !isRasterImage ? 'edit' : isMarkdown || isSvg ? 'preview' : 'view')
  // The encoding shown and saved, once the file's own is not the one wanted.
  const [chosenEncoding, setChosenEncoding] = useState<TextEncoding | null>(null)
  const encoding: TextEncoding = chosenEncoding ?? content?.encoding ?? 'utf-8'
  const platform = useApp((state) => state.info?.platform)
  const editorWordWrap = useApp((state) => state.settings.editorWordWrap)
  const updateSettings = useApp((state) => state.updateSettings)

  const viewRootRef = useRef<HTMLDivElement>(null)
  const editorRef = useRef<CodeEditorHandle>(null)
  const codeViewRef = useRef<CodeViewHandle>(null)
  const findInputRef = useRef<HTMLInputElement>(null)
  const replaceInputRef = useRef<HTMLInputElement>(null)
  const gotoInputRef = useRef<HTMLInputElement>(null)

  const [cursor, setCursor] = useState<CursorPosition>({ line: 1, column: 1, offset: 0 })
  const [findOpen, setFindOpen] = useState(false)
  const [replaceOpen, setReplaceOpen] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [replaceText, setReplaceText] = useState('')
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [wholeWord, setWholeWord] = useState(false)
  const [regex, setRegex] = useState(false)
  const [activeMatchIndex, setActiveMatchIndex] = useState(-1)
  const [viewFocusLine, setViewFocusLine] = useState<number | undefined>(line)
  const [viewFocusNonce, setViewFocusNonce] = useState(0)
  const [gotoOpen, setGotoOpen] = useState(false)
  const [gotoInput, setGotoInput] = useState('')
  const [gotoInvalid, setGotoInvalid] = useState(false)

  const loadedSeqRef = useRef<number>(worktreeChangeSeq)

  useEffect(() => {
    setViewFocusLine(line)
  }, [line, path, rev])

  useEffect(() => {
    if (editing && !isRasterImage) setMode('edit')
  }, [editing, isRasterImage])

  useEffect(() => {
    let cancelled = false
    setContent(null)
    setImageUrl(null)
    setMissing(false)
    setError('')
    setExternalChange(null)
    setChosenEncoding(null)
    loadedSeqRef.current = store.getState().worktreeChangeSeq

    const load = async () => {
      if (isRasterImage) {
        const dataUrl = rev
          ? await api.git.imageDataUrl(repoPath, `${rev}:${path}`)
          : await api.app.readImage(joinPath(repoPath, path))
        if (cancelled) return
        if (dataUrl) {
          setImageUrl(dataUrl)
          return
        }
      }
      const result = rev ? await api.git.fileContent(repoPath, rev, path) : await api.app.readTextFile(joinPath(repoPath, path))
      if (cancelled) return
      if (result) setContent(result)
      else setMissing(true)
    }

    void load().catch((cause: unknown) => {
      if (!cancelled) setError(errorMessage(cause))
    })
    return () => {
      cancelled = true
    }
  }, [repoPath, path, rev, isRasterImage, store])

  // Live file sync: when the worktree refreshes (from fs watcher, AI chat tool edits,
  // explorer actions, or branch checkout), update clean open files automatically and
  // warn without overwriting when the user has unsaved local edits.
  useEffect(() => {
    if (rev) return
    if (worktreeChangeSeq === loadedSeqRef.current) return
    loadedSeqRef.current = worktreeChangeSeq
    let cancelled = false

    const sync = async () => {
      if (isRasterImage && !store.getState().drafts[path]) {
        const rereadImage = await api.app.readImage(joinPath(repoPath, path))
        if (cancelled) return
        if (rereadImage) {
          if (rereadImage !== imageUrlNow.current || missing) {
            setImageUrl(rereadImage)
            setContent(null)
            setMissing(false)
            setExternalChange(null)
          }
          return
        }
      }

      const reread = await api.app.readTextFile(joinPath(repoPath, path), chosenEncoding ? { encoding: chosenEncoding } : undefined)
      if (cancelled) return
      const currentDraft = store.getState().drafts[path]
      const dirty = isDraftDirty(currentDraft)

      if (!reread) {
        if (!dirty) {
          setImageUrl(null)
          setContent(null)
          setMissing(true)
          setExternalChange(null)
          if (currentDraft) store.getState().editFile(path, null)
        } else {
          setExternalChange({ kind: 'deleted' })
        }
        return
      }

      if (!imageUrlNow.current && sameFileContent(reread, contentNow.current) && !missing) {
        setExternalChange(null)
        return
      }

      if (!dirty) {
        setImageUrl(null)
        setContent(reread)
        setMissing(false)
        setExternalChange(null)
        if (currentDraft) {
          store.getState().editFile(path, {
            text: normalizeEditorText(reread.content),
            base: reread.content,
            encoding: chosenEncoding ?? reread.encoding ?? 'utf-8',
            readAs: reread.encoding ?? 'utf-8',
          })
        }
        return
      }

      if (currentDraft && reread.content === fileTextOf(currentDraft)) {
        setImageUrl(null)
        setContent(reread)
        setMissing(false)
        setExternalChange(null)
        store.getState().editFile(path, null)
        return
      }

      setExternalChange({ kind: 'modified', content: reread })
    }

    void sync().catch(() => undefined)

    return () => {
      cancelled = true
    }
  }, [worktreeChangeSeq, repoPath, path, rev, isRasterImage, chosenEncoding, missing, store])

  const imageMeta = useMemo(() => (imageUrl ? dataUrlMeta(imageUrl) : null), [imageUrl])
  const svgSource = isSvg && content && !content.binary && !content.truncated ? (draft?.text ?? normalizeEditorText(content.content)) : null
  const svgUrl = useMemo(() => (svgSource !== null ? svgToDataUrl(svgSource) : null), [svgSource])
  const svgByteSize = useMemo(
    () => (svgSource !== null ? (draft ? new TextEncoder().encode(draft.text).byteLength : content?.size) : undefined),
    [svgSource, draft, content?.size],
  )

  const lines = useMemo(() => splitLines(content?.content ?? ''), [content])
  const language = languageForPath(path)

  // Why the file cannot be edited here, when it cannot.
  const editProblem = !content
    ? ''
    : content.binary
      ? 'This is a binary file.'
      : content.truncated || lines.length > EDIT_MAX_LINES || content.size > EDIT_MAX_BYTES
        ? 'This file is too large to edit here.'
        : ''
  const canEdit = !rev && content !== null && editProblem === ''
  const editingNow = mode === 'edit' && !rev

  // Editing begins from the file as it is on disk, unless edits are already under way.
  useEffect(() => {
    if (editingNow && canEdit) beginEditing(store, path, content.content, encoding)
    // Only when editing starts: later changes on disk must not replace the edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editingNow, canEdit, path])

  const activeText = useMemo(
    () => (editingNow ? (draft?.text ?? normalizeEditorText(content?.content ?? '')) : normalizeEditorText(content?.content ?? '')),
    [editingNow, draft?.text, content?.content],
  )
  const activeTextRef = useRef(activeText)
  activeTextRef.current = activeText
  const editingNowRef = useRef(editingNow)
  editingNowRef.current = editingNow
  const formatSeqRef = useRef(0)
  const searchLines = useMemo(() => activeText.split('\n'), [activeText])

  useEffect(() => {
    formatSeqRef.current += 1
  }, [repoPath, path, editingNow])

  const findResult = useMemo(
    () => (findOpen ? findEditorMatches(activeText, findQuery, { caseSensitive, wholeWord, regex }) : { matches: [] }),
    [findOpen, activeText, findQuery, caseSensitive, wholeWord, regex],
  )
  const matches = findResult.matches

  // Keep the active match index aligned with searches and edits.
  useEffect(() => {
    if (!findOpen || matches.length === 0) {
      setActiveMatchIndex(-1)
      return
    }
    const caret = editingNow ? editorRef.current?.getSelection().start ?? 0 : 0
    const nextIndex = nearestMatchIndex(matches, caret)
    setActiveMatchIndex(nextIndex)
    const match = matches[nextIndex]
    if (match) {
      if (editingNow) editorRef.current?.revealPosition(match.line, match.start)
      else if (mode === 'view') {
        setViewFocusLine(match.line)
        setViewFocusNonce((n) => n + 1)
      }
    }
    // Only jump to the nearest match when the query, options, or find visibility change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [findOpen, findQuery, caseSensitive, wholeWord, regex])

  const clampedActiveIndex = matches.length === 0 ? -1 : activeMatchIndex >= 0 && activeMatchIndex < matches.length ? activeMatchIndex : 0
  const lineMatches = useMemo(() => (findOpen && matches.length > 0 ? matchesByLine(matches, clampedActiveIndex) : undefined), [findOpen, matches, clampedActiveIndex])

  const focusMatchAt = useCallback(
    (index: number) => {
      const match = matches[index]
      if (!match) return
      if (editingNow) {
        editorRef.current?.revealPosition(match.line, match.start)
      } else if (mode === 'view') {
        setViewFocusLine(match.line)
        setViewFocusNonce((n) => n + 1)
      }
    },
    [matches, editingNow, mode],
  )

  const stepMatch = useCallback(
    (delta: 1 | -1) => {
      if (matches.length === 0) return
      const current = clampedActiveIndex >= 0 ? clampedActiveIndex : 0
      const next = (current + delta + matches.length) % matches.length
      setActiveMatchIndex(next)
      focusMatchAt(next)
    },
    [matches.length, clampedActiveIndex, focusMatchAt],
  )

  const openFind = useCallback(
    (withReplace = false) => {
      if (withReplace && !canEdit) return
      if (withReplace && !editingNow && canEdit) setMode('edit')
      else if (!withReplace && isHtml && mode === 'preview') setMode('view')
      if (!findQuery && editingNow) {
        const sel = editorRef.current?.getSelection().text ?? ''
        if (sel && !sel.includes('\n')) setFindQuery(sel)
      }
      setGotoOpen(false)
      setFindOpen(true)
      setReplaceOpen(withReplace && canEdit)
      requestAnimationFrame(() => {
        const target = withReplace && findQuery ? replaceInputRef.current : findInputRef.current
        target?.focus()
        target?.select()
      })
    },
    [canEdit, editingNow, findQuery, isHtml, mode],
  )

  const closeFind = useCallback(() => {
    setFindOpen(false)
    setReplaceOpen(false)
    if (editingNow) editorRef.current?.focus()
  }, [editingNow])

  const openGoto = useCallback(() => {
    setFindOpen(false)
    setReplaceOpen(false)
    setGotoInvalid(false)
    setGotoInput(String(editingNow ? cursor.line : (viewFocusLine ?? 0) + 1))
    setGotoOpen(true)
    requestAnimationFrame(() => {
      gotoInputRef.current?.focus()
      gotoInputRef.current?.select()
    })
  }, [editingNow, cursor.line, viewFocusLine])

  const closeGoto = useCallback(() => {
    setGotoOpen(false)
    setGotoInvalid(false)
    if (editingNow) editorRef.current?.focus()
  }, [editingNow])

  const submitGoto = useCallback(() => {
    const parsed = parseLineTarget(gotoInput, searchLines.length)
    if (!parsed) {
      setGotoInvalid(true)
      return
    }
    setGotoOpen(false)
    setGotoInvalid(false)
    if (editingNow) {
      const offset = offsetForPosition(searchLines, parsed.line, parsed.column)
      editorRef.current?.focusRange(offset, offset)
    } else {
      if (mode === 'preview') setMode('view')
      setViewFocusLine(parsed.line)
      setViewFocusNonce((n) => n + 1)
    }
  }, [gotoInput, searchLines, editingNow, mode])

  const handleReplaceOne = useCallback(() => {
    if (!editingNow || matches.length === 0) return
    const idx = clampedActiveIndex >= 0 ? clampedActiveIndex : 0
    const match = matches[idx]
    if (!match) return
    const { inserted } = replaceMatch(activeText, match, replaceText, findQuery, { caseSensitive, wholeWord, regex })
    editorRef.current?.replaceRange(match.offset, match.offset + match.length, inserted)
    setActiveMatchIndex(idx)
  }, [editingNow, matches, clampedActiveIndex, activeText, replaceText, findQuery, caseSensitive, wholeWord, regex])

  const handleReplaceAll = useCallback(() => {
    if (!editingNow || !findQuery) return
    const res = replaceAllMatches(activeText, findQuery, replaceText, { caseSensitive, wholeWord, regex })
    if (res.error || res.count === 0) return
    editorRef.current?.replaceAllText(res.nextText)
    toast('info', `Replaced ${countLabel(res.count, 'occurrence')}`)
  }, [editingNow, findQuery, activeText, replaceText, caseSensitive, wholeWord, regex])

  const handleFormatDocument = useCallback(async () => {
    if (!editingNowRef.current || !canEdit || !contentNow.current || contentNow.current.binary) return
    const seq = ++formatSeqRef.current
    const snapshot = activeTextRef.current
    let result
    try {
      result = await api.app.formatDocument(repoPath, path, snapshot)
    } catch (cause) {
      if (formatSeqRef.current !== seq) return
      toast('error', 'Could not format document', errorMessage(cause))
      return
    }
    if (formatSeqRef.current !== seq || !editingNowRef.current || activeTextRef.current !== snapshot) return
    if (result.status === 'no-formatter') {
      toast('info', 'No formatter found', noFormatterDetail(path))
      return
    }
    if (result.status === 'error') {
      toast('error', 'Could not format document', result.message)
      return
    }
    const normalized = normalizeEditorText(result.text)
    if (normalized === snapshot) return
    editorRef.current?.replaceAllText(normalized, { preserveCursor: true })
  }, [canEdit, repoPath, path])

  const save = async () => {
    const draft = store.getState().drafts[path]
    const current = contentNow.current
    if (!draft || !current) return
    // What is on disk is what was typed from now on, and the editor shows that from now on too, so
    // that typing which goes on at once builds on it. Until the save has gone through, the edits stay
    // on show anyway, and stay on show if it fails.
    const saving = saveFile(store, path)
    setContent({ ...current, content: fileTextOf(draft), encoding: draft.encoding })
    await saving
  }

  // Another encoding saves the file in it. Edits, under way or to come, are kept as typed;
  // a file only looked at is shown again as it reads in the encoding chosen.
  const changeEncoding = async (next: TextEncoding) => {
    setChosenEncoding(next)
    const current = store.getState().drafts[path]
    if (current) store.getState().editFile(path, { ...current, encoding: next })
    if (current || mode === 'edit') return
    const reread = await api.app.readTextFile(joinPath(repoPath, path), { encoding: next })
    if (reread) setContent(reread)
  }

  const reloadFromDisk = () => {
    if (!externalChange) return
    if (externalChange.kind === 'deleted') {
      store.getState().editFile(path, null)
      setContent(null)
      setMissing(true)
      setExternalChange(null)
      return
    }
    const next = externalChange.content
    setContent(next)
    setMissing(false)
    setExternalChange(null)
    if (editingNow) {
      const nextEncoding = chosenEncoding ?? next.encoding ?? 'utf-8'
      store.getState().editFile(path, {
        text: normalizeEditorText(next.content),
        base: next.content,
        encoding: nextEncoding,
        readAs: next.encoding ?? 'utf-8',
      })
    } else {
      store.getState().editFile(path, null)
    }
  }

  // Leaving with unsaved edits asks what to do with them. The edits are read when the file is
  // left, not when it was opened: this is called from a key handler made before any were made.
  const leave = async () => {
    if (store.getState().drafts[path]) {
      const choice = await prompt<'save' | 'discard'>({
        title: 'Save changes?',
        description: `"${path}" has changes that are not saved yet.`,
        choices: [
          { value: 'save', label: 'Save', primary: true },
          { value: 'discard', label: "Don't save", danger: true },
        ],
      })
      // Closed without choosing: stay in the file.
      if (choice === null) return
      if (choice === 'discard') store.getState().editFile(path, null)
      else if (!(await saveFile(store, path))) return
    }
    store.getState().closeView()
  }

  // Cmd/Ctrl+S saves, Cmd/Ctrl+F searches, Replace/Goto/F3 operate within FileView,
  // and Escape closes Goto/Find or prompts about unsaved edits before leaving.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (useUi.getState().dialog || useUi.getState().menu) return

      const activeEl = document.activeElement
      const insideView = Boolean(
        activeEl && (activeEl === document.body || viewRootRef.current?.contains(activeEl)),
      )
      const lower = event.key.toLowerCase()
      const mod = platform === 'darwin' ? event.metaKey : event.ctrlKey

      if (editingNow && event.key === 'Escape' && !gotoOpen && !findOpen && store.getState().drafts[path]) {
        event.preventDefault()
        event.stopImmediatePropagation()
        void leave()
        return
      }

      if (editingNow && lower === 's' && mod && !event.altKey && !event.shiftKey) {
        event.preventDefault()
        void save()
        return
      }

      if (!insideView) return

      if (event.key === 'Escape') {
        if (gotoOpen) {
          event.preventDefault()
          event.stopImmediatePropagation()
          closeGoto()
          return
        }
        if (findOpen) {
          event.preventDefault()
          event.stopImmediatePropagation()
          closeFind()
          return
        }
      }

      if (contentNow.current && !contentNow.current.binary) {
        const inField = activeEl instanceof Element && activeEl.closest('input, textarea, select, [contenteditable="true"]') !== null
        if (!inField && isPlatformModKey(event, platform ?? 'linux') && lower === 'a') {
          if (editingNow) {
            event.preventDefault()
            event.stopImmediatePropagation()
            editorRef.current?.selectAll()
            return
          }
          if (mode === 'view') {
            event.preventDefault()
            event.stopImmediatePropagation()
            codeViewRef.current?.selectAll()
            return
          }
        }
        const isFind = mod && !event.altKey && !event.shiftKey && lower === 'f'
        const isReplace =
          canEdit &&
          ((platform === 'darwin' && event.metaKey && event.altKey && !event.ctrlKey && !event.shiftKey && lower === 'f') ||
            (platform !== 'darwin' && event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && lower === 'h') ||
            (mod && event.altKey && !event.shiftKey && lower === 'r'))
        const isGoto = event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && lower === 'g'
        const isFormat = editingNow && canEdit && isFormatDocumentShortcut(event)
        const isNextMatch =
          findOpen &&
          matches.length > 0 &&
          (event.key === 'F3' || (platform === 'darwin' && event.metaKey && !event.ctrlKey && !event.altKey && lower === 'g'))

        if (isFormat) {
          event.preventDefault()
          event.stopImmediatePropagation()
          if (!event.repeat) void handleFormatDocument()
          return
        }
        if (isReplace) {
          event.preventDefault()
          event.stopImmediatePropagation()
          openFind(true)
          return
        }
        if (isFind) {
          event.preventDefault()
          event.stopImmediatePropagation()
          openFind(false)
          return
        }
        if (isGoto) {
          event.preventDefault()
          event.stopImmediatePropagation()
          openGoto()
          return
        }
        if (isNextMatch) {
          event.preventDefault()
          event.stopImmediatePropagation()
          stepMatch(event.shiftKey ? -1 : 1)
          return
        }
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editingNow, mode, path, platform, gotoOpen, findOpen, canEdit, matches.length, openFind, closeFind, openGoto, closeGoto, stepMatch, handleFormatDocument])

  useEffect(() => {
    const onSelectAll = (event: Event) => {
      if (event.defaultPrevented || useUi.getState().dialog || useUi.getState().menu) return
      const activeEl = document.activeElement
      if (activeEl instanceof Element && activeEl.closest('input, textarea, select, [contenteditable="true"]')) return
      const insideView = Boolean(
        activeEl && (activeEl === document.body || viewRootRef.current?.contains(activeEl)),
      )
      if (!insideView || !contentNow.current || contentNow.current.binary) return
      if (editingNow) {
        event.preventDefault()
        editorRef.current?.selectAll()
      } else if (mode === 'view') {
        event.preventDefault()
        codeViewRef.current?.selectAll()
      }
    }
    window.addEventListener('opengit:select-all', onSelectAll)
    return () => window.removeEventListener('opengit:select-all', onSelectAll)
  }, [editingNow, mode])

  let body
  if (error) {
    body = <EmptyState title="The file could not be read">{error}</EmptyState>
  } else if (missing) {
    body = <EmptyState title="File not found">"{path}" does not exist {rev ? `in ${shortSha(rev)}` : 'in the working tree'}.</EmptyState>
  } else if (imageUrl) {
    body = <ImageView src={imageUrl} path={path} mimeType={imageMeta?.mimeType} byteSize={imageMeta?.byteSize} />
  } else if (!content) {
    body = <EmptyState title="Loading…" />
  } else if (editingNow && editProblem) {
    body = <EmptyState title="This file cannot be edited here">{editProblem} Use an editor of your own, from "Open in editor".</EmptyState>
  } else if (editingNow) {
    body = (
      <CodeEditor
        ref={editorRef}
        value={draft?.text ?? normalizeEditorText(content.content)}
        onChange={(text) =>
          store.getState().editFile(path, {
            text,
            base: draft?.base ?? content.content,
            encoding: draft?.encoding ?? encoding,
            readAs: draft?.readAs ?? content.encoding ?? 'utf-8',
          })
        }
        language={language}
        wordWrap={editorWordWrap}
        lineMatches={lineMatches}
        onCursorChange={setCursor}
        onOpenFind={() => openFind(false)}
        onOpenReplace={() => openFind(true)}
        onFormatDocument={() => void handleFormatDocument()}
        onAddToChat={(selection) => addCodeSelectionToChat(store, { path, lines: searchLines, selection })}
        autoFocus
      />
    )
  } else if (content.binary) {
    body =
      isRasterImage && content.size > MAX_IMAGE_VIEW_BYTES ? (
        <EmptyState
          icon={ImageOff}
          title="Image is too large to display"
          actions={
            !rev ? (
              <Button size="sm" icon={ExternalLink} onClick={() => void api.app.openPath(joinPath(repoPath, path))}>
                Open in default app
              </Button>
            ) : undefined
          }
        >
          {`${fileSize(content.size)} exceeds the ${fileSize(MAX_IMAGE_VIEW_BYTES)} preview limit.`}
        </EmptyState>
      ) : (
        <EmptyState title="Binary file">This file is not shown as text.</EmptyState>
      )
  } else {
    body = (
      <>
        {draft && (
          <div className="og-hint og-fileview__unsaved" data-testid="file-unsaved-note">
            {isHtml && mode === 'preview'
              ? 'This file has unsaved changes. Save the file to update the preview.'
              : 'This file has changes that are not saved yet.'}
            <Button size="sm" onClick={() => setMode('edit')} data-testid="continue-editing">
              Continue editing
            </Button>
          </div>
        )}
        {mode === 'preview' ? (
          isSvg ? (
            svgUrl ? (
              <ImageView src={svgUrl} path={path} mimeType="image/svg+xml" byteSize={svgByteSize} />
            ) : (
              <EmptyState icon={ImageOff} title="This SVG is too large to preview">
                Switch to Source to inspect the beginning of the file.
              </EmptyState>
            )
          ) : isHtml ? (
            <HtmlView
              repoPath={repoPath}
              path={path}
              rev={rev}
              source={draft?.text ?? normalizeEditorText(content.content)}
              revision={worktreeChangeSeq}
            />
          ) : (
            <MarkdownView
              // Edits not saved yet are shown as they stand, so the rendering can be read before saving.
              source={draft?.text ?? normalizeEditorText(content.content)}
              path={path}
              repoPath={repoPath}
              onOpenFile={(file) => store.getState().openView({ kind: 'file', path: file, rev })}
            />
          )
        ) : (
          <CodeView
            ref={codeViewRef}
            lines={lines}
            language={language}
            wordWrap={editorWordWrap}
            focusLine={viewFocusLine}
            focusNonce={viewFocusNonce}
            lineMatches={lineMatches}
            onEdit={canEdit ? () => setMode('edit') : undefined}
            onOpenFind={() => openFind(false)}
            onAddToChat={(selection) => addCodeSelectionToChat(store, { path, rev, lines, selection })}
          />
        )}
      </>
    )
  }

  return (
    <div ref={viewRootRef} className="og-fileview-host">
      <ViewFrame
        className="og-fileview"
        title={
          <span className="mono og-truncate" data-testid="file-title">
            {path}
            {draft && <span className="og-unsaved-dot" data-testid="file-unsaved" data-tip="Unsaved changes" />}
            <span className="og-faint"> at {rev ? shortSha(rev) : 'working tree'}</span>
          </span>
        }
        onBack={() => void leave()}
        actions={
          <>
            {editingNow && (
              <>
                <button
                  type="button"
                  className="og-fileview__pos"
                  data-testid="file-cursor-pos"
                  data-tip="Go to line (Ctrl+G)"
                  onClick={openGoto}
                >
                  Ln {cursor.line}, Col {cursor.column}
                </button>
                <IconButton
                  icon={Undo2}
                  label="Undo"
                  tip={`Undo (${shortcutLabel('Mod+Z', platform ?? 'linux')})`}
                  size="sm"
                  onClick={() => editorRef.current?.undo()}
                  data-testid="file-undo"
                />
                <IconButton
                  icon={Redo2}
                  label="Redo"
                  tip={`Redo (${shortcutLabel('Mod+Shift+Z', platform ?? 'linux')})`}
                  size="sm"
                  onClick={() => editorRef.current?.redo()}
                  data-testid="file-redo"
                />
                <Button size="sm" icon={Save} onClick={() => void save()} disabled={!draft} data-testid="file-save">
                  Save
                </Button>
              </>
            )}
            {content !== null && !content.binary && (
              <>
                {(editingNow || mode === 'view') && (
                  <IconButton
                    icon={WrapText}
                    label="Word wrap"
                    tip="Wrap long lines instead of scrolling sideways"
                    size="sm"
                    active={editorWordWrap}
                    aria-pressed={editorWordWrap}
                    onClick={() => void updateSettings({ editorWordWrap: !editorWordWrap })}
                    data-testid="file-word-wrap-toggle"
                  />
                )}
                <IconButton
                  icon={Search}
                  label="Find in file"
                  tip={`Find in file (${shortcutLabel('Mod+F', platform ?? 'linux')})`}
                  size="sm"
                  active={findOpen && !replaceOpen}
                  onClick={() => (findOpen && !replaceOpen ? closeFind() : openFind(false))}
                  data-testid="file-find-toggle"
                />
                {canEdit && (
                  <IconButton
                    icon={Replace}
                    label="Find and replace"
                    tip={platform === 'darwin' ? 'Find and replace (⌥⌘F)' : 'Find and replace (Ctrl+H)'}
                    size="sm"
                    active={findOpen && replaceOpen}
                    onClick={() => (findOpen && replaceOpen ? closeFind() : openFind(true))}
                    data-testid="file-find-replace-toggle"
                  />
                )}
              </>
            )}
            {!rev && (content !== null || imageUrl !== null) && (
              <IconButton
                icon={MessageSquarePlus}
                label="Add to chat"
                tip="Add file to AI chat"
                size="sm"
                onClick={() => addFileToChat(store, { path })}
                data-testid="file-add-to-chat"
              />
            )}
            {(isMarkdown || isSvg || isHtml) && content !== null && !content.binary && (
              <SegmentedControl
                label={isSvg ? 'SVG view' : isHtml ? 'HTML view' : 'Markdown view'}
                className="og-fileview__markdown"
                value={mode === 'preview' ? 'preview' : mode === 'view' ? 'source' : ('' as 'preview' | 'source')}
                onChange={(value) => setMode(value === 'preview' ? 'preview' : 'view')}
                options={[
                  { value: 'preview', label: 'Preview' },
                  { value: 'source', label: 'Source' },
                ]}
              />
            )}
            {!rev && content !== null && !content.binary && (
              <select
                className="og-input og-fileview__encoding"
                aria-label="Encoding"
                data-testid="file-encoding"
                value={encoding}
                onChange={(event) => void changeEncoding(event.target.value as TextEncoding)}
              >
                {ENCODINGS.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            )}
            <DiffToolbar
              path={path}
              rev={rev}
              editing={editingNow || imageUrl !== null || (content !== null && !canEdit) || (isRasterImage && content === null)}
              diffControls={false}
              onEdit={canEdit ? () => setMode('edit') : undefined}
              onOpen={(view) => store.getState().openView(view)}
            />
          </>
        }
      >
        {externalChange && (
          <div className="og-hint og-fileview__external" role="status" data-testid="file-external-change">
            <span>
              {externalChange.kind === 'deleted'
                ? `"${path}" was removed on disk while you have unsaved edits.`
                : `"${path}" changed on disk while you have unsaved edits.`}
            </span>
            <div className="og-fileview__external-actions">
              <Button size="sm" icon={RefreshCw} onClick={reloadFromDisk} data-testid="file-reload-disk">
                {externalChange.kind === 'deleted' ? 'Close content' : 'Reload'}
              </Button>
              <IconButton icon={X} label="Dismiss" size="sm" onClick={() => setExternalChange(null)} />
            </div>
          </div>
        )}
        {findOpen && content !== null && !content.binary && (
          <FileFindBar
            inputRef={findInputRef}
            replaceInputRef={replaceInputRef}
            query={findQuery}
            onQueryChange={setFindQuery}
            replacement={replaceText}
            onReplacementChange={setReplaceText}
            caseSensitive={caseSensitive}
            onToggleCase={() => setCaseSensitive((v) => !v)}
            wholeWord={wholeWord}
            onToggleWord={() => setWholeWord((v) => !v)}
            regex={regex}
            onToggleRegex={() => setRegex((v) => !v)}
            regexError={findResult.error}
            matchCount={matches.length}
            activeIndex={clampedActiveIndex}
            replaceOpen={replaceOpen}
            canReplace={editingNow}
            onToggleReplace={() => setReplaceOpen((v) => !v)}
            onStep={stepMatch}
            onReplaceOne={handleReplaceOne}
            onReplaceAll={handleReplaceAll}
            onClose={closeFind}
          />
        )}
        {gotoOpen && content !== null && !content.binary && (
          <FileGotoBar
            inputRef={gotoInputRef}
            value={gotoInput}
            lineCount={searchLines.length}
            invalid={gotoInvalid}
            onChange={(value) => {
              setGotoInput(value)
              if (gotoInvalid) setGotoInvalid(false)
            }}
            onSubmit={submitGoto}
            onClose={closeGoto}
          />
        )}
        {body}
        {content?.truncated && <div className="og-hint og-fileview__truncated">Only the first part of this large file is shown.</div>}
      </ViewFrame>
    </div>
  )
}
