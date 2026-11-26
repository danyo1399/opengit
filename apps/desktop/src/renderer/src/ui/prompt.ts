import type { DialogResult, DialogOptions } from './dialogs'
import { useUi } from '@renderer/state/uiStore'

/**
 * Open a modal dialog. Resolves with what `onSubmit` returned, the value of
 * the chosen option, or null when the dialog is dismissed.
 */
export function prompt<R>(options: DialogOptions<R>): Promise<R | null> {
  return useUi.getState().showDialog(options as DialogOptions<DialogResult>) as Promise<R | null>
}
