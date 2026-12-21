import { createElement } from 'react'
import type { StoreApi } from 'zustand'
import type { OpenTerminalOptions } from '@shared/api'
import { findRepoAlias, normalizeRepoAliasKey, repoAliasFor, setRepoAlias } from '@shared/settings'
import { ApiError, api, errorMessage } from '@renderer/api/client'
import { RepositoryPicker } from '@renderer/components/github/RepositoryPicker'
import { useApp, type Tab } from '@renderer/state/appStore'
import type { RepoState } from '@renderer/state/repoStore'
import { errorDetail, reportError, reportGitUnavailable } from '@renderer/state/run'
import { toast, useUi, type MenuItem } from '@renderer/state/uiStore'
import { prompt } from '@renderer/ui/prompt'
import { joinPath, lastSegment, repositoryName } from '@renderer/util/paths'
import { writeClipboardText } from '@renderer/util/clipboard'
import { toggleTerminal } from './terminal'

function ensureGitReady(action: string): boolean {
  const gitStatus = useApp.getState().info?.gitStatus
  if (gitStatus && gitStatus.status !== 'ok') {
    reportGitUnavailable(gitStatus, action)
    return false
  }
  return true
}

/** Pick a folder and open it as a repository. */
export async function openRepository(): Promise<void> {
  if (!ensureGitReady('open a repository')) return
  const dir = await api.app.pickDirectory({ title: 'Open a repository' })
  if (dir) await useApp.getState().openRepo(dir)
}

const CLONE_FOLDER_KEY = 'opengit.clone.folder'

/** The folder a clone goes into by default: the one the last clone used, else the user's home folder. */
function defaultCloneFolder(): string {
  try {
    const saved = localStorage.getItem(CLONE_FOLDER_KEY)
    if (saved) return saved
  } catch {
    // Fall back to the home folder.
  }
  return useApp.getState().info?.homeDir ?? ''
}

/** Remember the folder chosen, for the next clone. */
function saveCloneFolder(folder: string): void {
  try {
    localStorage.setItem(CLONE_FOLDER_KEY, folder)
  } catch {
    // Remembering it is a convenience only.
  }
}

/** Clone a remote repository and open it in a tab. */
/** Ask for a repository to clone; `url` is where the address starts, when a link brought one. */
export async function cloneRepository(url = ''): Promise<void> {
  if (!ensureGitReady('clone a repository')) return
  await prompt({
    title: 'Clone a repository',
    description: 'Choose one of your GitHub or Azure DevOps repositories, or paste a URL, and choose where to put it.',
    width: 'lg',
    body: (form) => createElement(RepositoryPicker, { url: String(form.values.url ?? ''), onPick: (picked) => form.setValue('url', picked), onSubmit: form.submit }),
    fields: [
      { name: 'url', type: 'text', label: 'URL', mono: true, autoFocus: Boolean(url), value: url, placeholder: 'https://github.com/user/repo.git', validate: (value) => (!value.trim() ? 'Enter the repository URL.' : undefined) },
      {
        name: 'folder',
        type: 'path',
        label: 'Destination folder',
        value: defaultCloneFolder(),
        pick: 'directory',
        pickTitle: 'Choose a folder to clone into',
        hint: 'A new folder for the clone is created inside this folder.',
      },
      { name: 'branch', type: 'text', label: 'Branch', placeholder: 'Optional: check out this branch' },
      { name: 'recursive', type: 'checkbox', label: 'Also clone submodules', value: false },
    ],
    submitLabel: 'Clone',
    validate: (values) => (String(values.url).trim() && String(values.folder).trim() ? undefined : 'Enter a URL and a destination.'),
    onSubmit: async (values) => {
      const url = String(values.url).trim()
      const folder = String(values.folder).trim()
      const dir = joinPath(folder, repositoryName(url))
      const branch = String(values.branch).trim()
      if (await api.repo.inspect(dir).catch(() => null)) throw new Error(`"${dir}" already contains a repository.`)
      saveCloneFolder(folder)

      // The clone runs after the dialog closes; its progress shows in a notification.
      setTimeout(() => void runClone(url, dir, { branch: branch || undefined, recursive: Boolean(values.recursive) }), 0)
    },
  })
}

async function runClone(url: string, dir: string, options: { branch?: string; recursive?: boolean }): Promise<void> {
  const notice = useUi.getState().pushToast({ kind: 'info', message: `Cloning ${repositoryName(url)}…`, sticky: true })
  const unsubscribe = window.opengit.on('git:progress', ({ repoPath, progress }) => {
    if (repoPath === dir) useUi.getState().updateToast(notice, { detail: progressSummary(progress.phase, progress.percent, progress.text) })
  })
  try {
    await api.repo.clone(url, dir, options)
    useUi.getState().updateToast(notice, { sticky: false, kind: 'success', message: `Cloned ${repositoryName(url)}`, detail: undefined })
    await useApp.getState().openRepo(dir)
  } catch (error) {
    if (error instanceof ApiError && error.kind === 'GitNotFoundError') {
      useUi.getState().updateToast(notice, {
        sticky: false,
        kind: 'error',
        message: 'Cloning failed: Git was not found',
        detail: 'Install Git or configure the Git executable path in Preferences › Git.',
      })
      void api.app.recheckGit().catch(() => undefined)
    } else {
      useUi.getState().updateToast(notice, {
        sticky: false,
        kind: 'error',
        message: 'Cloning failed',
        detail: errorDetail(error) ?? errorMessage(error),
      })
    }
  } finally {
    unsubscribe()
  }
}

/** One readable line for git's progress output, e.g. "Receiving objects 45%". */
export function progressSummary(phase: string, percent: number | null, text: string): string {
  if (phase && percent !== null) return `${phase} ${percent}%`
  return text || phase
}

/** Create a new repository in a folder the user picks. */
export async function initRepository(): Promise<void> {
  if (!ensureGitReady('create a repository')) return
  const dir = await api.app.pickDirectory({ title: 'Choose a folder for the new repository' })
  if (!dir) return
  const existing = await api.repo.inspect(dir).catch(() => null)
  if (existing) {
    await useApp.getState().openRepo(dir)
    return
  }
  try {
    await prompt({
      title: 'Create a repository',
      description: `A new Git repository is created in "${dir}".`,
      fields: [{ name: 'branch', type: 'text', label: 'Name of the first branch', value: 'main', autoFocus: true, validate: (value) => (!value.trim() ? 'Enter a branch name.' : undefined) }],
      submitLabel: 'Create repository',
      onSubmit: async (values) => {
        await api.repo.init(dir, { initialBranch: String(values.branch).trim() })
        await useApp.getState().openRepo(dir)
      },
    })
  } catch (error) {
    reportError(error, 'Creating the repository')
  }
}

/** Show the folder of a repository in the system's file manager. */
export function revealInFolder(repoPath: string): void {
  void api.app.showItemInFolder(repoPath)
}

/** What the toolbar button, the menu item and the shortcut do: show or hide the built-in panel, or open an external terminal instead. */
export function terminalCommand(store: StoreApi<RepoState>): void {
  if (useApp.getState().settings.terminalInApp) void toggleTerminal(store)
  else openInTerminal(store.getState().path)
}

/** Open a terminal emulator in the repository, with the user's preferred app unless told otherwise. */
export function openInTerminal(repoPath: string, terminalId?: string, options?: OpenTerminalOptions): void {
  void api.app
    .openTerminal(repoPath, terminalId ?? useApp.getState().settings.terminal, options)
    .catch((error: unknown) => toast('error', 'Could not open a terminal', errorDetail(error)))
}

/** Open the repository (or a file in it) in an installed editor or IDE. */
export function openInEditor(repoPath: string, editorId?: string, filePath?: string): void {
  void api.app
    .openInEditor(repoPath, filePath, editorId ?? useApp.getState().settings.editor)
    .catch((error: unknown) => toast('error', 'Could not open in editor', errorDetail(error)))
}

/** Copy text to the clipboard, confirming with a brief notification. */
export async function copyText(text: string, what: string): Promise<void> {
  await writeClipboardText(text)
  toast('success', `${what} copied`)
}

export interface RepoAliasTarget {
  repoPath: string
  commonDir?: string | null
  fallbackName?: string | null
}

async function resolveCommonDirForTarget(target: RepoAliasTarget): Promise<string | null> {
  if (target.commonDir) return normalizeRepoAliasKey(target.commonDir)
  const state = useApp.getState()
  const key = normalizeRepoAliasKey(target.repoPath)
  const openTab = state.tabs.find(
    (tab): tab is Extract<Tab, { kind: 'repo' }> => tab.kind === 'repo' && normalizeRepoAliasKey(tab.repoPath) === key,
  )
  if (openTab) return normalizeRepoAliasKey(openTab.commonDir)
  for (const [storePath, store] of Object.entries(state.repoStores)) {
    if (normalizeRepoAliasKey(storePath) === key) {
      const storeCommon = store.getState().info?.commonDir
      if (storeCommon) return normalizeRepoAliasKey(storeCommon)
    }
  }
  const cached = state.repoCommonDirs[key]
  if (cached) return cached
  const info = await api.repo.inspect(target.repoPath).catch(() => null)
  if (!info) return null
  state.recordRepoCommonDir(target.repoPath, info.commonDir)
  if (info.mainWorktreePath) state.recordRepoCommonDir(info.mainWorktreePath, info.commonDir)
  return normalizeRepoAliasKey(info.commonDir)
}

/** Prompt the user for a custom display alias; clearing the field removes the alias without touching disk. */
export async function renameRepository(target: RepoAliasTarget): Promise<void> {
  const state = useApp.getState()
  const existing = findRepoAlias(state.settings.repoAliases, {
    repoPath: target.repoPath,
    commonDir: target.commonDir,
    commonDirs: state.repoCommonDirs,
  })
  const commonDir = (await resolveCommonDirForTarget(target)) ?? existing?.key ?? null
  if (!commonDir) {
    toast('error', 'Could not rename repository', `"${target.repoPath}" is not a Git repository.`)
    return
  }
  const latest = useApp.getState()
  const defaultName = target.fallbackName?.trim() || lastSegment(target.repoPath) || target.repoPath
  const currentAlias = repoAliasFor(latest.settings, commonDir)
  const currentDisplayName = currentAlias ?? defaultName
  const next = await prompt<string>({
    title: 'Rename repository',
    description: 'Changes the display name in opengit without renaming the folder on disk. Clear the field to restore the default name.',
    fields: [
      {
        name: 'name',
        type: 'text',
        label: 'Display name',
        value: currentDisplayName,
        placeholder: defaultName,
        autoFocus: true,
        selectOnFocus: true,
      },
    ],
    submitLabel: 'Save',
    onSubmit: (values) => String(values.name).trim(),
  })
  if (next === null || next === currentDisplayName) return
  const valueToStore = next === defaultName ? '' : next
  if (!currentAlias && !valueToStore) return
  const nextAliases = setRepoAlias(useApp.getState().settings, commonDir, valueToStore)
  await useApp.getState().updateSettings({ repoAliases: nextAliases })
}

/** Remove any custom display alias for a repository so it falls back to its default name. */
export async function resetRepositoryAlias(target: RepoAliasTarget): Promise<void> {
  const state = useApp.getState()
  const existing = findRepoAlias(state.settings.repoAliases, {
    repoPath: target.repoPath,
    commonDir: target.commonDir,
    commonDirs: state.repoCommonDirs,
  })
  if (!existing) return
  const nextAliases = setRepoAlias(state.settings, existing.key, '')
  await state.updateSettings({ repoAliases: nextAliases })
}

/** Menu items for renaming a repository, plus `Reset alias` only when an alias is currently set. */
export function repoAliasMenuItems(target: RepoAliasTarget): MenuItem[] {
  const { settings, repoCommonDirs } = useApp.getState()
  const hasAlias = Boolean(
    findRepoAlias(settings.repoAliases, {
      repoPath: target.repoPath,
      commonDir: target.commonDir,
      commonDirs: repoCommonDirs,
    }),
  )
  return [
    { label: 'Rename…', onSelect: () => void renameRepository(target) },
    ...(hasAlias ? [{ label: 'Reset alias', onSelect: () => void resetRepositoryAlias(target) }] : []),
  ]
}
