/**
 * Profiles in the main process: which there are, kept in the base data folder,
 * and the folder each keeps everything in. The app runs in the one its command
 * line names, and switching is a restart with another name. Copies of the app
 * in different profiles can run side by side: each holds the lock of its own
 * data folder, and its git identity is its own (`profileGitconfig`).
 */
import { app, BrowserWindow } from 'electron'
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as core from '@opengit/core/git'
import { DEFAULT_PROFILE, botsWindowTitle, isProfileId, profileArg, profileIdOf, profileInputError, relaunchArgs, windowTitle, type Profile, type ProfileInput, type ProfileList, type ProfilePatch } from '../shared/profiles'
import { recordActivity } from './activity'
import { appName } from './appIdentity'
import { applyGitCredentials, withoutCredentialEnv } from './gitCredentials'
import { environmentForAnotherCopy, globalConfigFiles, inheritedGitConfigGlobal, keptPart, ORIGINAL_GLOBAL_VAR, PROFILE_GITCONFIG, profileGitconfig } from './profileGitconfig'

const PROFILES_FILE = 'profiles.json'
/** In a profile's folder while a copy of the app runs in it: that copy's process id. */
const INSTANCE_FILE = 'instance.json'

/** The data folder before any profile is chosen: the default profile's own, and where the list of profiles is kept. */
let baseDir = ''
/** The profile the app runs in. */
let active: Profile = DEFAULT_PROFILE
/** `GIT_CONFIG_GLOBAL` as this launch inherited it, before the profile's own file took its place. */
let inheritedGlobal: string | undefined

/** Whether something read from disk is a profile. */
function isProfile(value: unknown): value is Profile {
  if (!value || typeof value !== 'object') return false
  const { id, name, authorName, email } = value as Partial<Profile>
  return typeof id === 'string' && isProfileId(id) && typeof name === 'string' && typeof authorName === 'string' && typeof email === 'string'
}

/** The profiles there are, the default one first. What is damaged is left out. */
export function readProfiles(): Profile[] {
  let stored: unknown
  try {
    stored = JSON.parse(readFileSync(path.join(baseDir, PROFILES_FILE), 'utf8'))
  } catch {
    /* The first time, or unreadable: there is the default profile. */
  }
  const list = Array.isArray(stored) ? stored.filter(isProfile) : []
  return [list.find((profile) => profile.id === DEFAULT_PROFILE.id) ?? DEFAULT_PROFILE, ...list.filter((profile) => profile.id !== DEFAULT_PROFILE.id)]
}

async function writeProfiles(profiles: Profile[]): Promise<void> {
  await fs.mkdir(baseDir, { recursive: true })
  const target = path.join(baseDir, PROFILES_FILE)
  const temp = path.join(baseDir, `${PROFILES_FILE}.${process.pid}.${Date.now()}.tmp`)
  await fs.writeFile(temp, `${JSON.stringify(profiles, null, 2)}\n`, 'utf8')
  await fs.rename(temp, target)
}

/** The folder everything of `profile` is kept in. The default profile's is the base folder itself. */
export function profileDataDir(profile: Profile): string {
  return profile.id === DEFAULT_PROFILE.id ? baseDir : path.join(baseDir, 'profiles', profile.id)
}

/** The folder everything of the active profile is kept in. */
export function activeProfileDataDir(): string {
  return baseDir ? profileDataDir(active) : app.getPath('userData')
}

/**
 * Note where the data folder is, and run in the profile the command line
 * names, while there is still time to change that folder. One that no longer
 * exists brings the app up in the default profile.
 */
export function locateProfiles(): void {
  baseDir = app.getPath('userData')
  inheritedGlobal = inheritedGitConfigGlobal(process.env)
  // The default profile as written down, with what it was given (a name, an identity), where none other is named.
  const profiles = readProfiles()
  active = profiles.find((profile) => profile.id === profileArg(process.argv)) ?? profiles[0]
  // Made in case it was done away with by hand: what the profile keeps starts over, as for a new one.
  const folder = profileDataDir(active)
  mkdirSync(folder, { recursive: true })
  if (active.id !== DEFAULT_PROFILE.id) app.setPath('userData', folder)
  // Isolate Chromium session storage (localStorage, cache, cookies) per profile.
  app.setPath('sessionData', folder)
}

/** The profile the app runs in. */
export const activeProfile = (): Profile => active

/** The data folder of the default profile, which holds the list of profiles and the logs of all of them. */
export const baseDataDir = (): string => baseDir

export function listProfiles(): ProfileList {
  return { current: active.id, profiles: readProfiles() }
}

/**
 * Write the profile's name and email in the global .gitconfig, where it says
 * to: the real one, not the profile's own file that stands in for it.
 */
async function syncGitconfigOf(profile: Profile): Promise<void> {
  if (!profile.syncGitconfig) return
  for (const [key, value] of [
    ['user.name', profile.authorName.trim()],
    ['user.email', profile.email.trim()],
  ] as const) {
    if (value) await core.runGit(['config', '--global', '--replace-all', key, value], { env: { GIT_CONFIG_GLOBAL: inheritedGlobal } })
  }
}

/** Let git read the global configuration this launch inherited again. */
function restoreGlobalConfig(): void {
  if (inheritedGlobal) process.env.GIT_CONFIG_GLOBAL = inheritedGlobal
  else delete process.env.GIT_CONFIG_GLOBAL
  delete process.env[ORIGINAL_GLOBAL_VAR]
}

/**
 * Give this copy of the app the profile's identity: its own file in place of
 * the global configuration, for opengit's git commands and the terminals
 * opened from now on. A profile without one leaves git as it was.
 */
async function applyIdentityOf(profile: Profile): Promise<void> {
  if (!profile.authorName.trim() && !profile.email.trim()) {
    restoreGlobalConfig()
    return
  }
  const file = path.join(profileDataDir(profile), PROFILE_GITCONFIG)
  const existing = await fs.readFile(file, 'utf8').catch(() => '')
  const includes = globalConfigFiles(inheritedGlobal, process.env, process.env.HOME || os.homedir())
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, profileGitconfig({ name: profile.authorName, email: profile.email }, includes, keptPart(existing)), 'utf8')
  process.env.GIT_CONFIG_GLOBAL = file
  process.env[ORIGINAL_GLOBAL_VAR] = inheritedGlobal ?? ''
}

/**
 * Give git the identity of the profile the app runs in, and keep the global
 * .gitconfig in step with it where it says to. A failure is a line of the activity log.
 */
export async function applyActiveIdentity(): Promise<void> {
  const started = Date.now()
  const line = { scope: 'application', repoPath: null, label: 'Profile: git identity', detail: active.name, at: started } as const
  try {
    await applyIdentityOf(active)
    await syncGitconfigOf(active)
    if (active.syncGitconfig) recordActivity({ ...line, label: 'Profile: kept .gitconfig updated', durationMs: Date.now() - started, ok: true, error: '' })
  } catch (error) {
    recordActivity({ ...line, durationMs: Date.now() - started, ok: false, error: error instanceof Error ? error.message : String(error) })
  }
}

/** The process id a profile's folder says runs in it, if that process is still there and is not this one. */
function runningElsewhere(profile: Profile): number | undefined {
  let pid: unknown
  try {
    pid = (JSON.parse(readFileSync(path.join(profileDataDir(profile), INSTANCE_FILE), 'utf8')) as { pid?: unknown }).pid
  } catch {
    return undefined
  }
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || pid === process.pid) return undefined
  try {
    process.kill(pid, 0)
    return pid
  } catch (error) {
    // Another user's process is there all the same.
    return (error as NodeJS.ErrnoException).code === 'EPERM' ? pid : undefined
  }
}

/**
 * Say in the profile's folder that this copy of the app runs in it, once it
 * holds the folder's lock, so that another copy does not remove the profile
 * from under it. Taken away on quit; one left by a crash names a process that is gone.
 */
export function markRunning(): void {
  const file = path.join(profileDataDir(active), INSTANCE_FILE)
  try {
    writeFileSync(file, `${JSON.stringify({ pid: process.pid })}\n`, 'utf8')
  } catch {
    return
  }
  app.on('will-quit', () => {
    try {
      if ((JSON.parse(readFileSync(file, 'utf8')) as { pid?: unknown }).pid === process.pid) rmSync(file, { force: true })
    } catch {
      /* Gone already. */
    }
  })
}

/** What the app's primary window is called: the profile's name among them where there is more than one profile. */
export function currentWindowTitle(): string {
  return windowTitle(listProfiles(), appName())
}

/** What the app's Bots window is called: `Bots — opengit` or `Bots — <profile>` when multiple profiles exist. */
export function currentBotsWindowTitle(): string {
  return botsWindowTitle(listProfiles(), appName())
}

let retitleWindowsHandler: (() => void) | null = null

/** Register a role-aware window retitling callback (wired by `WindowManager`). */
export function setRetitleWindowsHandler(handler: (() => void) | null): void {
  retitleWindowsHandler = handler
}

function retitleWindows(): void {
  if (retitleWindowsHandler) {
    retitleWindowsHandler()
    return
  }
  const title = currentWindowTitle()
  for (const window of BrowserWindow.getAllWindows()) window.setTitle(title)
}

export async function createProfile(input: ProfileInput): Promise<Profile> {
  const profiles = readProfiles()
  const invalid = profileInputError(input, profiles.map((profile) => profile.name))
  if (invalid) throw new Error(invalid)
  const profile: Profile = {
    id: profileIdOf(input.name, profiles.map((item) => item.id)),
    name: input.name.trim(),
    authorName: input.authorName.trim(),
    email: input.email.trim(),
    syncGitconfig: input.syncGitconfig,
  }
  const folder = profileDataDir(profile)
  await fs.rm(folder, { recursive: true, force: true })
  await fs.mkdir(folder, { recursive: true })
  await writeProfiles([...profiles, profile])
  retitleWindows()
  return profile
}

export async function updateProfile(id: string, patch: ProfilePatch): Promise<Profile> {
  const profiles = readProfiles()
  const current = profiles.find((profile) => profile.id === id)
  if (!current) throw new Error('That profile no longer exists.')
  const next: Profile = {
    ...current,
    name: patch.name?.trim() ?? current.name,
    authorName: patch.authorName?.trim() ?? current.authorName,
    email: patch.email?.trim() ?? current.email,
    syncGitconfig: patch.syncGitconfig ?? current.syncGitconfig,
  }
  const invalid = profileInputError(next, profiles.filter((profile) => profile.id !== id).map((profile) => profile.name))
  if (invalid) throw new Error(invalid)
  await writeProfiles(profiles.map((profile) => (profile.id === id ? next : profile)))
  if (id === active.id) {
    active = next
    await applyIdentityOf(next)
    await syncGitconfigOf(next)
  }
  retitleWindows()
  return next
}

/** Remove a profile and everything it kept. Not the one the app runs in, and never the default one. */
export async function deleteProfile(id: string): Promise<void> {
  if (id === active.id) throw new Error('The profile in use cannot be removed: switch to another first.')
  if (id === DEFAULT_PROFILE.id) throw new Error('The default profile cannot be removed.')
  const profile = readProfiles().find((item) => item.id === id)
  if (!profile) return
  if (runningElsewhere(profile)) throw new Error(`"${profile.name}" is open in another opengit window: quit it there first.`)
  await fs.rm(path.join(baseDir, 'profiles', id), { recursive: true, force: true })
  await writeProfiles(readProfiles().filter((item) => item.id !== id))
  retitleWindows()
}

/** Restart the app in another profile. Nothing comes back from it: the app quits. */
export function switchProfile(id: string): void {
  if (id === active.id) return
  const target = readProfiles().find((profile) => profile.id === id)
  if (!target) throw new Error('That profile no longer exists.')
  delete process.env.OPENGIT_OPEN_PATH
  delete process.env.OPENGIT_OPEN_LINK
  delete process.env.OPENGIT_PICK_PATH
  // Do not carry this profile's mirrored git credentials into the relaunched profile.
  applyGitCredentials([], core.setGitEnv)
  app.relaunch({ args: relaunchArgs(process.argv, app.isPackaged, target.id) })
  // A quit, not an exit: what runs in the background is stopped as it would be on any quit.
  app.quit()
}

/**
 * Start another copy of the app in the profile `id`, beside this one. Where a
 * copy runs in it already, the new one finds the profile's lock held, hands
 * over to that copy, which comes to the front, and quits.
 */
export async function openProfileWindow(id: string): Promise<void> {
  if (id === active.id) throw new Error('opengit already runs in that profile here.')
  const target = readProfiles().find((profile) => profile.id === id)
  if (!target) throw new Error('That profile no longer exists.')
  // An AppImage runs from a folder that goes away with this copy: the image itself is what is started again.
  const command = process.env.APPIMAGE || process.execPath
  const child = spawn(command, relaunchArgs(process.argv, app.isPackaged, target.id), {
    detached: true,
    stdio: 'ignore',
    env: environmentForAnotherCopy(withoutCredentialEnv(process.env)),
  })
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
}
