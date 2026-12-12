import { Download } from 'lucide-react'
import { OPENGIT_GITHUB_URL, OPENGIT_RELEASES_URL } from '@shared/aboutInfo'
import type { UpdateState } from '@shared/types'
import { api, errorMessage } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import { useRunningChats } from '@renderer/state/runningAgentsStore'
import { toast, useUi } from '@renderer/state/uiStore'

let progressToastId: number | null = null
let downloadToastCreatedForRun = false
let cancelDeferredPrompt: (() => void) | null = null

function dismissProgressToast(): void {
  if (progressToastId !== null) {
    useUi.getState().dismissToast(progressToastId)
  }
  progressToastId = null
  downloadToastCreatedForRun = false
}

function activeWorkloadSummary(): string | null {
  const { repoStores } = useApp.getState()
  const activeChats = Object.keys(useRunningChats.getState().sessions).length
  const openTerminals = Object.values(repoStores).reduce(
    (count, store) => count + store.getState().terminals.filter((tab) => tab.exitCode === null).length,
    0,
  )
  const parts = [
    activeChats > 0 ? `${activeChats} active agent ${activeChats === 1 ? 'chat' : 'chats'}` : '',
    openTerminals > 0 ? `${openTerminals} open ${openTerminals === 1 ? 'terminal' : 'terminals'}` : '',
  ].filter(Boolean)
  if (parts.length === 0) return null
  return `Restarting now will stop ${parts.join(' and ')}.`
}

function schedulePromptUpdateAction(): void {
  cancelDeferredPrompt?.()
  cancelDeferredPrompt = null

  if (useUi.getState().dialog === null) {
    void promptUpdateAction()
    return
  }

  const unsub = useUi.subscribe((uiState) => {
    if (uiState.dialog !== null) return
    unsub()
    if (cancelDeferredPrompt === unsub) cancelDeferredPrompt = null
    const latest = useApp.getState().updateState
    const oneClickUpdates = useApp.getState().settings.previewFeatures.oneClickUpdates
    if (
      (latest.status === 'downloaded' && oneClickUpdates) ||
      (latest.status === 'available' && (!latest.autoUpdate || latest.manualOnly || !oneClickUpdates))
    ) {
      void promptUpdateAction()
    }
  })
  cancelDeferredPrompt = unsub
}

function isPrereleaseVersion(version: string | undefined): boolean {
  if (!version) return false
  return /^\d+\.\d+\.\d+-[0-9A-Za-z.-]+/.test(version.trim().replace(/^[vV]/, ''))
}

const RELEASES_PREFIX = `${OPENGIT_GITHUB_URL}/`

/** Return the validated GitHub release URL for `state`, falling back to the latest releases page. */
export function latestReleaseUrl(state: Pick<UpdateState, 'releaseUrl'>): string {
  if (!state.releaseUrl) return OPENGIT_RELEASES_URL
  try {
    const parsed = new URL(state.releaseUrl)
    if (parsed.protocol === 'https:' && parsed.origin === 'https://github.com' && parsed.href.startsWith(RELEASES_PREFIX)) {
      return parsed.toString()
    }
  } catch {
    // Fall back below.
  }
  return OPENGIT_RELEASES_URL
}

/** Open the latest GitHub release page in the user's browser. */
export async function openLatestRelease(): Promise<void> {
  const url = latestReleaseUrl(useApp.getState().updateState)
  try {
    await api.app.openExternal(url)
  } catch (error) {
    toast('error', 'Could not open releases page', errorMessage(error))
  }
}

/** Open the review & confirmation dialog for a pending update. */
export async function promptUpdateAction(): Promise<void> {
  const update = useApp.getState().updateState
  const oneClickUpdates = useApp.getState().settings.previewFeatures.oneClickUpdates
  const versionLabel = update.version ? `opengit ${update.version}` : 'the new version'
  const rcNote = isPrereleaseVersion(update.version) ? ' This is a release candidate build.' : ''
  const notesBody = (
    <>
      {update.releaseNotes && <div className="og-update-dialog__notes selectable">{update.releaseNotes}</div>}
    </>
  )

  if (update.status === 'downloaded' && oneClickUpdates) {
    const warning = activeWorkloadSummary()
    await useUi.getState().showDialog({
      title: `Restart to update to ${versionLabel}?`,
      icon: Download,
      width: 'md',
      description: `The update is downloaded and ready to install.${rcNote}`,
      body: (
        <>
          {warning && (
            <div className="og-update-dialog__warning" role="note">
              {warning}
            </div>
          )}
          {notesBody}
        </>
      ),
      submitLabel: 'Restart now',
      cancelLabel: 'Later',
      onSubmit: () => {
        void api.app.installUpdate()
      },
    })
    return
  }

  if (update.status === 'available') {
    if (update.manualOnly || !oneClickUpdates) {
      await useUi.getState().showDialog({
        title: `${versionLabel} is available`,
        icon: Download,
        width: 'md',
        description: `Open the GitHub Releases page to download and install the latest version.${rcNote}`,
        body: update.releaseNotes ? notesBody : undefined,
        submitLabel: 'Open releases page',
        cancelLabel: 'Later',
        onSubmit: async () => {
          await openLatestRelease()
        },
      })
      return
    }

    await useUi.getState().showDialog({
      title: `${versionLabel} is available`,
      icon: Download,
      width: 'md',
      description: `Download this update in the background? You will be asked before restarting.${rcNote}`,
      body: update.releaseNotes ? notesBody : undefined,
      submitLabel: 'Download & update',
      cancelLabel: 'Later',
      onSubmit: () => {
        // Fire-and-forget so the dialog closes right away while progress toasts track the download.
        void api.app.downloadUpdate()
      },
    })
  }
}

export function formatRollbackToast(state: UpdateState): { title: string; detail?: string } {
  const title =
    state.failedVersion && state.previousVersion
      ? `Update to ${state.failedVersion} failed — rolled back to ${state.previousVersion}`
      : state.previousVersion
        ? `Update failed — rolled back to ${state.previousVersion}`
        : 'Update failed — rolled back to previous version'
  return state.error ? { title, detail: state.error } : { title }
}

let initialNotificationHandled = false

/** Surface any pending rollback or user-initiated update error reported at startup. */
export function notifyInitialUpdateState(initial: UpdateState): void {
  if (initialNotificationHandled) return
  initialNotificationHandled = true
  if (initial.status === 'rolled-back') {
    const { title, detail } = formatRollbackToast(initial)
    toast('error', title, detail)
    return
  }
  if (initial.status === 'error' && initial.userInitiated) {
    toast('error', initial.version ? 'Update failed' : 'Update check failed', initial.error)
  }
}

/**
 * Centralized handler for `update:state` events broadcast from the main process.
 * Owns all updater toasts and confirmation prompts so no UI surface double-toasts.
 */
export function handleUpdateState(next: UpdateState): void {
  useApp.getState().setUpdateState(next)

  if (next.status !== 'downloading') {
    dismissProgressToast()
  }

  if (!next.userInitiated) return
  const oneClickUpdates = useApp.getState().settings.previewFeatures.oneClickUpdates

  switch (next.status) {
    case 'downloading': {
      const target = next.version ? `opengit ${next.version}` : 'update'
      const message = `Downloading ${target}… ${next.percent ?? 0}%`
      if (!downloadToastCreatedForRun) {
        downloadToastCreatedForRun = true
        progressToastId = useUi.getState().pushToast({ kind: 'info', message, sticky: true })
      } else if (progressToastId !== null && useUi.getState().toasts.some((item) => item.id === progressToastId)) {
        useUi.getState().updateToast(progressToastId, { message })
      }
      break
    }
    case 'downloaded':
      if (oneClickUpdates) schedulePromptUpdateAction()
      break
    case 'available':
      if (!next.autoUpdate || next.manualOnly || !oneClickUpdates) schedulePromptUpdateAction()
      break
    case 'up-to-date':
      toast('info', "You're up to date")
      break
    case 'disabled':
      toast(
        'info',
        next.disabledReason === 'env'
          ? 'Updates are disabled by environment configuration'
          : 'Updates are disabled in development builds',
      )
      break
    case 'rolled-back': {
      const { title, detail } = formatRollbackToast(next)
      toast('error', title, detail)
      break
    }
    case 'error':
      toast('error', next.version ? 'Update failed' : 'Update check failed', next.error)
      break
  }
}

/** Trigger an update check, or open the confirmation dialog if an update is already pending. */
export function triggerUpdateAction(): void {
  const { status } = useApp.getState().updateState
  if (status === 'downloaded' || status === 'available') {
    void promptUpdateAction()
    return
  }
  checkForUpdatesNow()
}

/** Run an explicit user-initiated update check. Feedback comes via `handleUpdateState`. */
export function checkForUpdatesNow(): void {
  void api.app.checkForUpdates().catch(() => undefined)
}

/** Persist the app-wide automatic background download toggle. */
export async function setAutoUpdateEnabled(enabled: boolean): Promise<void> {
  try {
    const next = await api.app.setAutoUpdate(enabled)
    useApp.getState().setUpdateState(next)
  } catch (error) {
    toast('error', 'Could not update setting', errorMessage(error))
  }
}

/** Persist the app-wide release-candidate opt-in toggle. */
export async function setReceiveReleaseCandidatesEnabled(enabled: boolean): Promise<void> {
  try {
    const next = await api.app.setReceiveReleaseCandidates(enabled)
    useApp.getState().setUpdateState(next)
  } catch (error) {
    toast('error', 'Could not update setting', errorMessage(error))
  }
}
