import { useEffect, useMemo, useRef, useState } from 'react'
import type { FileContent, TextEncoding } from '@opengit/core'
import { Save } from 'lucide-react'
import { api, errorMessage } from '@renderer/api/client'
import { languageForPath } from '@renderer/components/diff/highlight'
import { beginEditing, saveFile } from '@renderer/state/actions'
import { useApp } from '@renderer/state/appStore'
import { useUi } from '@renderer/state/uiStore'
import { useRepo, useRepoStore } from '@renderer/state/repoStore'
import { joinPath } from '@renderer/util/paths'
import { fileTextOf } from '@renderer/util/fileText'
import { shortSha } from '@renderer/util/format'
import { Button } from '@renderer/ui/Button'
import { EmptyState } from '@renderer/ui/Misc'
import { prompt } from '@renderer/ui/prompt'
import { ViewFrame } from './RepoView'
import { DiffToolbar } from './DiffPage'
import { CodeEditor } from '@renderer/components/code/CodeEditor'
import { CodeView, splitLines } from '@renderer/components/code/CodeView'
import { isMarkdownPath, MarkdownView } from '@renderer/components/code/MarkdownView'
import { SegmentedControl } from '@renderer/ui/Misc'

/** Files larger than this are shown, but edited in an editor of the user's own. */
const EDIT_MAX_LINES = 20_000
const EDIT_MAX_BYTES = 2 * 1024 * 1024

/** A file's text as the editor and the preview hold it: LF, and no byte-order mark. */
const editorText = (text: string): string => text.replace(/^\ufeff/, '').replace(/\r\n|\r/g, '\n')

/** The encodings a file is shown in and saved in, by their names. */
const ENCODINGS: readonly (readonly [TextEncoding, string])[] = [
  ['utf-8', 'UTF-8'],
  ['utf-8-bom', 'UTF-8 with BOM'],
  ['utf-16le', 'UTF-16 LE'],
  ['utf-16be', 'UTF-16 BE'],
  ['windows-1252', 'Windows-1252'],
]

/** A file as it is in the working tree or at a commit. A file of the working tree can be edited in place. */
export function FileView({ path, rev, line, editing }: { path: string; rev?: string; line?: number; editing?: boolean }) {
  const store = useRepoStore()
  const repoPath = useRepo((state) => state.path)
  const draft = useRepo((state) => (rev ? undefined : state.drafts[path]))
  const [content, setContent] = useState<FileContent | null>(null)
  // The file as of now, for the keyboard's save: its handler was made while the file might still be loading.
  const contentNow = useRef(content)
  contentNow.current = content
  const [missing, setMissing] = useState(false)
  const [error, setError] = useState('')
  // A Markdown file opens rendered; its text is a switch away, and editing starts from the text.
  const [mode, setMode] = useState<'view' | 'edit' | 'preview'>(editing ? 'edit' : isMarkdownPath(path) ? 'preview' : 'view')
  // The encoding shown and saved, once the file's own is not the one wanted.
  const [chosenEncoding, setChosenEncoding] = useState<TextEncoding | null>(null)
  const encoding: TextEncoding = chosenEncoding ?? content?.encoding ?? 'utf-8'
  const platform = useApp((state) => state.info?.platform)

  useEffect(() => {
    let cancelled = false
    setContent(null)
    setMissing(false)
    setError('')
    setChosenEncoding(null)
    const load = rev ? api.git.fileContent(repoPath, rev, path) : api.app.readTextFile(joinPath(repoPath, path))
    void load.then(
      (result) => {
        if (cancelled) return
        if (result) setContent(result)
        else setMissing(true)
      },
      (cause: unknown) => {
        if (!cancelled) setError(errorMessage(cause))
      },
    )
    return () => {
      cancelled = true
    }
  }, [repoPath, path, rev])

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

  // Cmd/Ctrl+S saves, as in an editor. While there are unsaved edits, Escape leaves the way the
  // Close button does, asking about them. It is taken here first, so that the app's own Escape
  // does not simply go back.
  useEffect(() => {
    if (!editingNow) return
    const onKey = (event: KeyboardEvent) => {
      // A dialog or a menu handles the keys while it is open.
      if (useUi.getState().dialog || useUi.getState().menu) return
      if (event.key === 'Escape' && store.getState().drafts[path]) {
        event.preventDefault()
        event.stopImmediatePropagation()
        void leave()
        return
      }
      if (event.key.toLowerCase() !== 's' || event.altKey || event.shiftKey) return
      const command = platform === 'darwin' ? event.metaKey : event.ctrlKey
      if (!command) return
      event.preventDefault()
      void save()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editingNow, path, platform])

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

  let body
  if (error) {
    body = <EmptyState title="The file could not be read">{error}</EmptyState>
  } else if (missing) {
    body = <EmptyState title="File not found">"{path}" does not exist {rev ? `in ${shortSha(rev)}` : 'in the working tree'}.</EmptyState>
  } else if (!content) {
    body = <EmptyState title="Loading…" />
  } else if (editingNow && editProblem) {
    body = <EmptyState title="This file cannot be edited here">{editProblem} Use an editor of your own, from "Open in editor".</EmptyState>
  } else if (editingNow) {
    body = (
      <CodeEditor
        value={draft?.text ?? editorText(content.content)}
        onChange={(text) =>
          store.getState().editFile(path, {
            text,
            base: draft?.base ?? content.content,
            encoding: draft?.encoding ?? encoding,
            readAs: draft?.readAs ?? content.encoding ?? 'utf-8',
          })
        }
        language={language}
        autoFocus
      />
    )
  } else if (content.binary) {
    body = <EmptyState title="Binary file">This file is not shown as text.</EmptyState>
  } else {
    body = (
      <>
        {draft && (
          <div className="og-hint og-fileview__unsaved" data-testid="file-unsaved-note">
            This file has changes that are not saved yet.
            <Button size="sm" onClick={() => setMode('edit')} data-testid="continue-editing">
              Continue editing
            </Button>
          </div>
        )}
        {mode === 'preview' ? (
          <MarkdownView
            // Edits not saved yet are shown as they stand, so the rendering can be read before saving.
            source={draft?.text ?? editorText(content.content)}
            path={path}
            repoPath={repoPath}
            onOpenFile={(file) => store.getState().openView({ kind: 'file', path: file, rev })}
          />
        ) : (
          <CodeView lines={lines} language={language} focusLine={line} />
        )}
      </>
    )
  }

  return (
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
            <Button size="sm" icon={Save} onClick={() => void save()} disabled={!draft} data-testid="file-save">
              Save
            </Button>
          )}
          {isMarkdownPath(path) && !editingNow && content !== null && !content.binary && (
            <SegmentedControl
              label="Markdown view"
              className="og-fileview__markdown"
              value={mode === 'preview' ? 'preview' : 'source'}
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
            editing={editingNow || (content !== null && !canEdit)}
            diffControls={false}
            onEdit={canEdit ? () => setMode('edit') : undefined}
            onOpen={(view) => store.getState().openView(view)}
          />
        </>
      }
    >
      {body}
      {content?.truncated && <div className="og-hint og-fileview__truncated">Only the first part of this large file is shown.</div>}
    </ViewFrame>
  )
}
