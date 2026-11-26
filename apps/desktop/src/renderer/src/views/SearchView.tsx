import { useEffect, useState } from 'react'
import type { TextSearchMatch } from '@opengit/core'
import { Search } from 'lucide-react'
import { api, errorMessage } from '@renderer/api/client'
import { useRepo, useRepoStore, type CenterView } from '@renderer/state/repoStore'
import { Button } from '@renderer/ui/Button'
import { Checkbox, TextField } from '@renderer/ui/Field'
import { EmptyState } from '@renderer/ui/Misc'
import { ViewFrame } from './RepoView'

type SearchQuery = Extract<CenterView, { kind: 'search' }>

/** Search the text of tracked files in the working tree. */
export function SearchView({ query }: { query: SearchQuery }) {
  const store = useRepoStore()
  const repoPath = useRepo((state) => state.path)
  const [text, setText] = useState(query.text)
  const [caseSensitive, setCaseSensitive] = useState(query.caseSensitive)
  const [wholeWord, setWholeWord] = useState(query.wholeWord)
  const [regex, setRegex] = useState(query.regex)
  const [matches, setMatches] = useState<TextSearchMatch[] | null>(null)
  const [error, setError] = useState('')

  const search = async (options: { text: string; caseSensitive: boolean; wholeWord: boolean; regex: boolean }) => {
    if (!options.text.trim()) return
    setMatches(null)
    setError('')
    try {
      setMatches(await api.git.searchCode(repoPath, options))
    } catch (cause) {
      setError(errorMessage(cause))
      setMatches(null)
    }
  }

  // Run the search the view was opened with.
  useEffect(() => {
    if (query.text.trim()) void search(query)
    // Only the query the view was opened with; later searches come from the button.
  }, [repoPath, query])

  const byFile = new Map<string, TextSearchMatch[]>()
  for (const match of matches ?? []) byFile.set(match.path, [...(byFile.get(match.path) ?? []), match])

  return (
    <ViewFrame
      className="og-searchview"
      title="Search file contents"
      onBack={() => store.getState().closeView()}
      actions={
        <Button variant="primary" size="sm" disabled={!text.trim()} onClick={() => void search({ text, caseSensitive, wholeWord, regex })} data-testid="run-search">
          <Search className="og-btn__icon" aria-hidden />
          Search
        </Button>
      }
    >
      <form
        className="og-searchview__form"
        onSubmit={(event) => {
          event.preventDefault()
          void search({ text, caseSensitive, wholeWord, regex })
        }}
      >
        <TextField
          autoFocus
          mono
          value={text}
          placeholder="Text to find in the working tree"
          aria-label="Search text"
          onChange={(event) => setText(event.target.value)}
        />
        <div className="og-searchview__options">
          <Checkbox label="Match case" checked={caseSensitive} onChange={setCaseSensitive} />
          <Checkbox label="Whole word" checked={wholeWord} onChange={setWholeWord} />
          <Checkbox label="Regular expression" checked={regex} onChange={setRegex} />
        </div>
      </form>
      <div className="og-searchview__results">
        {error && <EmptyState title="Search failed">{error}</EmptyState>}
        {!error && matches === null && text.trim() && <EmptyState title="Searching…" />}
        {matches && matches.length === 0 && <EmptyState title="No matches">Nothing in the working tree matches "{text.trim()}".</EmptyState>}
        {matches &&
          [...byFile].map(([file, fileMatches]) => (
            <div key={file} className="og-searchview__file">
              <div className="og-searchview__path mono">{file}</div>
              {fileMatches.map((match) => (
                <button
                  type="button"
                  key={`${match.path}:${match.line}`}
                  className="og-row og-searchview__match"
                  onClick={() => store.getState().openView({ kind: 'file', path: match.path, line: match.line - 1 })}
                >
                  <span className="og-searchview__line">{match.line}</span>
                  <span className="mono selectable og-truncate">{match.text.trim()}</span>
                </button>
              ))}
            </div>
          ))}
      </div>
    </ViewFrame>
  )
}
