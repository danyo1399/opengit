/**
 * Profiles in the main process: which there are, kept in the base data folder,
 * and the folder each keeps everything in. The app runs in the one its command
 * line names, and switching is a restart with another name.
 */
import { app } from 'electron'
import { mkdirSync, readFileSync, promises as fs } from 'node:fs'
import path from 'node:path'
import * as core from '@opengit/core/git'
import { DEFAULT_PROFILE, isProfileId, profileArg, profileIdOf, profileInputError, relaunchArgs, type Profile, type ProfileInput, type ProfileList, type ProfilePatch } from '../shared/profiles'
import { recordActivity } from './activity'

const PROFILES_FILE = 'profiles.json'

/** The data folder before any profile is chosen: the default profile's own, and where the list of profiles is kept. */
let baseDir = ''
/** The profile the app runs in. */
let active: Profile = DEFAULT_PROFILE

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
  await fs.writeFile(path.join(baseDir, PROFILES_FILE), `${JSON.stringify(profiles, null, 2)}\n`, 'utf8')
}

/** The folder everything of `profile` is kept in. The default profile's is the base folder itself. */
export function profileDataDir(profile: Profile): string {
  return profile.id === DEFAULT_PROFILE.id ? baseDir : path.join(baseDir, 'profiles', profile.id)
}

/**
 * Note where the data folder is, and run in the profile the command line
 * names, while there is still time to change that folder. One that no longer
 * exists brings the app up in the default profile.
 */
export function locateProfiles(): void {
  baseDir = app.getPath('userData')
  active = readProfiles().find((profile) => profile.id === profileArg(process.argv)) ?? DEFAULT_PROFILE
  if (active.id === DEFAULT_PROFILE.id) return
  // Made in case it was done away with by hand: what the profile keeps starts over, as for a new one.
  const folder = profileDataDir(active)
  mkdirSync(folder, { recursive: true })
  app.setPath('userData', folder)
}

export function listProfiles(): ProfileList {
  return { current: active.id, profiles: readProfiles() }
}

/** Write the profile's name and email in the global .gitconfig, where it says to. */
async function syncGitconfigOf(profile: Profile): Promise<void> {
  if (!profile.syncGitconfig) return
  for (const [key, value] of [
    ['user.name', profile.authorName.trim()],
    ['user.email', profile.email.trim()],
  ] as const) {
    if (value) await core.runGit(['config', '--global', '--replace-all', key, value])
  }
}

/** Keep the global .gitconfig in step with the profile the app runs in. A failure is a line of the activity log. */
export async function syncActiveGitconfig(): Promise<void> {
  const started = Date.now()
  const line = { scope: 'application', repoPath: null, label: 'Profile: kept .gitconfig updated', detail: active.name, at: started } as const
  try {
    await syncGitconfigOf(active)
    if (active.syncGitconfig) recordActivity({ ...line, durationMs: Date.now() - started, ok: true, error: '' })
  } catch (error) {
    recordActivity({ ...line, durationMs: Date.now() - started, ok: false, error: error instanceof Error ? error.message : String(error) })
  }
}

export async function createProfile(input: ProfileInput, openTabs: readonly string[]): Promise<Profile> {
  const profiles = readProfiles()
  const invalid = profileInputError(input, profiles.map((profile) => profile.name))
  if (invalid) throw new Error(invalid)
  const profile: Profile = {
    id: profileIdOf(input.name, profiles.map((item) => item.id)),
    name: input.name.trim(),
    authorName: input.authorName.trim(),
    email: input.email.trim(),
    syncGitconfig: input.syncGitconfig,
    // What is open now is opened the first time the app runs in the profile, as that profile has nothing of its own yet.
    ...(openTabs.length > 0 ? { openTabs: [...openTabs] } : {}),
  }
  await fs.mkdir(profileDataDir(profile), { recursive: true })
  await writeProfiles([...profiles, profile])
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
    await syncGitconfigOf(next)
  }
  return next
}

/** Remove a profile and everything it kept. Not the one the app runs in, and never the default one. */
export async function deleteProfile(id: string): Promise<void> {
  if (id === active.id) throw new Error('The profile in use cannot be removed: switch to another first.')
  if (id === DEFAULT_PROFILE.id) throw new Error('The default profile cannot be removed.')
  if (!readProfiles().some((profile) => profile.id === id)) return
  await writeProfiles(readProfiles().filter((profile) => profile.id !== id))
  await fs.rm(path.join(baseDir, 'profiles', id), { recursive: true, force: true })
}

/**
 * The repositories to open the first time the app runs in the active profile:
 * those open when it was made. They are opened once, so they are taken off
 * the profile as they are handed over.
 */
export function takeOpeningTabs(): string[] {
  const tabs = active.openTabs ?? []
  if (tabs.length === 0) return []
  const next = { ...active, openTabs: undefined }
  active = next
  // Not written down in time, they are opened once more: no harm in that.
  writeProfiles(readProfiles().map((profile) => (profile.id === next.id ? next : profile))).catch(() => undefined)
  return tabs
}

/** Restart the app in another profile. Nothing comes back from it: the app quits. */
export function switchProfile(id: string): void {
  if (id === active.id) return
  const target = readProfiles().find((profile) => profile.id === id)
  if (!target) throw new Error('That profile no longer exists.')
  app.relaunch({ args: relaunchArgs(process.argv, app.isPackaged, target.id) })
  // A quit, not an exit: what runs in the background is stopped as it would be on any quit.
  app.quit()
}
