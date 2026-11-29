import type { OpenDialogOptions, SaveDialogOptions } from 'electron'
import { app, BrowserWindow, dialog, shell } from 'electron'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { AppApi } from '../shared/api'
import type { AppInfo, AppSettings, Gallery, RecentRepo, Workspace } from '../shared/types'
import { decodeText, detectEncoding, encodeText, type FileContent, type TextEncoding } from '@opengit/core'
import { imageMimeType } from './git'
import { listenForLinks } from './links'
import { linkNamesRepo, parseLink } from '../shared/links'
import type { RepoLink } from '../shared/links'
import { listRemotes } from '@opengit/core/git'
import { readJson, writeJson } from './jsonStore'
import type { RepoManager } from './repos'
import { loadSettings, updateSettings } from './settings'
import { createProfile, deleteProfile, listProfiles, openProfileWindow, switchProfile, takeOpeningTabs, updateProfile } from './profiles'
import { activityLog, clearActivity } from './activity'
import type { ActivityEntry, ActivityScope } from '../shared/activity'
import { listAgents, listEditors, listTerminals, openInEditor, openTerminal } from './tooling'
import { agentPlugins, installAgentPlugin, uninstallAgentPlugin } from './agentPlugins'

const MAX_RECENT_REPOS = 30
const RECENT_FILE = 'recent-repos.json'
const WORKSPACE_FILE = 'workspaces.json'
const FAVORITE_FILE = 'favorites.json'
const OPEN_TABS_FILE = 'open-tabs.json'
/** Largest image sent to the interface as a data URL to show next to text. */
const MAX_PREVIEW_IMAGE_BYTES = 16 * 1024 * 1024

export interface AppApiContext {
  repos: RepoManager
  git: { path: string; version: string }
  /** The window a dialog should attach to. */
  parentWindow: () => BrowserWindow | null
  onSettingsChanged: (settings: AppSettings) => void
}

/** The open tabs still being written down. */
let savingOpenTabs: Promise<void> = Promise.resolve()

function assertWebUrl(url: string): void {
  const protocol = new URL(url).protocol
  if (!/^https?:$/.test(protocol)) throw new Error(`Refusing to open a link with protocol "${protocol}"`)
}

async function exists(target: string): Promise<boolean> {
  return fs.access(target).then(() => true).catch(() => false)
}

export function createAppApi(context: AppApiContext): AppApi {
  // Automated tests cannot drive a native dialog. OPENGIT_PICK_PATH names what the
  // pickers answer instead, one folder or file per pick, separated as PATH entries are.
  const scriptedPicks = (process.env.OPENGIT_PICK_PATH ?? '').split(path.delimiter).filter(Boolean)
  const pick = async (options: OpenDialogOptions): Promise<string | null> => {
    if (process.env.OPENGIT_PICK_PATH !== undefined) return scriptedPicks.shift() ?? null
    const result = context.parentWindow()
      ? await dialog.showOpenDialog(context.parentWindow()!, options)
      : await dialog.showOpenDialog(options)
    return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0]
  }

  const api: AppApi = {
    async getInfo(): Promise<AppInfo> {
      return {
        version: app.getVersion(),
        electron: process.versions.electron ?? '',
        node: process.versions.node ?? '',
        chrome: process.versions.chrome ?? '',
        git: context.git.version,
        gitPath: context.git.path,
        // Everything that is not macOS or Windows is handled like Linux.
        platform: process.platform === 'darwin' || process.platform === 'win32' ? process.platform : 'linux',
        homeDir: app.getPath('home'),
        gallery: process.env.OPENGIT_GALLERY as Gallery | undefined,
      }
    },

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
          content,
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

    async deleteFile(file: string): Promise<void> {
      const info = await fs.stat(file).catch(() => null)
      if (info?.isDirectory()) throw new Error(`"${file}" is a folder.`)
      await fs.rm(file, { force: true })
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
      // The first time the app runs in a profile, what was open when the profile was made is opened.
      return paths.length > 0 ? paths : takeOpeningTabs()
    },

    pickDirectory: (options) =>
      pick({ ...options, properties: ['openDirectory', 'createDirectory'], defaultPath: options?.defaultPath }),

    pickFile: (options) => pick({ ...options, properties: ['openFile'] }),

    async pickSavePath(options: SaveDialogOptions): Promise<string | null> {
      const result = context.parentWindow()
        ? await dialog.showSaveDialog(context.parentWindow()!, options)
        : await dialog.showSaveDialog(options)
      return result.canceled || !result.filePath ? null : result.filePath
    },

    async showItemInFolder(fullPath): Promise<void> {
      shell.showItemInFolder(fullPath)
    },

    async openPath(fullPath): Promise<void> {
      const error = await shell.openPath(fullPath)
      if (error) throw new Error(error)
    },

    async openExternal(url): Promise<void> {
      assertWebUrl(url)
      // Under test, what would be opened is written down instead: no page is opened on the machine the tests run on.
      if (process.env.OPENGIT_OPENED_LINKS) return void (await fs.appendFile(process.env.OPENGIT_OPENED_LINKS, url + '\n'))
      await shell.openExternal(url)
    },

    openTerminal: (repoPath, terminalId) => openTerminal(repoPath, terminalId ?? ''),

    async openInEditor(repoPath, filePath, editorId): Promise<void> {
      const target = filePath ? path.resolve(repoPath, filePath) : repoPath
      if (!editorId) {
        // No editor chosen: hand the file, or the repository folder, to the OS.
        const error = await shell.openPath(target)
        if (error) throw new Error(error)
        return
      }
      await openInEditor(repoPath, target, editorId)
    },

    listTerminals: () => listTerminals(),
    listEditors: () => listEditors(),
    listAgents: () => listAgents(),
    agentPlugins: () => agentPlugins(),
    installAgentPlugin: (id) => installAgentPlugin(id),
    uninstallAgentPlugin: (id) => uninstallAgentPlugin(id),

    getSettings: () => loadSettings(),

    async updateSettings(patch): Promise<AppSettings> {
      const settings = await updateSettings(patch)
      context.onSettingsChanged(settings)
      return settings
    },

    async getRecentRepos(): Promise<RecentRepo[]> {
      return readJson<RecentRepo[]>(RECENT_FILE, [])
    },

    async addRecentRepo(repoPath): Promise<void> {
      const canonical = (await context.repos.resolve(repoPath)) ?? repoPath
      const others = (await api.getRecentRepos()).filter((repo) => repo.path !== canonical)
      await writeJson(RECENT_FILE, [
        { path: canonical, name: path.basename(canonical), lastOpened: Date.now() },
        ...others,
      ].slice(0, MAX_RECENT_REPOS))
    },

    async removeRecentRepo(repoPath): Promise<void> {
      await writeJson(RECENT_FILE, (await api.getRecentRepos()).filter((repo) => repo.path !== repoPath))
    },

    async getOpenTabs(): Promise<string[] | null> {
      const saved = await readJson<unknown>(OPEN_TABS_FILE, null)
      return Array.isArray(saved) ? saved.filter((item): item is string => typeof item === 'string') : null
    },

    setOpenTabs(repoPaths): Promise<void> {
      // One write at a time, in the order asked: two at once could leave the file half of each.
      const write = savingOpenTabs.then(() => writeJson(OPEN_TABS_FILE, repoPaths))
      savingOpenTabs = write.catch(() => undefined)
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
    createProfile: (input, openTabs) => createProfile(input, openTabs),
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

    async clearActivity(scope: ActivityScope, repoPath?: string): Promise<void> {
      clearActivity(scope, repoPath)
    },

    async deleteWorkspace(id): Promise<void> {
      await writeJson(WORKSPACE_FILE, (await api.getWorkspaces()).filter((item) => item.id !== id))
    },
  }

  return api
}
