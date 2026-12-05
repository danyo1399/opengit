/** Pinning and unpinning branches to the leftmost lanes of the commit graph. */
import type { StoreApi } from 'zustand'
import { useApp } from '@renderer/state/appStore'
import type { RepoState } from '@renderer/state/repoStore'
import { withoutPinned, withPinned } from '@renderer/state/pinnedRefs'
import { samePath } from '@renderer/util/paths'

function applyPinnedRefs(store: StoreApi<RepoState>, next: readonly string[]): void {
  store.getState().setPinnedRefs(next)
  if (store.getState().refVisibility.auto) void store.getState().refresh('refs')

  const commonDir = store.getState().info?.commonDir
  if (!commonDir) return
  for (const other of Object.values(useApp.getState().repoStores)) {
    if (other === store) continue
    const otherCommon = other.getState().info?.commonDir
    if (!otherCommon || !samePath(otherCommon, commonDir)) continue
    other.setState({ pinnedRefs: [...next] })
    if (other.getState().refVisibility.auto) void other.getState().refresh('refs')
  }
}

export function pinRef(store: StoreApi<RepoState>, name: string): void {
  applyPinnedRefs(store, withPinned(store.getState().pinnedRefs, name))
}

export function unpinRef(store: StoreApi<RepoState>, name: string): void {
  applyPinnedRefs(store, withoutPinned(store.getState().pinnedRefs, name))
}
