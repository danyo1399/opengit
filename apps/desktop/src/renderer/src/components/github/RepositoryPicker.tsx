import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Archive, GitFork, Lock, RefreshCw, Search } from 'lucide-react'
import type { GitHubHost, GitHubRepository } from '@shared/types'
import { api, errorMessage } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import { useUi } from '@renderer/state/uiStore'
import { Button } from '@renderer/ui/Button'
import { Select } from '@renderer/ui/Field'
import { Banner, SegmentedControl, Spinner } from '@renderer/ui/Misc'
import { cx } from '@renderer/util/cx'
import { relativeTime } from '@renderer/util/format'
import { cloneUrlOf, filterRepositories, saveCloneProtocol, savedCloneProtocol, type CloneProtocol } from '@renderer/util/repositories'
import './RepositoryPicker.css'

/** How many rows are drawn at once; a narrower search shows the rest. */
const SHOWN = 200

/** The repositories listed per host, and the forks per repository, kept while the app runs so that a dialog opens again at once. */
const listed = new Map<string, GitHubRepository[]>()

type Source = 'mine' | 'forks'

/**
 * The repositories of the GitHub accounts signed in to, to pick one to clone
 * or add as a remote: picking one hands its address on, double-clicking one
 * submits the dialog. With `forksOf`, a repository's path, the forks of its
 * GitHub repository can be listed instead.
 */
export function RepositoryPicker({
  url,
  onPick,
  onSubmit,
  forksOf,
  signInHint = 'Sign in to GitHub to choose from your repositories, or paste a URL below.',
}: {
  url: string
  onPick: (url: string, repo: GitHubRepository) => void
  onSubmit: () => void
  forksOf?: string
  signInHint?: string
}) {
  const [source, setSource] = useState<Source>(forksOf ? 'forks' : 'mine')
  const [hosts, setHosts] = useState<GitHubHost[] | null>(null)
  const [host, setHost] = useState('')
  const [repositories, setRepositories] = useState<GitHubRepository[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [protocol, setProtocol] = useState<CloneProtocol>(savedCloneProtocol)
  const [highlight, setHighlight] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)

  // The hosts with an account, in Preferences or through `gh`.
  useEffect(() => {
    let live = true
    api.github
      .hosts()
      .then((found) => {
        if (!live) return
        const signedIn = found.filter((item) => item.login)
        setHosts(signedIn)
        setHost((current) => current || signedIn[0]?.host || '')
      })
      .catch(() => live && setHosts([]))
    return () => {
      live = false
    }
  }, [])

  const load = (name: string, fresh: boolean): (() => void) => {
    let live = true
    const key = source === 'forks' && forksOf ? `forks:${forksOf}` : name
    const cached = listed.get(key)
    if (cached && !fresh) {
      setRepositories(cached)
      setError('')
      return () => undefined
    }
    setLoading(true)
    setError('')
    if (!cached) setRepositories(null)
    ;(source === 'forks' && forksOf ? api.github.listForks(forksOf) : api.github.listRepositories(name))
      .then((found) => {
        listed.set(key, found)
        if (live) setRepositories(found)
      })
      .catch((cause) => live && setError(errorMessage(cause)))
      .finally(() => live && setLoading(false))
    return () => {
      live = false
    }
  }

  useEffect(() => (host ? load(host, false) : undefined), [host, source])

  const shown = useMemo(() => filterRepositories(repositories ?? [], query), [repositories, query])
  const selected = (repositories ?? []).find((repo) => repo.httpsUrl === url.trim() || repo.sshUrl === url.trim())

  useEffect(() => setHighlight(0), [query, host, source])
  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${highlight}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [highlight])

  const pick = (repo: GitHubRepository): void => onPick(cloneUrlOf(repo, protocol), repo)

  const onSearchKey = (event: KeyboardEvent<HTMLInputElement>): void => {
    const last = Math.min(shown.length, SHOWN) - 1
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setHighlight((index) => Math.min(index + 1, last))
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setHighlight((index) => Math.max(index - 1, 0))
    } else if (event.key === 'Enter' && shown[highlight]) {
      // Enter picks the repository; a second Enter, once it is picked, clones it.
      if (selected === shown[highlight]) return
      event.preventDefault()
      event.stopPropagation()
      pick(shown[highlight])
    }
  }

  if (hosts === null) {
    return (
      <div className="og-repo-picker__state">
        <Spinner /> Looking for GitHub accounts…
      </div>
    )
  }

  if (hosts.length === 0) {
    return (
      <Banner
        actions={
          <Button
            size="sm"
            onClick={() => {
              useUi.getState().closeDialog(null)
              useApp.getState().showPreferences('github')
            }}
          >
            Sign in…
          </Button>
        }
      >
        {signInHint}
      </Banner>
    )
  }

  return (
    <div className="og-repo-picker" data-testid="github-repository-picker">
      <div className="og-repo-picker__bar">
        {forksOf && (
          <SegmentedControl
            label="List"
            value={source}
            options={[
              { value: 'forks', label: 'Forks' },
              { value: 'mine', label: 'Yours' },
            ]}
            onChange={setSource}
          />
        )}
        {hosts.length > 1 && source === 'mine' && (
          <Select
            aria-label="GitHub account"
            className="og-repo-picker__account"
            value={host}
            options={hosts.map((item) => ({ value: item.host, label: `${item.login} · ${item.host}` }))}
            onChange={(event) => setHost(event.target.value)}
          />
        )}
        <div className="og-repo-picker__search">
          <Search className="og-repo-picker__search-icon" aria-hidden />
          <input
            className="og-input"
            placeholder={source === 'forks' ? 'Search forks' : hosts.length > 1 ? 'Search repositories' : `Search ${hosts[0].login}'s repositories on ${hosts[0].host}`}
            aria-label="Search repositories"
            autoFocus={!url}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onSearchKey}
          />
        </div>
        <SegmentedControl
          label="Clone over"
          value={protocol}
          options={[
            { value: 'https', label: 'HTTPS' },
            { value: 'ssh', label: 'SSH' },
          ]}
          onChange={(next) => {
            setProtocol(next)
            saveCloneProtocol(next)
            if (selected) onPick(cloneUrlOf(selected, next), selected)
          }}
        />
        <button type="button" className="og-icon-btn" data-tip="List again" aria-label="List repositories again" disabled={loading} onClick={() => load(host, true)}>
          <RefreshCw className={cx('og-btn__icon', loading && 'og-repo-picker__spin')} aria-hidden />
        </button>
      </div>

      <div className="og-repo-picker__list" ref={listRef} role="listbox" aria-label="GitHub repositories">
        {error ? (
          <div className="og-repo-picker__state og-error-text" role="alert">
            {error}
          </div>
        ) : repositories === null ? (
          <div className="og-repo-picker__state">
            <Spinner /> Listing repositories…
          </div>
        ) : shown.length === 0 ? (
          <div className="og-repo-picker__state">{repositories.length === 0 ? (source === 'forks' ? 'The repository has no forks.' : 'This account has no repositories.') : 'No repository matches the search.'}</div>
        ) : (
          shown.slice(0, SHOWN).map((repo, index) => (
            <div
              key={repo.fullName}
              data-index={index}
              role="option"
              aria-label={[repo.fullName, repo.private && 'private', repo.fork && 'fork', repo.archived && 'archived'].filter(Boolean).join(', ')}
              aria-selected={repo === selected}
              title={repo.description || repo.fullName}
              className={cx('og-repo-picker__row', index === highlight && 'og-repo-picker__row--highlight', repo === selected && 'og-repo-picker__row--selected')}
              onMouseEnter={() => setHighlight(index)}
              onClick={() => pick(repo)}
              onDoubleClick={() => {
                pick(repo)
                // The address is set before the form reads it.
                setTimeout(onSubmit, 0)
              }}
            >
              <div className="og-repo-picker__name">
                <span className="og-repo-picker__full">
                  <span className="og-repo-picker__owner">{repo.owner}/</span>
                  <span className="og-repo-picker__repo">{repo.name}</span>
                </span>
                {repo.private && <Lock className="og-repo-picker__flag" aria-label="Private" />}
                {repo.fork && <GitFork className="og-repo-picker__flag" aria-label="Fork" />}
                {repo.archived && <Archive className="og-repo-picker__flag" aria-label="Archived" />}
              </div>
              {repo.description && <div className="og-repo-picker__description">{repo.description}</div>}
              {repo.pushedAt > 0 && <div className="og-repo-picker__time">{relativeTime(repo.pushedAt)}</div>}
            </div>
          ))
        )}
        {shown.length > SHOWN && <div className="og-repo-picker__state">{shown.length - SHOWN} more. Narrow the search to see them.</div>}
      </div>
    </div>
  )
}
