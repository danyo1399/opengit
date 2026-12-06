/** Hiding and soloing refs in the commit graph. `state/refVisibility` says what the graph then walks. */
import type { StoreApi } from 'zustand'
import { useApp } from '@renderer/state/appStore'
import type { RepoState } from '@renderer/state/repoStore'
import { covers, NO_VISIBILITY, saveRefVisibility, withAutoMode, type RefVisibility } from '@renderer/state/refVisibility'
import { samePath } from '@renderer/util/paths'

/** Keep cached worktree stores for the same repository aligned with `auto`. */
export function syncAutoModeAcrossRepo(store: StoreApi<RepoState>, auto: boolean): void {
  const commonDir = store.getState().info?.commonDir
  const repoStores = useApp.getState().repoStores
  if (!commonDir || !repoStores) return
  for (const other of Object.values(repoStores)) {
    if (other === store) continue
    const otherState = other.getState()
    const otherCommon = otherState.info?.commonDir
    if (!otherCommon || !samePath(otherCommon, commonDir)) continue
    const nextVisibility = withAutoMode(otherState.refVisibility, auto)
    if (nextVisibility === otherState.refVisibility) continue
    saveRefVisibility(otherState.path, nextVisibility)
    other.setState({ refVisibility: nextVisibility })
    void other.getState().refresh('refs')
  }
}

const change = (store: StoreApi<RepoState>, next: (current: RefVisibility) => RefVisibility): void => {
  const updated = next(store.getState().refVisibility)
  store.getState().setRefVisibility(updated)
  void store.getState().refresh('refs')
  syncAutoModeAcrossRepo(store, updated.auto)
}

const withoutCovered = (rules: readonly string[], name: string): string[] =>
  rules.filter((rule) => rule !== name && !covers([name], rule))

const withoutRelated = (rules: readonly string[], name: string): string[] =>
  rules.filter((rule) => !covers([rule], name) && !covers([name], rule))

export function setAutoMode(store: StoreApi<RepoState>, enabled: boolean): void {
  change(store, (current) => withAutoMode(current, enabled))
}

export function toggleAutoMode(store: StoreApi<RepoState>): void {
  setAutoMode(store, !store.getState().refVisibility.auto)
}

export function hideRef(store: StoreApi<RepoState>, name: string): void {
  change(store, (current) => ({
    auto: false,
    solo: withoutCovered(current.solo, name),
    hidden: [...withoutCovered(current.hidden, name), name],
  }))
}

/** Show a ref again, and with it anything a rule above it covered, such as a folder or remote hidden as a whole. */
export function showRef(store: StoreApi<RepoState>, name: string): void {
  change(store, (current) => ({
    auto: false,
    solo: withoutCovered(current.solo, name),
    hidden: withoutRelated(current.hidden, name),
  }))
}

export function soloRef(store: StoreApi<RepoState>, name: string): void {
  change(store, (current) => ({
    auto: false,
    hidden: withoutCovered(current.hidden, name),
    solo: [...withoutCovered(current.solo, name), name],
  }))
}

export function unsoloRef(store: StoreApi<RepoState>, name: string): void {
  change(store, (current) => ({ ...current, auto: false, solo: withoutRelated(current.solo, name) }))
}

/** Hide or show every branch, remote, tag or stash. One rule for the kind of ref covers them all. */
export function setKindHidden(store: StoreApi<RepoState>, kind: 'heads' | 'remotes' | 'tags' | 'stash', hidden: boolean): void {
  const prefix = `refs/${kind}`
  const others = (rules: readonly string[]): string[] => rules.filter((rule) => rule !== prefix && !rule.startsWith(`${prefix}/`))
  change(store, (current) => ({ ...current, auto: false, hidden: hidden ? [...others(current.hidden), prefix] : others(current.hidden) }))
}

export function showAllRefs(store: StoreApi<RepoState>): void {
  change(store, () => NO_VISIBILITY)
}
