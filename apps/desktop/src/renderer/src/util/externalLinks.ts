/**
 * Shared renderer helper for opening external `http(s)` URLs in the system
 * browser with consistent error-toast reporting and no unhandled rejections.
 */
import { api, errorMessage } from '@renderer/api/client'
import { toast } from '@renderer/state/uiStore'

/**
 * Open an external web URL via the main-process handoff, surfacing any failure
 * as a visible error toast. Returns `true` on success and `false` on failure.
 */
export async function openExternalUrl(url: string, errorTitle = 'Could not open link'): Promise<boolean> {
  try {
    await api.app.openExternal(url)
    return true
  } catch (error) {
    toast('error', errorTitle, errorMessage(error))
    return false
  }
}
