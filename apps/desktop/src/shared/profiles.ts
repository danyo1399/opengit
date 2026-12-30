/**
 * Profiles: separate preferences, repositories and open tabs, and a git
 * identity of one's own, for different contexts such as work and one's own
 * projects. Each profile keeps everything in a folder of its own. A copy of
 * the app runs in one profile: switching restarts it into another, and other
 * profiles can be opened beside it, each in a copy of its own.
 */
import { slug } from './slug'


export interface Profile {
  id: string
  name: string
  /** Who commits are made as while the global .gitconfig is kept in step with this profile. */
  authorName: string
  email: string
  /** Keep the global .gitconfig's user.name and user.email as this profile's, from when the app next runs in it. */
  syncGitconfig: boolean
}

export interface ProfileInput {
  name: string
  authorName: string
  email: string
  syncGitconfig: boolean
}

/** What may change in a profile. Its id stays: it is the name of its folder. */
export type ProfilePatch = Partial<ProfileInput>

export interface ProfileList {
  /** The id of the profile the app runs in. */
  current: string
  /** Every profile, the default one first. */
  profiles: Profile[]
}

/** The profile everything was kept in before there were profiles: its folder is the base folder itself. */
export const DEFAULT_PROFILE: Profile = { id: 'default', name: 'Default', authorName: '', email: '', syncGitconfig: false }

/** The switch on the command line that starts the app in a profile. */
const PROFILE_SWITCH = '--opengit-profile='

/** What is wrong with a profile's details, or nothing. `namesTaken` are the names of the other profiles. */
export function profileInputError(input: ProfileInput, namesTaken: readonly string[]): string | undefined {
  const name = input.name.trim()
  if (!name) return 'Enter a name for the profile.'
  if (namesTaken.some((taken) => taken.trim().toLowerCase() === name.toLowerCase())) return `There is already a profile named "${name}".`
  if (input.email.trim() && !/^[^\s@]+@[^\s@]+$/.test(input.email.trim())) return 'Enter an email address, or nothing.'
  if (input.syncGitconfig && !(input.authorName.trim() && input.email.trim())) return 'To keep .gitconfig updated, give both an author name and an email.'
  return undefined
}

/** Whether `id` is one a profile can have. It is the name of a folder, so nothing more than small letters, digits and dashes. */
export function isProfileId(id: string): boolean {
  return id.length <= 64 && /^[a-z0-9][a-z0-9-]*$/.test(id)
}

/** The id of a new profile from its name: readable, and one no other profile has. */
export function profileIdOf(name: string, idsTaken: readonly string[]): string {
  const base = slug(name).slice(0, 40) || 'profile-new'
  if (!idsTaken.includes(base)) return base
  for (let count = 2; ; count++) if (!idsTaken.includes(`${base}-${count}`)) return `${base}-${count}`
}

/** The profile the command line starts the app in, or none. */
export function profileArg(argv: readonly string[]): string | undefined {
  const named = argv.find((item) => item.startsWith(PROFILE_SWITCH))
  const id = named?.slice(PROFILE_SWITCH.length)
  return id && isProfileId(id) ? id : undefined
}

/**
 * The arguments that start the app again in the profile `id`.
 *
 * Switches come and go and are not always up front, so they are filtered out
 * rather than skipped by position. In development the entry script is the
 * first positional argument; a packaged app has no such argument.
 */
export function relaunchArgs(argv: readonly string[], packaged: boolean, id: string): string[] {
  const positional = argv.slice(1).filter((item) => !item.startsWith('-') && item.trim() !== '')
  return [...(packaged ? [] : positional.slice(0, 1)), `${PROFILE_SWITCH}${id}`]
}

/** What the app's primary window is called: with the profile's name, so copies side by side are told apart, where there is more than one. */
export function windowTitle({ current, profiles }: ProfileList, appTitle = 'opengit'): string {
  const profile = profiles.find((item) => item.id === current)
  return profile && profiles.length > 1 ? `${appTitle} — ${profile.name}` : appTitle
}

/** What the app's Bots window is called: `Bots — opengit` for single-profile setups, or `Bots — <profile>` when multiple profiles exist. */
export function botsWindowTitle({ current, profiles }: ProfileList, appTitle = 'opengit'): string {
  const profile = profiles.find((item) => item.id === current)
  return profile && profiles.length > 1 ? `Bots — ${profile.name}` : `Bots — ${appTitle}`
}

/** Who a profile commits as, where it says: `Ada Lovelace <ada@example.com>`. */
export function profileIdentity(profile: Profile): string {
  return [profile.authorName.trim(), profile.email.trim() && `<${profile.email.trim()}>`].filter(Boolean).join(' ')
}

/** A profile as it is listed: its name, and who it commits as. */
export function profileLabel(profile: Profile): string {
  const identity = profileIdentity(profile)
  return identity ? `${profile.name} — ${identity}` : profile.name
}

/** The two initials a profile is shown by, of who commits as; else of its name. */
export function profileInitials(profile: Profile): string {
  return (profile.authorName.trim() || profile.name)
    .split(/\s+/)
    .slice(0, 2)
    .map((word) => Array.from(word)[0]?.toUpperCase() ?? '')
    .join('')
}
