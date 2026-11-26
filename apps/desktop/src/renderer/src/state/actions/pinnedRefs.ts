/** Pinning and unpinning branches to the leftmost lanes of the commit graph. */
import type { StoreApi } from 'zustand'
import type { RepoState } from '@renderer/state/repoStore'
import { withoutPinned, withPinned } from '@renderer/state/pinnedRefs'

export function pinRef(store: StoreApi<RepoState>, name: string): void {
  store.getState().setPinnedRefs(withPinned(store.getState().pinnedRefs, name))
}

export function unpinRef(store: StoreApi<RepoState>, name: string): void {
  store.getState().setPinnedRefs(withoutPinned(store.getState().pinnedRefs, name))
}
