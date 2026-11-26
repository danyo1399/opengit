import type { StoreApi } from 'zustand'
import { reportError } from '@renderer/state/run'
import type { RepoState } from '@renderer/state/repoStore'
import { toast } from '@renderer/state/uiStore'
import { confirm } from '@renderer/ui/confirm'

/** Undo the most recent action, after telling the user what undoing does. */
export async function undoLast(store: StoreApi<RepoState>): Promise<void> {
  const entry = store.getState().undoStack.at(-1)
  if (!entry) return
  const confirmed = await confirm({ title: `Undo: ${entry.label}`, description: entry.description, confirmLabel: 'Undo' })
  if (!confirmed) return
  store.getState().popUndo()
  try {
    await entry.undo()
    store.setState((state) => ({ redoStack: [...state.redoStack, entry] }))
    toast('success', `Undid: ${entry.label}`)
  } catch (error) {
    reportError(error, `Undo ${entry.label}`)
    store.getState().putBackUndo(entry)
  }
}

/** Redo the most recently undone action. */
export async function redoLast(store: StoreApi<RepoState>): Promise<void> {
  const entry = store.getState().popRedo()
  if (!entry) return
  try {
    await entry.redo()
    // Redoing re-adds the action to the undo history without clearing the rest of the redo stack.
    store.setState((state) => ({ undoStack: [...state.undoStack, entry] }))
    toast('success', `Redid: ${entry.label}`)
  } catch (error) {
    reportError(error, `Redo ${entry.label}`)
    store.getState().pushRedo(entry)
  }
}
