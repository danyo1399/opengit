/**
 * Reusable prompt library management UI in Preferences › Prompts.
 */
import { useEffect, useMemo, useState } from 'react'
import { Plus } from 'lucide-react'
import { normalizePromptRepoKey, type PromptEntry } from '@shared/prompts'
import { resolveRepoDisplayName } from '@shared/settings'
import { useApp } from '@renderer/state/appStore'
import { deletePromptWithConfirm, openPromptDialog } from '@renderer/state/actions/prompts'
import { usePrompts } from '@renderer/state/promptsStore'
import { Button } from '@renderer/ui/Button'
import { Select } from '@renderer/ui/Field'
import { baseName } from '@renderer/util/format'

interface RepoOption {
  commonDir: string
  label: string
}

function repoLabelFromCommonDir(
  commonDir: string,
  repoAliases: Readonly<Record<string, string>>,
  repoCommonDirs: Readonly<Record<string, string>>,
  knownRepos: readonly { path: string; name: string }[],
): string {
  const normalized = normalizePromptRepoKey(commonDir)
  const matched = knownRepos.find((repo) => repoCommonDirs[normalizePromptRepoKey(repo.path)] === normalized)
  if (matched) {
    return resolveRepoDisplayName(repoAliases, {
      repoPath: matched.path,
      commonDir: normalized,
      commonDirs: repoCommonDirs,
      fallbackName: matched.name,
    })
  }
  const directAlias = repoAliases[normalized]?.trim()
  if (directAlias) return directAlias
  const trimmed = normalized.replace(/\/+$/, '')
  const fallbackPath = trimmed.endsWith('/.git') ? trimmed.slice(0, -'/.git'.length) : trimmed
  return baseName(fallbackPath) || normalized
}

function PromptRow({
  entry,
  onEdit,
  onDelete,
}: {
  entry: PromptEntry
  onEdit: (entry: PromptEntry) => void
  onDelete: (entry: PromptEntry) => void
}) {
  return (
    <div
      className="og-prompt-row"
      data-testid="prompt-row"
      data-prompt-scope={entry.scope}
      data-prompt-id={entry.id}
    >
      <div className="og-prompt-row__main">
        <div className="og-prompt-row__label">{entry.label}</div>
        <div className="og-prompt-row__preview">{entry.body}</div>
      </div>
      <div className="og-prompt-row__actions">
        <Button size="sm" onClick={() => onEdit(entry)}>
          Edit…
        </Button>
        <Button size="sm" variant="danger" onClick={() => onDelete(entry)}>
          Delete
        </Button>
      </div>
    </div>
  )
}

export function PromptsPreferences({
  repoCommonDir,
}: {
  repoPath?: string
  repoCommonDir?: string
}) {
  const tabs = useApp((state) => state.tabs)
  const recentRepos = useApp((state) => state.recentRepos)
  const favorites = useApp((state) => state.favorites)
  const repoAliases = useApp((state) => state.settings.repoAliases)
  const repoCommonDirs = useApp((state) => state.repoCommonDirs)
  const profilePrompts = usePrompts((state) => state.profile)
  const repositories = usePrompts((state) => state.repositories)

  useEffect(() => {
    void usePrompts.getState().hydrate()
  }, [])

  const repoOptions = useMemo<RepoOption[]>(() => {
    const options: RepoOption[] = []
    const seen = new Set<string>()
    const knownRepos = [...favorites, ...recentRepos]

    for (const tab of tabs) {
      if (tab.kind !== 'repo') continue
      const key = normalizePromptRepoKey(tab.commonDir)
      if (seen.has(key)) continue
      seen.add(key)
      options.push({
        commonDir: key,
        label: resolveRepoDisplayName(repoAliases, {
          repoPath: tab.repoPath,
          commonDir: tab.commonDir,
          commonDirs: repoCommonDirs,
          fallbackName: tab.name,
        }),
      })
    }

    for (const rawKey of Object.keys(repositories)) {
      const key = normalizePromptRepoKey(rawKey)
      if (seen.has(key)) continue
      seen.add(key)
      options.push({
        commonDir: key,
        label: repoLabelFromCommonDir(key, repoAliases, repoCommonDirs, knownRepos),
      })
    }

    return options
  }, [tabs, favorites, recentRepos, repoAliases, repoCommonDirs, repositories])

  const normalizedInitialRepo = repoCommonDir ? normalizePromptRepoKey(repoCommonDir) : ''
  const [selectedCommonDir, setSelectedCommonDir] = useState(normalizedInitialRepo)

  useEffect(() => {
    if (normalizedInitialRepo) setSelectedCommonDir(normalizedInitialRepo)
  }, [normalizedInitialRepo])

  const activeCommonDir =
    (selectedCommonDir && repoOptions.some((opt) => opt.commonDir === selectedCommonDir)
      ? selectedCommonDir
      : repoOptions[0]?.commonDir) ?? ''
  const activeRepoOption = repoOptions.find((opt) => opt.commonDir === activeCommonDir) ?? null
  const repoPrompts = activeCommonDir ? (repositories[activeCommonDir] ?? []) : []

  const openEdit = (entry: PromptEntry) => {
    const entryCommonDir = entry.repoCommonDir ?? (activeCommonDir || null)
    const entryRepoOption = entryCommonDir
      ? repoOptions.find((opt) => opt.commonDir === normalizePromptRepoKey(entryCommonDir)) ?? null
      : null
    void openPromptDialog({
      mode: 'edit',
      prompt: entry,
      repoCommonDir: entryCommonDir,
      repoName: entryRepoOption?.label ?? null,
    })
  }

  return (
    <div className="og-pref__page" data-testid="preferences-prompts">
      <h1>Prompts</h1>
      <p className="og-muted">
        Reusable prompts you can insert from the right-click context menu in Agent Chat, terminals, and other text fields.
        Stored in this profile&apos;s data directory — never written into a repository working tree.
      </p>

      <section className="og-pref__group" data-testid="prompts-repo-section">
        <h2>Repository prompts</h2>
        <p className="og-hint">
          Shared across all worktrees of the selected repository within this profile.
        </p>
        {repoOptions.length > 0 ? (
          <>
            <div className="og-prompts-header">
              {repoOptions.length > 1 ? (
                <Select
                  aria-label="Repository"
                  data-testid="prompts-repo-select"
                  value={activeCommonDir}
                  onChange={(event) => setSelectedCommonDir(event.target.value)}
                  options={repoOptions.map((opt) => ({ value: opt.commonDir, label: opt.label }))}
                />
              ) : (
                <div className="og-prompts-repo-name">{activeRepoOption?.label}</div>
              )}
              <Button
                size="sm"
                icon={Plus}
                data-testid="prompts-add-repo"
                onClick={() =>
                  void openPromptDialog({
                    mode: 'create',
                    defaultScope: 'repo',
                    repoCommonDir: activeCommonDir,
                    repoName: activeRepoOption?.label ?? null,
                  })
                }
              >
                New repository prompt…
              </Button>
            </div>
            {repoPrompts.length === 0 ? (
              <div className="og-prompts-empty og-muted">No prompts for this repository yet.</div>
            ) : (
              <div className="og-prompts-list">
                {repoPrompts.map((entry) => (
                  <PromptRow
                    key={entry.id}
                    entry={entry}
                    onEdit={openEdit}
                    onDelete={(item) => void deletePromptWithConfirm(item)}
                  />
                ))}
              </div>
            )}
          </>
        ) : (
          <div className="og-prompts-empty og-muted">
            Open a repository to create repository-scoped prompts shared across all of its worktrees.
          </div>
        )}
      </section>

      <section className="og-pref__group" data-testid="prompts-profile-section">
        <h2>Profile prompts</h2>
        <p className="og-hint">
          Available in every repository while this profile is active.
        </p>
        <div className="og-prompts-header">
          <div />
          <Button
            size="sm"
            icon={Plus}
            data-testid="prompts-add-profile"
            onClick={() =>
              void openPromptDialog({
                mode: 'create',
                defaultScope: 'profile',
                repoCommonDir: activeCommonDir || null,
                repoName: activeRepoOption?.label ?? null,
              })
            }
          >
            New profile prompt…
          </Button>
        </div>
        {profilePrompts.length === 0 ? (
          <div className="og-prompts-empty og-muted">No profile prompts yet.</div>
        ) : (
          <div className="og-prompts-list">
            {profilePrompts.map((entry) => (
              <PromptRow
                key={entry.id}
                entry={entry}
                onEdit={openEdit}
                onDelete={(item) => void deletePromptWithConfirm(item)}
              />
            ))}
          </div>
        )}
      </section>
    </div>
  )
}
