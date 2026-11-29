/** Profiles: making, changing, removing and switching them, and opening them beside this one. */
import type { Profile, ProfileInput } from '@shared/profiles'
import { profileInputError } from '@shared/profiles'
import { api, errorMessage } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import { toast } from '@renderer/state/uiStore'
import { confirm } from '@renderer/ui/confirm'
import type { FieldValues } from '@renderer/ui/dialogs'
import { prompt } from '@renderer/ui/prompt'

const refresh = () => useApp.getState().refreshProfiles()

/** The repositories open in tabs, for a new profile to open the first time the app runs in it. */
const openTabs = (): string[] => useApp.getState().tabs.flatMap((tab) => (tab.kind === 'repo' ? [tab.repoPath] : []))

const answersOf = (values: FieldValues): ProfileInput => ({
  name: String(values.name ?? '').trim(),
  authorName: String(values.authorName ?? '').trim(),
  email: String(values.email ?? '').trim(),
  syncGitconfig: Boolean(values.syncGitconfig),
})

/** Ask what a profile is called and who it commits as. Resolves with the answers, or null when set aside. */
async function profileForm(profile: Profile | null): Promise<ProfileInput | null> {
  const others = useApp
    .getState()
    .profiles.profiles.filter((item) => item.id !== profile?.id)
    .map((item) => item.name)
  return prompt<ProfileInput>({
    title: profile ? `Edit "${profile.name}"` : 'New profile',
    description: 'A profile keeps its own preferences, recent repositories, favorites and open tabs. Its author name and email are who opengit and its terminals commit as while it runs in the profile.',
    fields: [
      { name: 'name', type: 'text', label: 'Profile name', value: profile?.name ?? '', autoFocus: true },
      { name: 'authorName', type: 'text', label: 'Author name', value: profile?.authorName ?? '' },
      { name: 'email', type: 'text', label: 'Email', value: profile?.email ?? '' },
      {
        name: 'syncGitconfig',
        type: 'checkbox',
        label: 'Keep my .gitconfig updated with my profile info',
        hint: 'Also write them to your global .gitconfig whenever opengit runs in this profile, so that git outside opengit commits as them too. Leave it off for profiles you run side by side.',
        value: profile?.syncGitconfig ?? false,
      },
    ],
    submitLabel: profile ? 'Save' : 'Create profile',
    validate: (values) => profileInputError(answersOf(values), others),
    onSubmit: answersOf,
  })
}

export async function newProfile(): Promise<void> {
  const input = await profileForm(null)
  if (!input) return
  try {
    const profile = await api.app.createProfile(input, openTabs())
    await refresh()
    toast('success', `Profile "${profile.name}" created`, 'Switch to it to run opengit in it. What is open now is opened there too.')
  } catch (cause) {
    toast('error', 'Could not create the profile', errorMessage(cause))
  }
}

export async function editProfile(profile: Profile): Promise<void> {
  const input = await profileForm(profile)
  if (!input) return
  const inUse = profile.id === useApp.getState().profiles.current
  try {
    await api.app.updateProfile(profile.id, input)
    await refresh()
    if (inUse && input.syncGitconfig) toast('success', 'Profile saved', 'Your global .gitconfig now names this identity.')
  } catch (cause) {
    toast('error', 'Could not save the profile', errorMessage(cause))
  }
}

export async function removeProfile(profile: Profile): Promise<void> {
  const confirmed = await confirm({
    title: `Remove the profile "${profile.name}"?`,
    description: 'Its preferences, recent repositories, favorites and open tabs go with it. Nothing in a repository changes.',
    confirmLabel: 'Remove',
    danger: true,
  })
  if (!confirmed) return
  try {
    await api.app.deleteProfile(profile.id)
    await refresh()
  } catch (cause) {
    toast('error', 'Could not remove the profile', errorMessage(cause))
  }
}

/** Restart the app in `profile`, once what that comes to has been said. */
export async function switchProfile(profile: Profile): Promise<void> {
  const confirmed = await confirm({
    title: `Switch to the profile "${profile.name}"?`,
    description: 'opengit restarts in it, with its own preferences, repositories and open tabs. Terminals open now are closed.',
    confirmLabel: 'Restart',
  })
  if (!confirmed) return
  try {
    await api.app.switchProfile(profile.id)
  } catch (cause) {
    toast('error', 'Could not switch profile', errorMessage(cause))
  }
}

/** Run opengit in `profile` too, in a copy of its own beside this one; one running in it already comes to the front. */
export async function openProfileWindow(profile: Profile): Promise<void> {
  try {
    await api.app.openProfileWindow(profile.id)
  } catch (cause) {
    toast('error', `Could not open "${profile.name}"`, errorMessage(cause))
  }
}
