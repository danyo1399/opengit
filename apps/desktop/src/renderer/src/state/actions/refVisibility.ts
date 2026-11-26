/** Hiding and soloing refs in the commit graph. `state/refVisibility` says what the graph then walks. */
import type { StoreApi } from 'zustand'
import type { RepoState } from '@renderer/state/repoStore'
import { covers, type RefVisibility } from '@renderer/state/refVisibility'

const change = (store: StoreApi<RepoState>, next: (current: RefVisibility) => RefVisibility): void => {
  store.getState().setRefVisibility(next(store.getState().refVisibility))
  void store.getState().refresh('refs')
}

const without = (rules: readonly string[], ...gone: string[]): string[] => rules.filter((rule) => !gone.includes(rule))

export function hideRef(store: StoreApi<RepoState>, name: string): void {
  change(store, (current) => ({ solo: without(current.solo, name), hidden: [...without(current.hidden, name), name] }))
}

/** Show a ref again, and with it anything a rule above it covered, such as a remote hidden as a whole. */
export function showRef(store: StoreApi<RepoState>, name: string): void {
  change(store, (current) => ({ solo: without(current.solo, name), hidden: current.hidden.filter((rule) => !covers([rule], name)) }))
}

export function soloRef(store: StoreApi<RepoState>, name: string): void {
  change(store, (current) => ({ hidden: without(current.hidden, name), solo: [...without(current.solo, name), name] }))
}

export function unsoloRef(store: StoreApi<RepoState>, name: string): void {
  change(store, (current) => ({ ...current, solo: without(current.solo, name) }))
}

/** Hide or show every branch, remote, tag or stash. One rule for the kind of ref covers them all. */
export function setKindHidden(store: StoreApi<RepoState>, kind: 'heads' | 'remotes' | 'tags' | 'stash', hidden: boolean): void {
  const prefix = `refs/${kind}`
  const others = (rules: readonly string[]): string[] => rules.filter((rule) => rule !== prefix && !rule.startsWith(`${prefix}/`))
  change(store, (current) => ({ ...current, hidden: hidden ? [...others(current.hidden), prefix] : others(current.hidden) }))
}

export function showAllRefs(store: StoreApi<RepoState>): void {
  change(store, () => ({ hidden: [], solo: [] }))
}
