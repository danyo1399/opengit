import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Archive, GitFork, Lock, RefreshCw, Search } from 'lucide-react'
import type { GitHubRepository } from '@shared/types'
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

/** The repositories listed per account, and the forks per repository, kept while the app runs so that a dialog opens again at once. */
const listed = new Map<string, GitHubRepository[]>()

type Source = 'mine' | 'forks'

interface PickerAccount {
  id: string
  provider: 'github' | 'azure'
  target: string
  login: string
  label: string
  hostLabel: string
}

/**
 * The repositories of the GitHub and Azure DevOps accounts signed in to, to
 * pick one to clone or add as a remote: picking one hands its address on,
 * double-clicking one submits the dialog. With `forksOf`, a repository's path,
 * the forks of its GitHub repository can be listed instead.
 */
export function RepositoryPicker({
  url,
  onPick,
  onSubmit,
  forksOf,
  signInHint = 'Sign in to GitHub to choose from your repositories, or connect Azure DevOps, or paste a URL below.',
}: {
  url: string
  onPick: (url: string, repo: GitHubRepository) => void
  onSubmit: () => void
  forksOf?: string
  signInHint?: string
}) {
  const [source, setSource] = useState<Source>(forksOf ? 'forks' : 'mine')
  const [accounts, setAccounts] = useState<PickerAccount[] | null>(null)
  const [accountId, setAccountId] = useState('')
  const [repositories, setRepositories] = useState<GitHubRepository[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [protocol, setProtocol] = useState<CloneProtocol>(savedCloneProtocol)
  const [highlight, setHighlight] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let live = true
    Promise.all([api.github.hosts().catch(() => []), api.azure.organizations().catch(() => [])])
      .then(([ghHosts, azOrgs]) => {
        if (!live) return
        const found: PickerAccount[] = [
          ...ghHosts.flatMap((item) =>
            item.login
              ? [
                  {
                    id: `github:${item.host}`,
                    provider: 'github' as const,
                    target: item.host,
                    login: item.login,
                    label: `${item.login} · ${item.host}`,
                    hostLabel: item.host,
                  },
                ]
              : [],
          ),
          ...azOrgs.map((item) => ({
            id: `azure:${item.organization}`,
            provider: 'azure' as const,
            target: item.organization,
            login: item.login,
            label: `${item.login} · dev.azure.com/${item.name}`,
            hostLabel: `dev.azure.com/${item.name}`,
          })),
        ]
        setAccounts(found)
        setAccountId((current) => (found.some((item) => item.id === current) ? current : (found[0]?.id ?? '')))
      })
      .catch(() => live && setAccounts([]))
    return () => {
      live = false
    }
  }, [])

  const activeAccount = accounts?.find((item) => item.id === accountId) ?? accounts?.[0] ?? null

  const load = (account: PickerAccount, fresh: boolean): (() => void) => {
    let live = true
    const key = source === 'forks' && forksOf ? `forks:${forksOf}` : account.id
    const cached = listed.get(key)
    if (cached && !fresh) {
      setRepositories(cached)
      setError('')
      return () => undefined
    }
    setLoading(true)
    setError('')
    if (!cached) setRepositories(null)
    ;(source === 'forks' && forksOf
      ? api.github.listForks(forksOf)
      : account.provider === 'azure'
        ? api.azure.listRepositories(account.target)
        : api.github.listRepositories(account.target)
    )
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

  useEffect(() => (activeAccount ? load(activeAccount, false) : undefined), [activeAccount?.id, source])

  const shown = useMemo(() => filterRepositories(repositories ?? [], query), [repositories, query])
  const selected = (repositories ?? []).find((repo) => repo.httpsUrl === url.trim() || repo.sshUrl === url.trim())

  useEffect(() => setHighlight(0), [query, accountId, source])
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

  if (accounts === null) {
    return (
      <div className="og-repo-picker__state">
        <Spinner /> Looking for accounts…
      </div>
    )
  }

  if (accounts.length === 0) {
    const openPreferences = (section: 'github' | 'azure') => {
      useUi.getState().closeDialog(null)
      useApp.getState().showPreferences(section)
    }
    return (
      <Banner
        actions={
          <div style={{ display: 'flex', gap: 6 }}>
            <Button size="sm" onClick={() => openPreferences('github')}>
              GitHub…
            </Button>
            {!forksOf && (
              <Button size="sm" onClick={() => openPreferences('azure')}>
                Azure DevOps…
              </Button>
            )}
          </div>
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
        {accounts.length > 1 && source === 'mine' && activeAccount && (
          <Select
            aria-label="Account"
            className="og-repo-picker__account"
            value={activeAccount.id}
            options={accounts.map((item) => ({ value: item.id, label: item.label }))}
            onChange={(event) => setAccountId(event.target.value)}
          />
        )}
        <div className="og-repo-picker__search">
          <Search className="og-repo-picker__search-icon" aria-hidden />
          <input
            className="og-input"
            placeholder={
              source === 'forks'
                ? 'Search forks'
                : accounts.length > 1 || !activeAccount
                  ? 'Search repositories'
                  : `Search ${activeAccount.login}'s repositories on ${activeAccount.hostLabel}`
            }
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
        <button
          type="button"
          className="og-icon-btn"
          data-tip="List again"
          aria-label="List repositories again"
          disabled={loading || !activeAccount}
          onClick={() => activeAccount && load(activeAccount, true)}
        >
          <RefreshCw className={cx('og-btn__icon', loading && 'og-repo-picker__spin')} aria-hidden />
        </button>
      </div>

      <div className="og-repo-picker__list" ref={listRef} role="listbox" aria-label="Repositories">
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
