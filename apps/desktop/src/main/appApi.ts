import type { OpenDialogOptions, SaveDialogOptions } from 'electron'
import { app, BrowserWindow, clipboard, dialog, shell } from 'electron'
import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'
import type { AppApi } from '../shared/api'
import { parseOpenTabs } from '../shared/openTabs'
import { parseSavedAgentSessions } from '../shared/savedAgentSessions'
import type { AppInfo, AppSettings, Gallery, GitStatus, OpenTabs, RecentRepo, RepoPinsStoreData, SavedAgentSession, TextEditCommand, UpdateState, Workspace, WorktreeEntry } from '../shared/types'
import { decodeText, detectEncoding, encodeText, type FileContent, type TextEncoding } from '@opengit/core'
import { imageMimeType } from './git'
import { listenForLinks } from './links'
import { linkNamesRepo, parseLink } from '../shared/links'
import type { RepoLink } from '../shared/links'
import { listRemotes } from '@opengit/core/git'
import { readJson, writeJson } from './jsonStore'
import type { RepoManager } from './repos'
import type { RepoPinsStore } from './repoPins'
import type { SavedAgentSessionsStore } from './savedAgentSessions'
import { loadSettings, updateSettings } from './settings'
import { createProfile, deleteProfile, listProfiles, openProfileWindow, switchProfile, updateProfile } from './profiles'
import { activityLog, activityRepositories, clearActivity } from './activity'
import { listDatabaseAlerts } from './db/alerts'
import type { ActivityEntry, ActivityScope } from '../shared/activity'
import { listAgents, listEditors, listTerminals, openInEditor, openTerminal } from './tooling'
import { agentPlugins, installAgentPlugin, uninstallAgentPlugin } from './agentPlugins'
import { trustAgentWorkspace } from './agentTrust'
import { showSystemNotification } from './notifications'
import { appName, isLocalBuild } from './appIdentity'
import { appVersion } from './version'
import { collectSystemInfo, detectInstallKind } from './systemInfo'
import type { UpdaterHandle } from './updater'
import { collectIgnoredPaths, copyPath, createDirectory, deletePath, listWorktreeDirectory, listWorktreeEntries, renamePath } from './fileExplorer'
import { formatDocument } from './formatter'
import { openExternalUrl } from './externalLinks'
import { currentSender, senderWindow } from './rpc'

const MAX_RECENT_REPOS = 30
const RECENT_FILE = 'recent-repos.json'
const WORKSPACE_FILE = 'workspaces.json'
const FAVORITE_FILE = 'favorites.json'
const OPEN_TABS_FILE = 'open-tabs.json'
const SAVED_AGENT_SESSIONS_FILE = 'saved-agent-sessions.json'
/** Largest image sent to the interface as a data URL to show next to text. */
const MAX_PREVIEW_IMAGE_BYTES = 32 * 1024 * 1024

export interface AppApiContext {
  repos: RepoManager
  repoPins: RepoPinsStore
  savedAgentSessions?: SavedAgentSessionsStore
  getGitStatus: () => GitStatus
  recheckGit: () => Promise<GitStatus>
  /** The window a dialog should attach to when no IPC sender window is available. */
  parentWindow: () => BrowserWindow | null
  onSettingsChanged: (settings: AppSettings) => void
  openBotsWindow?: (options?: import('../shared/botsWindow').OpenBotsWindowOptions) => Promise<void>
  navigatePrimaryWindow?: (target: import('../shared/botsWindow').PrimaryWindowNavigationTarget) => Promise<void>
  reportBotsWindowState?: (state: import('../shared/botsWindow').BotsWindowPresenceUpdate) => void
  markWindowReady?: (role: import('../shared/botsWindow').WindowRole) => void
  closeCurrentWindow?: () => void
  updater?: Pick<
    UpdaterHandle,
    | 'getState'
    | 'setAutoUpdate'
    | 'setReceiveReleaseCandidates'
    | 'checkForUpdates'
    | 'downloadUpdate'
    | 'installUpdate'
    | 'confirmStartup'
    | 'reportStartupFailure'
  >
}

/** The recent repositories still being written down. */
let savingRecents: Promise<void> = Promise.resolve()
/** The open tabs still being written down. */
let savingOpenTabs: Promise<void> = Promise.resolve()
/** The saved agent sessions still being written down. */
let savingAgentSessions: Promise<void> = Promise.resolve()

async function exists(target: string): Promise<boolean> {
  return fs.access(target).then(() => true).catch(() => false)
}

export function createAppApi(context: AppApiContext): AppApi {
  // Automated tests cannot drive a native dialog. OPENGIT_PICK_PATH names what the
  // pickers, save dialogs included, answer instead, one folder or file per pick, separated as PATH entries are.
  const scriptedPicks = (process.env.OPENGIT_PICK_PATH ?? '').split(path.delimiter).filter(Boolean)
  let mockClipboardText: string | null = process.env.OPENGIT_MOCK_CLIPBOARD === '1' ? '' : null
  const resolveDialogParent = (): BrowserWindow | null => senderWindow() ?? context.parentWindow()

  const pick = async (options: OpenDialogOptions): Promise<string | null> => {
    if (process.env.OPENGIT_PICK_PATH !== undefined) return scriptedPicks.shift() ?? null
    const parent = resolveDialogParent()
    const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options)
    return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0]
  }

  const targetWebContents = () => currentSender() ?? context.parentWindow()?.webContents ?? null

  const api: AppApi = {
    async getInfo(): Promise<AppInfo> {
      const systemVersion = typeof process.getSystemVersion === 'function' ? process.getSystemVersion() : ''
      const runningUnderRosetta = Boolean(app.runningUnderARM64Translation)
      const system = await collectSystemInfo({ runningUnderRosetta, systemVersion })
      const installKind = detectInstallKind({
        isPackaged: app.isPackaged,
        isLocalBuild: isLocalBuild(),
        platform: process.platform,
        env: process.env,
        execPath: process.execPath,
        fileExists: existsSync,
      })
      const locale = app.getLocale?.() || ''
      const gitStatus = context.getGitStatus()
      return {
        appName: appName(),
        version: appVersion(),
        electron: process.versions.electron ?? '',
        node: process.versions.node ?? '',
        chrome: process.versions.chrome ?? '',
        v8: process.versions.v8 ?? '',
        git: gitStatus.version,
        gitPath: gitStatus.path,
        gitStatus,
        // Everything that is not macOS or Windows is handled like Linux.
        platform: process.platform === 'darwin' || process.platform === 'win32' ? process.platform : 'linux',
        installKind,
        locale,
        packaged: app.isPackaged,
        homeDir: app.getPath('home'),
        system,
        gallery: process.env.OPENGIT_GALLERY as Gallery | undefined,
      }
    },

    recheckGit: () => context.recheckGit(),

    /** Read a text file, cutting it off at `maxBytes` so huge files stay responsive. */
    async readTextFile(file: string, options: { maxBytes?: number; encoding?: TextEncoding } = {}): Promise<FileContent | null> {
      const maxBytes = options.maxBytes ?? 8 * 1024 * 1024
      try {
        const bytes = await fs.readFile(file)
        const cut = bytes.subarray(0, maxBytes)
        // Read as the encoding asked for, or as the one the bytes say the file is in.
        const detected = detectEncoding(cut)
        const encoding = options.encoding ?? detected
        const content = decodeText(cut, encoding)
        // Binary when what it says has no characters, only NULs: in UTF-16, the NULs are half of every character.
        const binary = content.slice(0, 8000).includes('\0')
        return {
          path: file,
          content: binary ? '' : content,
          binary,
          size: bytes.length,
          truncated: bytes.length > maxBytes,
          // Said of the bytes, whatever the file was read as.
          utf8: detected === 'utf-8' || detected === 'utf-8-bom',
          encoding,
        }
      } catch {
        return null
      }
    },

    async readImage(file: string): Promise<string | null> {
      try {
        const info = await fs.stat(file)
        if (!info.isFile() || info.size > MAX_PREVIEW_IMAGE_BYTES) return null
        const bytes = await fs.readFile(file)
        if (bytes.length > MAX_PREVIEW_IMAGE_BYTES) return null
        const mime = imageMimeType(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength))
        return mime ? `data:${mime};base64,${bytes.toString('base64')}` : null
      } catch {
        return null
      }
    },

    async writeTextFile(file: string, content: string, encoding: TextEncoding = 'utf-8'): Promise<void> {
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, encodeText(content, encoding))
    },

    async formatDocument(repoPath: string, filePath: string, content: string) {
      return formatDocument(repoPath, filePath, content)
    },

    async deleteFile(file: string): Promise<void> {
      const info = await fs.stat(file).catch(() => null)
      if (info?.isDirectory()) throw new Error(`"${file}" is a folder.`)
      await fs.rm(file, { force: true })
    },

    async listWorktreeEntries(repoPath: string): Promise<WorktreeEntry[]> {
      const repo = await context.repos.get(repoPath).catch(() => null)
      if (repo?.isBare) return []
      const ignoredPaths = repo ? await collectIgnoredPaths(repo) : undefined
      return listWorktreeEntries(repoPath, { ignoredPaths, includeIgnored: true })
    },

    async listWorktreeDirectory(repoPath: string, relativePath: string, options?: { ignored?: boolean }): Promise<WorktreeEntry[]> {
      const repo = await context.repos.get(repoPath).catch(() => null)
      if (repo?.isBare) return []
      return listWorktreeDirectory(repoPath, relativePath, { ignored: options?.ignored ?? true })
    },

    async createDirectory(repoPath: string, relativePath: string): Promise<void> {
      await createDirectory(repoPath, relativePath)
    },

    async renamePath(repoPath: string, fromPath: string, toPath: string, destRepoPath?: string): Promise<void> {
      await renamePath(repoPath, fromPath, toPath, destRepoPath)
    },

    async copyPath(repoPath: string, fromPath: string, toPath: string, destRepoPath?: string): Promise<string> {
      return copyPath(repoPath, fromPath, toPath, destRepoPath)
    },

    async deletePath(repoPath: string, relativePath: string): Promise<void> {
      await deletePath(repoPath, relativePath)
    },

    readClipboardText: async () => (mockClipboardText !== null ? mockClipboardText : clipboard.readText()),

    writeClipboardText: async (text: string) => {
      if (mockClipboardText !== null) {
        mockClipboardText = text
        return
      }
      clipboard.writeText(text)
    },

    replaceMisspelling: async (word: string) => {
      const wc = targetWebContents()
      if (wc && !wc.isDestroyed()) wc.replaceMisspelling(word)
    },

    addWordToDictionary: async (word: string) => {
      const wc = targetWebContents()
      if (!wc || wc.isDestroyed() || !word.trim()) return false
      return wc.session.addWordToSpellCheckerDictionary(word)
    },

    editCommand: async (command: TextEditCommand) => {
      const wc = targetWebContents()
      if (!wc || wc.isDestroyed()) return
      switch (command) {
        case 'undo':
          wc.undo()
          break
        case 'redo':
          wc.redo()
          break
        case 'cut':
          wc.cut()
          break
        case 'copy':
          wc.copy()
          break
        case 'paste':
          wc.paste()
          break
        case 'selectAll':
          wc.selectAll()
          break
      }
    },

    async getLaunchPaths(): Promise<string[]> {
      // Switches come and go and are not always up front, so they are filtered out rather than skipped by position.
      const positional = process.argv.slice(1).filter((item) => !item.startsWith('-') && item.trim() !== '')
      // In development the entry script is the first positional argument; a packaged app has no such argument.
      const args = app.isPackaged ? positional : positional.slice(1)
      const requested = [...args, ...(process.env.OPENGIT_OPEN_PATH ?? '').split(path.delimiter).filter((item) => item.trim() !== '')]
      const paths: string[] = []
      for (const item of requested) {
        const resolved = path.resolve(item)
        if (!paths.includes(resolved) && (await exists(resolved))) paths.push(resolved)
      }
      return paths
    },

    pickDirectory: (options) =>
      pick({ ...options, properties: ['openDirectory', 'createDirectory'], defaultPath: options?.defaultPath }),

    pickFile: (options) => pick({ ...options, properties: ['openFile'] }),

    async pickSavePath(options: SaveDialogOptions): Promise<string | null> {
      if (process.env.OPENGIT_SAVE_DIALOG_LOG) {
        await fs.appendFile(
          process.env.OPENGIT_SAVE_DIALOG_LOG,
          JSON.stringify({ title: options.title ?? '', defaultPath: options.defaultPath ?? '' }) + '\n',
        )
      }
      if (process.env.OPENGIT_PICK_PATH !== undefined) return scriptedPicks.shift() ?? null
      const parent = resolveDialogParent()
      const result = parent ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options)
      return result.canceled || !result.filePath ? null : result.filePath
    },

    async showItemInFolder(fullPath): Promise<void> {
      shell.showItemInFolder(fullPath)
    },

    async openPath(fullPath): Promise<void> {
      // Under test, record paths instead of launching an OS application.
      if (process.env.OPENGIT_OPENED_PATHS) return void (await fs.appendFile(process.env.OPENGIT_OPENED_PATHS, fullPath + '\n'))
      const error = await shell.openPath(fullPath)
      if (error) throw new Error(error)
    },

    async openExternal(url): Promise<void> {
      await openExternalUrl(url)
    },

    openTerminal: async (repoPath, terminalId, options) => {
      const settings = await loadSettings()
      await openTerminal(repoPath, terminalId ?? settings.terminal, {
        ...options,
        customTerminal: settings.customTerminal,
      })
    },

    async openInEditor(repoPath, filePath, editorId): Promise<void> {
      const target = filePath ? path.resolve(repoPath, filePath) : repoPath
      if (!editorId) {
        // No editor chosen: hand the file, or the repository folder, to the OS (or test log).
        await api.openPath(target)
        return
      }
      await openInEditor(repoPath, filePath, editorId)
    },

    listTerminals: () => listTerminals(),
    listEditors: () => listEditors(),
    listAgents: () => listAgents(),
    agentPlugins: () => agentPlugins(),
    installAgentPlugin: (id) => installAgentPlugin(id),
    uninstallAgentPlugin: (id) => uninstallAgentPlugin(id),
    trustAgentWorkspace: (agentId, cwd) => trustAgentWorkspace(agentId, cwd),

    getSettings: () => loadSettings(),

    async updateSettings(patch): Promise<AppSettings> {
      const settings = await updateSettings(patch)
      context.onSettingsChanged(settings)
      return settings
    },

    async getRecentRepos(): Promise<RecentRepo[]> {
      return readJson<RecentRepo[]>(RECENT_FILE, [])
    },

    addRecentRepo(repoPath): Promise<void> {
      const write = savingRecents.then(async () => {
        const info = await context.repos.inspect(repoPath)
        const canonical = info?.mainWorktreePath ?? info?.path ?? (await context.repos.resolve(repoPath)) ?? repoPath
        const name = info?.name ?? path.basename(canonical)
        const others = (await api.getRecentRepos()).filter((repo) => repo.path !== canonical)
        await writeJson(RECENT_FILE, [
          { path: canonical, name, lastOpened: Date.now() },
          ...others,
        ].slice(0, MAX_RECENT_REPOS))
      })
      savingRecents = write.catch(() => undefined)
      return write
    },

    removeRecentRepo(repoPath): Promise<void> {
      const write = savingRecents.then(async () => {
        await writeJson(RECENT_FILE, (await api.getRecentRepos()).filter((repo) => repo.path !== repoPath))
      })
      savingRecents = write.catch(() => undefined)
      return write
    },

    async getOpenTabs(): Promise<OpenTabs | null> {
      return parseOpenTabs(await readJson<unknown>(OPEN_TABS_FILE, null))
    },

    setOpenTabs(tabs): Promise<void> {
      // One write at a time, in the order asked: two at once could leave the file half of each.
      const write = savingOpenTabs.then(() => writeJson(OPEN_TABS_FILE, tabs))
      savingOpenTabs = write.catch(() => undefined)
      return write
    },

    async getSavedAgentSessions(): Promise<SavedAgentSession[]> {
      if (context.savedAgentSessions) return context.savedAgentSessions.list()
      const saved = parseSavedAgentSessions(await readJson<unknown>(SAVED_AGENT_SESSIONS_FILE, []))
      // Drop entries whose worktree folder no longer exists on disk.
      const kept: SavedAgentSession[] = []
      for (const session of saved) {
        const isDir = await fs
          .stat(session.cwd)
          .then((stat) => stat.isDirectory())
          .catch(() => false)
        if (isDir) kept.push(session)
      }
      return kept
    },

    setSavedAgentSessions(sessions): Promise<void> {
      if (context.savedAgentSessions) {
        return context.savedAgentSessions.setAll(sessions).then(() => undefined)
      }
      const write = savingAgentSessions.then(() => writeJson(SAVED_AGENT_SESSIONS_FILE, sessions))
      savingAgentSessions = write.catch(() => undefined)
      return write
    },

    async getFavorites(): Promise<RecentRepo[]> {
      return readJson<RecentRepo[]>(FAVORITE_FILE, [])
    },

    async setFavorite(repo, favorite): Promise<RecentRepo[]> {
      const others = (await api.getFavorites()).filter((item) => item.path !== repo.path)
      const favorites = favorite ? [repo, ...others] : others
      await writeJson(FAVORITE_FILE, favorites)
      return favorites
    },

    listProfiles: async () => listProfiles(),
    createProfile: (input) => createProfile(input),
    updateProfile: (id, patch) => updateProfile(id, patch),
    deleteProfile: (id) => deleteProfile(id),
    switchProfile: async (id) => switchProfile(id),
    openProfileWindow: (id) => openProfileWindow(id),

    async getWorkspaces(): Promise<Workspace[]> {
      return readJson<Workspace[]>(WORKSPACE_FILE, [])
    },

    async saveWorkspace(workspace): Promise<void> {
      const others = (await api.getWorkspaces()).filter((item) => item.id !== workspace.id)
      await writeJson(WORKSPACE_FILE, [...others, workspace])
    },

    getRepoPins: (): Promise<RepoPinsStoreData> => context.repoPins.getAll(),
    getPinnedRefs: (repoKey: string): Promise<string[]> => context.repoPins.getPinnedRefs(repoKey),
    setPinnedRefs: (repoKey: string, refs: string[]): Promise<string[]> => context.repoPins.setPinnedRefs(repoKey, refs),
    getPinnedWorktrees: (repoKey: string): Promise<string[]> => context.repoPins.getPinnedWorktrees(repoKey),
    setPinnedWorktrees: (repoKey: string, worktrees: string[]): Promise<string[]> =>
      context.repoPins.setPinnedWorktrees(repoKey, worktrees),
    migrateRepoPins: (incoming: Partial<RepoPinsStoreData>): Promise<RepoPinsStoreData> =>
      context.repoPins.migrate(incoming),

    async takeLinks(): Promise<RepoLink[]> {
      return listenForLinks()
        .map((text) => parseLink(text))
        .filter((link): link is RepoLink => link !== null)
    },

    async findReposByUrl(url: string): Promise<string[]> {
      const found: string[] = []
      for (const recent of await api.getRecentRepos()) {
        try {
          const remotes = await listRemotes(await context.repos.get(recent.path))
          if (linkNamesRepo({ url }, remotes.flatMap((remote) => [remote.fetchUrl, remote.pushUrl]))) found.push(recent.path)
        } catch {
          // A recent repository that is gone, or no longer one, is not a copy of anything.
        }
      }
      return found
    },

    async activityLog(scope: ActivityScope, repoPath?: string): Promise<ActivityEntry[]> {
      return activityLog(scope, repoPath)
    },

    async activityRepositories(): Promise<string[]> {
      return activityRepositories()
    },

    async clearActivity(scope: ActivityScope, repoPath?: string): Promise<void> {
      clearActivity(scope, repoPath)
    },

    async listDatabaseAlerts() {
      return listDatabaseAlerts()
    },

    async deleteWorkspace(id): Promise<void> {
      await writeJson(WORKSPACE_FILE, (await api.getWorkspaces()).filter((item) => item.id !== id))
    },

    showNotification: (input) => showSystemNotification(input),

    openBotsWindow: async (options) => {
      await context.openBotsWindow?.(options)
    },

    navigatePrimaryWindow: async (target) => {
      await context.navigatePrimaryWindow?.(target)
    },

    reportBotsWindowState: async (state) => {
      context.reportBotsWindowState?.(state)
    },

    markWindowReady: async (role) => {
      context.markWindowReady?.(role)
    },

    closeCurrentWindow: async () => {
      if (context.closeCurrentWindow) {
        context.closeCurrentWindow()
        return
      }
      const win = senderWindow()
      if (win && !win.isDestroyed()) win.close()
    },

    getUpdateState: async (): Promise<UpdateState> =>
      context.updater ? context.updater.getState() : { status: 'disabled', autoUpdate: true, receiveReleaseCandidates: false },

    setAutoUpdate: async (enabled: boolean): Promise<UpdateState> =>
      context.updater
        ? context.updater.setAutoUpdate(enabled)
        : { status: 'disabled', autoUpdate: enabled, receiveReleaseCandidates: false },

    setReceiveReleaseCandidates: async (enabled: boolean): Promise<UpdateState> =>
      context.updater
        ? context.updater.setReceiveReleaseCandidates(enabled)
        : { status: 'disabled', autoUpdate: true, receiveReleaseCandidates: enabled },

    checkForUpdates: async (): Promise<UpdateState> =>
      context.updater
        ? context.updater.checkForUpdates(true)
        : { status: 'disabled', autoUpdate: true, receiveReleaseCandidates: false, userInitiated: true },

    downloadUpdate: async (): Promise<UpdateState> =>
      context.updater
        ? context.updater.downloadUpdate(true)
        : { status: 'disabled', autoUpdate: true, receiveReleaseCandidates: false, userInitiated: true },

    installUpdate: async (): Promise<void> => {
      if (context.updater) await context.updater.installUpdate()
    },

    confirmUpdateStartup: async (): Promise<void> => {
      if (context.updater) await context.updater.confirmStartup()
    },

    reportStartupFailure: async (reason: string): Promise<void> => {
      if (context.updater) await context.updater.reportStartupFailure(reason)
    },
  }

  return api
}
