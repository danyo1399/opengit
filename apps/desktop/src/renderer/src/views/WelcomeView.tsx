import { useRef, useState, type ReactNode } from 'react'
import { BotMessageSquare, Database, Download, FolderGit2, FolderPlus, Layers, Ellipsis, Star } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import type { RecentRepo } from '@shared/types'
import { resolveRepoDisplayName } from '@shared/settings'
import { api } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import { useBots } from '@renderer/state/botStore'
import { cloneRepository, initRepository, openRepository, openRepositoryContextMenu } from '@renderer/state/actions'
import { createWorkspaceDialog } from '@renderer/state/actions/workspaces'
import { confirm } from '@renderer/ui/confirm'
import { openContextMenu, type MenuItem } from '@renderer/state/uiStore'
import { IconButton } from '@renderer/ui/Button'
import { BotsPane } from '@renderer/components/bots/BotsPane'
import { clampPanelWidth, readPanelWidths, Resizer, savePanelWidths } from '@renderer/views/RepoView'
import { countLabel } from '@renderer/util/format'
import { cx } from '@renderer/util/cx'
import { AppLogo } from '@renderer/shell/TabBar'

async function removeWorkspace(id: string): Promise<void> {
  const confirmed = await confirm({
    title: 'Remove this workspace?',
    description: 'The repositories stay on disk; only the grouping is removed.',
    confirmLabel: 'Remove workspace',
    danger: true,
  })
  if (confirmed) {
    await api.app.deleteWorkspace(id)
    await useApp.getState().refreshWorkspaces()
  }
}

function ActionCard({
  icon: Icon,
  title,
  description,
  onClick,
  active,
  testId,
}: {
  icon: LucideIcon
  title: string
  description: string
  onClick: () => void
  active?: boolean
  testId?: string
}) {
  return (
    <button
      type="button"
      className={cx('og-welcome__card', active && 'og-welcome__card--active')}
      aria-pressed={active}
      data-testid={testId}
      onClick={onClick}
    >
      <Icon className="og-welcome__card-icon" aria-hidden />
      <span className="og-welcome__card-title">{title}</span>
      <span className="og-welcome__card-text">{description}</span>
    </button>
  )
}

function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="og-welcome__section">
      <div className="og-welcome__section-head">
        <h2>{title}</h2>
        {action}
      </div>
      {children}
    </section>
  )
}

/**
 * A repository of the lists: opened by a click, with its menu on a right-click, and a star that
 * adds it to the favorites or takes it out of them.
 */
function RepoRow({ repo, extraItems = [] }: { repo: RecentRepo; extraItems?: MenuItem[] }) {
  const favorites = useApp((state) => state.favorites)
  const repoAliases = useApp((state) => state.settings.repoAliases)
  const repoCommonDirs = useApp((state) => state.repoCommonDirs)
  const toggleFavorite = useApp((state) => state.toggleFavorite)
  const openRepo = useApp((state) => state.openRepo)
  const favorite = favorites.some((item) => item.path === repo.path)
  const displayName = resolveRepoDisplayName(repoAliases, {
    repoPath: repo.path,
    commonDirs: repoCommonDirs,
    fallbackName: repo.name,
  })
  return (
    <li className="og-recent-item" data-repo={repo.path}>
      <button
        type="button"
        className="og-recent"
        data-tip={repo.path}
        onClick={() => void openRepo(repo.path)}
        onDoubleClick={() => void openRepo(repo.path)}
        onContextMenu={(event) =>
          void openRepositoryContextMenu(
            event,
            { repoPath: repo.path, fallbackName: repo.name },
            {
              includeOpen: true,
              extraItems: [
                { label: favorite ? 'Remove from favorites' : 'Add to favorites', onSelect: () => void toggleFavorite(repo) },
                ...extraItems,
              ],
            },
          )
        }
      >
        <FolderGit2 className="og-recent__icon" aria-hidden />
        <span className="og-recent__text">
          <span className="og-recent__name">{displayName}</span>
          <span className="og-recent__path">{repo.path}</span>
        </span>
        <Ellipsis className="og-recent__more" aria-hidden />
      </button>
      <IconButton
        icon={Star}
        label={favorite ? `Remove ${displayName} from favorites` : `Add ${displayName} to favorites`}
        size="sm"
        className={cx('og-recent__star', favorite && 'og-recent__star--on')}
        aria-pressed={favorite}
        onClick={() => void toggleFavorite(repo)}
      />
    </li>
  )
}

/** The screen shown when no repository tab is active. */
export function WelcomeView() {
  const recents = useApp((state) => state.recentRepos)
  const workspaces = useApp((state) => state.workspaces)
  const favorites = useApp((state) => state.favorites)
  const botsOpen = useBots((state) => state.paneOpen)
  const { openWorkspace, refreshRecents } = useApp.getState()
  const shellRef = useRef<HTMLDivElement>(null)
  const [botsWidth, setBotsWidth] = useState(() => readPanelWidths().bots)

  const resizeBots = (delta: number) => {
    setBotsWidth((current) => {
      const container = shellRef.current?.clientWidth
      const max = container ? Math.min(1050, container - 280) : 1050
      const next = clampPanelWidth('bots', current + delta, max)
      savePanelWidths({ ...readPanelWidths(), bots: next })
      return next
    })
  }

  return (
    <div className="og-welcome-shell" ref={shellRef}>
      <div className="og-welcome" data-testid="welcome-view">
        <div className="og-welcome__scroll">
          <header className="og-welcome__brand">
            <AppLogo size={56} />
            <h1>Welcome to opengit</h1>
            <p>Open a repository to see its history, or start from one of these.</p>
          </header>

          <div className="og-welcome__actions">
            <ActionCard icon={FolderGit2} title="Open a repository" description="Browse for a folder that already is a repository" onClick={() => void openRepository()} />
            <ActionCard icon={Download} title="Clone a repository" description="Copy a remote repository to this computer" onClick={() => void cloneRepository()} />
            <ActionCard icon={FolderPlus} title="Create a repository" description="Start a new repository in a folder" onClick={() => void initRepository()} />
            <ActionCard
              icon={BotMessageSquare}
              title="Bots"
              description="Chat with persistent AI assistants for this profile"
              active={botsOpen}
              testId="welcome-bots"
              onClick={() => useBots.getState().togglePane()}
            />
            <ActionCard
              icon={Database}
              title="Database"
              description="Query, edit, and maintain local SQLite databases"
              testId="welcome-database"
              onClick={() => useApp.getState().showDatabase()}
            />
          </div>

        {favorites.length > 0 && (
          <Section title="Favorites">
            <ul className="og-welcome__list">
              {favorites.map((repo) => (
                <RepoRow key={repo.path} repo={repo} />
              ))}
            </ul>
          </Section>
        )}

        <Section title="Recent repositories">
          {recents.length === 0 ? (
            <p className="og-muted">Repositories you open will be listed here.</p>
          ) : (
            <ul className="og-welcome__list">
              {recents.map((repo) => (
                <RepoRow
                  key={repo.path}
                  repo={repo}
                  extraItems={[
                    { label: 'Remove from this list', onSelect: () => void api.app.removeRecentRepo(repo.path).then(() => refreshRecents()) },
                  ]}
                />
              ))}
            </ul>
          )}
        </Section>

        <Section
          title="Workspaces"
          action={
            <button type="button" className="og-btn og-btn--ghost og-btn--sm" onClick={() => void createWorkspaceDialog()}>
              New workspace
            </button>
          }
        >
          {workspaces.length === 0 ? (
            <p className="og-muted">
              Group repositories you work on together, and open them all at once.{' '}
              <button type="button" className="og-link" onClick={() => void createWorkspaceDialog()}>
                Create a workspace
              </button>
            </p>
          ) : (
            <ul className="og-welcome__list">
              {workspaces.map((workspace) => (
                <li key={workspace.id}>
                  <button
                    type="button"
                    className="og-recent"
                    onClick={() => void openWorkspace(workspace)}
                    onContextMenu={(event) => {
                      event.preventDefault()
                      openContextMenu(event, [
                        { label: 'Open workspace', onSelect: () => void openWorkspace(workspace) },
                        { label: 'Remove workspace', danger: true, onSelect: () => void removeWorkspace(workspace.id) },
                      ])
                    }}
                  >
                    <Layers className={cx('og-recent__icon', 'og-faint')} aria-hidden />
                    <span className="og-recent__text">
                      <span className="og-recent__name">{workspace.name}</span>
                      <span className="og-recent__path">{countLabel(workspace.repoPaths.length, 'repository', 'repositories')}</span>
                    </span>
                    <Ellipsis className="og-recent__more" aria-hidden />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Section>
        </div>
      </div>
      {botsOpen && (
        <>
          <Resizer side="right" label="Resize bots panel" testId="bots-resizer" onResize={resizeBots} />
          <div className="og-welcome-shell__pane" style={{ width: botsWidth }} data-testid="bots-panel">
            <BotsPane onClose={() => useBots.getState().togglePane(false)} />
          </div>
        </>
      )}
    </div>
  )
}
