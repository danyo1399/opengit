import { BrowserWindow, nativeTheme } from 'electron'
import * as core from '@opengit/core/git'
import type { OpenGitApi, RepoApi } from '../shared/api'
import type { AppSettings } from '../shared/types'
import { createAiApi } from './ai'
import { createAppApi } from './appApi'
import { createGitApi } from './git'
import { applyStoredCredentials, createGitHubApi } from './github'
import { createGitHubAccountStore } from './githubAccounts'
import { createGitLabApi } from './gitlab'
import { createAzureApi } from './azure'
import { createBitbucketApi } from './bitbucket'
import { createJiraApi } from './jira'
import { createTrelloApi } from './trello'
import { RepoManager } from './repos'
import { createTerminalApi } from './terminal'
import { createPiApi } from './piAgent'
import { broadcast, registerApi } from './rpc'
import { setExtendedActivityLog } from './activity'
import { loadSettings, saveSettings } from './settings'
import { applyActiveIdentity } from './profiles'
import { detectGit, type GitInfo } from './tooling'

export interface ApiHandle {
  repos: RepoManager
  /** Stop watching every repository, e.g. when the app quits. */
  shutdown: () => void
}

/**
 * Wire the typed API to the engine, the file system and the network, and
 * start answering the renderer's calls.
 */
export async function startApi(): Promise<ApiHandle> {
  const repos = new RepoManager((repoPath, reason) => broadcast('repo:changed', { repoPath, reason }))
  const git: GitInfo = { path: '', version: '' }

  /** Point the engine at the configured git executable. Hooks inherit its PATH. */
  const configureGit = async (preferred: string): Promise<void> => {
    const info = await detectGit(preferred)
    git.path = info.path
    git.version = info.version
    core.setGitBinary(info.path)
    core.setGitEnv({ PATH: process.env.PATH })
  }
  await configureGit((await loadSettings()).gitPath)
  // Native surfaces such as dialogs and scrollbars follow the chosen theme.
  nativeTheme.themeSource = (await loadSettings()).theme
  // The identity of the profile the app runs in reaches git before anything commits: this copy's alone,
  // and the global .gitconfig too where the profile says to.
  await applyActiveIdentity()

  // The tokens of the GitHub accounts signed in to in Preferences reach git before anything fetches.
  const githubAccounts = createGitHubAccountStore()
  await applyStoredCredentials(await githubAccounts.list())

  // Whether every git call reaches the activity log follows the settings, from the first call on.
  setExtendedActivityLog((await loadSettings()).extendedActivityLog)
  const app = createAppApi({
    repos,
    git,
    parentWindow: () => BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null,
    onSettingsChanged: (settings: AppSettings) => {
      nativeTheme.themeSource = settings.theme
      setExtendedActivityLog(settings.extendedActivityLog)
      broadcast('settings:changed', settings)
    },
  })

  const terminal = createTerminalApi()
  const pi = createPiApi()

  const repo: RepoApi = {
    inspect: (dir) => repos.inspect(dir),
    watch: (repoPath) => repos.watch(repoPath),
    unwatch: async (repoPath) => repos.unwatch(repoPath),
    init: (dir, options) => repos.init(dir, options),
    clone: (url, dir, options) =>
      repos.clone(url, dir, options, (progress) => broadcast('git:progress', { repoPath: dir, progress })),
    lsRemote: (url, options) => core.lsRemote(url, options),
  }

  const api: OpenGitApi = {
    app: {
      ...app,
      updateSettings: async (patch) => {
        const settings = await app.updateSettings(patch)
        if (patch.gitPath !== undefined) await configureGit(patch.gitPath)
        return settings
      },
    },
    repo,
    git: createGitApi({ repos, onProgress: (repoPath, progress) => broadcast('git:progress', { repoPath, progress }) }),
    github: createGitHubApi({ onHosts: (hosts) => broadcast('github:hosts', { hosts }), accounts: githubAccounts }),
    gitlab: createGitLabApi(),
    azure: createAzureApi(),
    bitbucket: createBitbucketApi({ gitPath: () => git.path }),
    jira: createJiraApi(),
    trello: createTrelloApi(),
    ai: createAiApi({ loadSettings, saveSettings }),
    terminal: terminal.api,
    pi: pi.api,
  }

  registerApi(api)
  return {
    repos,
    // Shells outlive nothing: ending them here ends the shells the panel started.
    shutdown: () => {
      terminal.shutdown()
      pi.shutdown()
      repos.close()
    },
  }
}
