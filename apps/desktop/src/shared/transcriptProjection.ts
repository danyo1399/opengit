/**
 * Incremental transcript projections and bounded-interval stream delta coalescing.
 *
 * Shared between the Electron main process, Desktop renderer, Remote Web client,
 * and Node unit tests (zero React, DOM, Electron, or Node-only dependencies).
 */
import {
  collectLinkedOutgoingToolCallIds,
  isRoutineTriggerItem,
  isSuppressedLinkedOutgoingTool,
  transcriptItemKey,
  type AgentChatEvent,
  type AgentTranscript,
  type AgentTranscriptItem,
  type VisibleTranscriptEntry,
} from './agentChat'

// ---------------------------------------------------------------------------
// Change-hint tracking for O(1) incremental transcript projections
// ---------------------------------------------------------------------------

export type TranscriptItemsChangeHint =
  | {
      readonly kind: 'update-from'
      readonly prev: readonly AgentTranscriptItem[]
      readonly fromIndex: number
    }
  | {
      readonly kind: 'prepend'
      readonly prev: readonly AgentTranscriptItem[]
      readonly addedCount: number
    }

const transcriptItemsChangeHints = new WeakMap<readonly AgentTranscriptItem[], TranscriptItemsChangeHint>()

/**
 * Record how `next` was derived from `prev` so incremental projections can
 * update only the changed slice instead of rescanning the full transcript.
 */
export function recordTranscriptItemsChange(
  next: readonly AgentTranscriptItem[],
  hint: TranscriptItemsChangeHint,
): void {
  if (next === hint.prev) return
  transcriptItemsChangeHints.set(next, hint)
}

/** Retrieve the recorded derivation hint for a transcript items array, if any. */
export function getTranscriptItemsChange(
  items: readonly AgentTranscriptItem[],
): TranscriptItemsChangeHint | undefined {
  return transcriptItemsChangeHints.get(items)
}

const MAX_HINT_HOPS = 16

type ResolvedChange =
  | { kind: 'update-from'; fromIndex: number }
  | { kind: 'prepend'; addedCount: number }
  | null

/**
 * Walk recorded derivation hints backwards (up to `MAX_HINT_HOPS`) to find how
 * `next` relates to `prev`. Returns `null` if unrelated or too many hops apart.
 */
function resolveChangePath(
  prev: readonly AgentTranscriptItem[],
  next: readonly AgentTranscriptItem[],
): ResolvedChange {
  let cursor = next
  let minUpdateFrom = Number.POSITIVE_INFINITY
  let totalPrepend = 0
  let sawUpdate = false
  let sawPrepend = false

  for (let hop = 0; hop < MAX_HINT_HOPS; hop++) {
    const hint = transcriptItemsChangeHints.get(cursor)
    if (!hint) return null
    if (hint.kind === 'update-from') {
      sawUpdate = true
      if (sawPrepend) {
        // Mixed prepend + earlier update: fall back to full scan for simplicity and exactness.
        return null
      }
      if (hint.fromIndex < minUpdateFrom) minUpdateFrom = hint.fromIndex
    } else {
      sawPrepend = true
      if (sawUpdate) {
        return null
      }
      totalPrepend += hint.addedCount
    }
    if (hint.prev === prev) {
      if (sawUpdate) return { kind: 'update-from', fromIndex: minUpdateFrom }
      if (sawPrepend) return { kind: 'prepend', addedCount: totalPrepend }
      return null
    }
    cursor = hint.prev
  }
  return null
}

// ---------------------------------------------------------------------------
// Per-item classification bitflags
// ---------------------------------------------------------------------------

const FLAG_VISIBLE = 1
const FLAG_HIDDEN = 2
const FLAG_PENDING_APPROVAL = 4
const FLAG_RUNNING_TOOL = 8

function isItemPendingApproval(item: AgentTranscriptItem): boolean {
  return (
    (item.kind === 'approval' && item.answer === 'pending') ||
    (item.kind === 'tool' && item.approval?.answer === 'pending')
  )
}

function isItemRunningTool(
  item: AgentTranscriptItem,
  linkedToolCallIds: ReadonlySet<string>,
): boolean {
  return (
    item.kind === 'tool' &&
    item.status === 'running' &&
    !isSuppressedLinkedOutgoingTool(item, linkedToolCallIds)
  )
}

function isLinkedOutgoingItem(
  item: AgentTranscriptItem,
): item is Extract<AgentTranscriptItem, { kind: 'outgoing_bot_message' | 'outgoing_cli_agent_message' }> & {
  toolCallId: string
} {
  return (
    (item.kind === 'outgoing_bot_message' || item.kind === 'outgoing_cli_agent_message') &&
    Boolean(item.toolCallId)
  )
}

function getLookupId(item: AgentTranscriptItem): string | null {
  return (item.kind === 'user' ||
    item.kind === 'assistant' ||
    item.kind === 'notification' ||
    item.kind === 'outgoing_bot_message' ||
    item.kind === 'outgoing_cli_agent_message') &&
    item.id
    ? item.id
    : null
}

function getVisibleMessageId(item: AgentTranscriptItem): string | null {
  return (item.kind === 'user' ||
    item.kind === 'assistant' ||
    item.kind === 'notice' ||
    item.kind === 'notification' ||
    item.kind === 'outgoing_bot_message' ||
    item.kind === 'outgoing_cli_agent_message') &&
    item.id
    ? item.id
    : null
}

interface SingleItemProjection {
  entry: VisibleTranscriptEntry | null
  flags: number
}

function projectBotSingleItem(
  item: AgentTranscriptItem,
  index: number,
  showThinkingAndTools: boolean,
  linkedToolCallIds: ReadonlySet<string>,
): SingleItemProjection {
  let flags = 0
  if (isItemPendingApproval(item)) flags |= FLAG_PENDING_APPROVAL
  if (isItemRunningTool(item, linkedToolCallIds)) flags |= FLAG_RUNNING_TOOL

  if (item.kind === 'tool' && isSuppressedLinkedOutgoingTool(item, linkedToolCallIds)) {
    return { entry: null, flags }
  }

  if (showThinkingAndTools) {
    flags |= FLAG_VISIBLE
    return {
      entry: {
        item,
        index,
        showThinking: item.kind === 'assistant' && Boolean(item.thinking || item.thinkingActive),
      },
      flags,
    }
  }

  switch (item.kind) {
    case 'user':
      if (isRoutineTriggerItem(item)) {
        flags |= FLAG_HIDDEN
        return { entry: null, flags }
      }
      flags |= FLAG_VISIBLE
      return { entry: { item, index, showThinking: false }, flags }
    case 'notice':
    case 'notification':
    case 'outgoing_bot_message':
    case 'outgoing_cli_agent_message':
      flags |= FLAG_VISIBLE
      return { entry: { item, index, showThinking: false }, flags }
    case 'assistant': {
      if (item.thinking || item.thinkingActive) flags |= FLAG_HIDDEN
      if (item.text.trim() || item.error || item.attachments?.length) {
        flags |= FLAG_VISIBLE
        return { entry: { item, index, showThinking: false }, flags }
      }
      return { entry: null, flags }
    }
    case 'tool': {
      const waiting = item.approval?.answer === 'pending'
      const denied = item.approval?.answer === 'denied'
      const failedApproval = item.approval !== undefined && item.status === 'error'
      if (waiting || denied || failedApproval) {
        flags |= FLAG_VISIBLE
        return { entry: { item, index, showThinking: false }, flags }
      }
      flags |= FLAG_HIDDEN
      return { entry: null, flags }
    }
    case 'approval': {
      if (item.answer === 'pending' || item.answer === 'denied') {
        flags |= FLAG_VISIBLE
        return { entry: { item, index, showThinking: false }, flags }
      }
      flags |= FLAG_HIDDEN
      return { entry: null, flags }
    }
  }
}

function projectAgentSingleItem(
  item: AgentTranscriptItem,
  index: number,
  minimal: boolean,
  linkedToolCallIds: ReadonlySet<string>,
): SingleItemProjection {
  let flags = 0
  if (isItemPendingApproval(item)) flags |= FLAG_PENDING_APPROVAL
  if (isItemRunningTool(item, linkedToolCallIds)) flags |= FLAG_RUNNING_TOOL

  if (item.kind === 'tool' && isSuppressedLinkedOutgoingTool(item, linkedToolCallIds)) {
    return { entry: null, flags }
  }

  if (!minimal) {
    flags |= FLAG_VISIBLE
    return {
      entry: {
        item,
        index,
        showThinking: item.kind === 'assistant' && Boolean(item.thinking || item.thinkingActive),
      },
      flags,
    }
  }

  switch (item.kind) {
    case 'user':
    case 'notice':
    case 'notification':
    case 'outgoing_bot_message':
    case 'outgoing_cli_agent_message':
      flags |= FLAG_VISIBLE
      return { entry: { item, index, showThinking: false }, flags }
    case 'assistant': {
      const showThinking = Boolean(item.thinkingActive)
      if (showThinking || item.text || item.error || item.attachments?.length) {
        flags |= FLAG_VISIBLE
        return { entry: { item, index, showThinking }, flags }
      }
      return { entry: null, flags }
    }
    case 'tool': {
      const waiting = item.approval?.answer === 'pending'
      const active = item.status === 'running' && item.approval?.answer !== 'denied'
      if (waiting || active) {
        flags |= FLAG_VISIBLE
        return { entry: { item, index, showThinking: false }, flags }
      }
      return { entry: null, flags }
    }
    case 'approval':
      if (item.answer === 'pending') {
        flags |= FLAG_VISIBLE
        return { entry: { item, index, showThinking: false }, flags }
      }
      return { entry: null, flags }
  }
}

function formatEntryKey(keyPrefix: string, item: AgentTranscriptItem, index: number): string {
  const base = transcriptItemKey(item, index)
  return keyPrefix ? `${keyPrefix}:${base}` : base
}

// ---------------------------------------------------------------------------
// Incremental Bot transcript projection
// ---------------------------------------------------------------------------

export interface IncrementalBotTranscriptProjection {
  readonly sourceItems: readonly AgentTranscriptItem[]
  readonly showThinkingAndTools: boolean
  readonly keyPrefix: string
  readonly entries: readonly VisibleTranscriptEntry[]
  /** Stable per-visible-entry keys maintained incrementally alongside `entries`. */
  readonly keys: readonly string[]
  readonly hiddenCount: number
  /** O(1) lookup of persisted user/assistant items by string message ID. */
  readonly itemById: ReadonlyMap<string, AgentTranscriptItem>
  /** O(1) lookup of visible entry index by string message ID. */
  readonly visibleIndexByMessageId: ReadonlyMap<string, number>
  /** Incremental counts for O(1) activeTranscriptStatus evaluation. */
  readonly pendingApprovalCount: number
  readonly runningToolCount: number
  /** Tool call IDs referenced by `outgoing_bot_message` items for linked tool-chip suppression. */
  readonly _linkedToolCallIds: ReadonlySet<string>
  /** Internal compact per-source-index flags. */
  readonly _flags: Uint8Array
}

export const EMPTY_BOT_INCREMENTAL_PROJECTION: IncrementalBotTranscriptProjection = {
  sourceItems: [],
  showThinkingAndTools: false,
  keyPrefix: '',
  entries: [],
  keys: [],
  hiddenCount: 0,
  itemById: new Map(),
  visibleIndexByMessageId: new Map(),
  pendingApprovalCount: 0,
  runningToolCount: 0,
  _linkedToolCallIds: new Set(),
  _flags: new Uint8Array(0),
}

function buildFullBotProjection(
  items: readonly AgentTranscriptItem[],
  showThinkingAndTools: boolean,
  keyPrefix: string,
): IncrementalBotTranscriptProjection {
  const linkedToolCallIds = collectLinkedOutgoingToolCallIds(items)
  const entries: VisibleTranscriptEntry[] = []
  const keys: string[] = []
  const itemById = new Map<string, AgentTranscriptItem>()
  const visibleIndexByMessageId = new Map<string, number>()
  const flagsArr = new Uint8Array(items.length)
  let hiddenCount = 0
  let pendingApprovalCount = 0
  let runningToolCount = 0

  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    const lookupId = getLookupId(item)
    if (lookupId) itemById.set(lookupId, item)

    const { entry, flags } = projectBotSingleItem(item, i, showThinkingAndTools, linkedToolCallIds)
    flagsArr[i] = flags
    if (flags & FLAG_HIDDEN) hiddenCount++
    if (flags & FLAG_PENDING_APPROVAL) pendingApprovalCount++
    if (flags & FLAG_RUNNING_TOOL) runningToolCount++
    if (entry) {
      const visibleIdx = entries.length
      entries.push(entry)
      keys.push(formatEntryKey(keyPrefix, item, i))
      const msgId = getVisibleMessageId(item)
      if (msgId) visibleIndexByMessageId.set(msgId, visibleIdx)
    }
  }

  return {
    sourceItems: items,
    showThinkingAndTools,
    keyPrefix,
    entries,
    keys,
    hiddenCount,
    itemById,
    visibleIndexByMessageId,
    pendingApprovalCount,
    runningToolCount,
    _linkedToolCallIds: linkedToolCallIds,
    _flags: flagsArr,
  }
}

/**
 * Incrementally project a bot transcript (`entries`, `keys`, `hiddenCount`,
 * `itemById`, `visibleIndexByMessageId`, and active-tool/approval counts).
 *
 * On streaming tail updates, only the modified tail items are inspected and
 * `itemById` / `visibleIndexByMessageId` retain their exact Map references when
 * no persisted message IDs changed.
 */
export function projectBotTranscriptIncremental(
  prev: IncrementalBotTranscriptProjection | null,
  items: readonly AgentTranscriptItem[],
  showThinkingAndTools: boolean,
  keyPrefix = '',
): IncrementalBotTranscriptProjection {
  if (
    prev &&
    prev.sourceItems === items &&
    prev.showThinkingAndTools === showThinkingAndTools &&
    prev.keyPrefix === keyPrefix
  ) {
    return prev
  }

  if (items.length === 0) {
    if (
      prev &&
      prev.sourceItems.length === 0 &&
      prev.showThinkingAndTools === showThinkingAndTools &&
      prev.keyPrefix === keyPrefix
    ) {
      return prev
    }
    return {
      ...EMPTY_BOT_INCREMENTAL_PROJECTION,
      sourceItems: items,
      showThinkingAndTools,
      keyPrefix,
    }
  }

  if (
    prev &&
    prev.showThinkingAndTools === showThinkingAndTools &&
    prev.keyPrefix === keyPrefix &&
    prev.sourceItems.length > 0
  ) {
    const change = resolveChangePath(prev.sourceItems, items)

    if (change?.kind === 'update-from') {
      const fromIndex = Math.max(0, Math.min(change.fromIndex, prev.sourceItems.length))
      const prevLen = prev.sourceItems.length

      // If any removed or added outgoing message changes the linked tool set,
      // check whether an earlier kept item (< fromIndex) could be affected; if so, rebuild cleanly.
      let linkedSetChanged = false
      for (let i = fromIndex; i < prevLen; i++) {
        const oldItem = prev.sourceItems[i]
        if (isLinkedOutgoingItem(oldItem)) {
          linkedSetChanged = true
          break
        }
      }
      if (!linkedSetChanged) {
        for (let i = fromIndex; i < items.length; i++) {
          const item = items[i]
          if (isLinkedOutgoingItem(item) && !prev._linkedToolCallIds.has(item.toolCallId)) {
            linkedSetChanged = true
            break
          }
        }
      }
      let nextLinkedToolCallIds: ReadonlySet<string> = prev._linkedToolCallIds
      if (linkedSetChanged) {
        nextLinkedToolCallIds = collectLinkedOutgoingToolCallIds(items)
        // Check if any kept tool item before `fromIndex` changed suppression state.
        for (let i = 0; i < fromIndex; i++) {
          const kept = items[i]
          if (kept.kind !== 'tool') continue
          const wasSuppressed = isSuppressedLinkedOutgoingTool(kept, prev._linkedToolCallIds)
          const nowSuppressed = isSuppressedLinkedOutgoingTool(kept, nextLinkedToolCallIds)
          if (wasSuppressed !== nowSuppressed) {
            return buildFullBotProjection(items, showThinkingAndTools, keyPrefix)
          }
        }
      }

      let droppedVisible = 0
      let hiddenCount = prev.hiddenCount
      let pendingApprovalCount = prev.pendingApprovalCount
      let runningToolCount = prev.runningToolCount
      let itemByIdChanged = false
      let visibleIdChanged = false

      for (let i = fromIndex; i < prevLen; i++) {
        const oldFlags = prev._flags[i]
        if (oldFlags & FLAG_VISIBLE) droppedVisible++
        if (oldFlags & FLAG_HIDDEN) hiddenCount--
        if (oldFlags & FLAG_PENDING_APPROVAL) pendingApprovalCount--
        if (oldFlags & FLAG_RUNNING_TOOL) runningToolCount--

        const oldItem = prev.sourceItems[i]
        if (!itemByIdChanged && getLookupId(oldItem) !== null) itemByIdChanged = true
        if (!visibleIdChanged && (oldFlags & FLAG_VISIBLE) && getVisibleMessageId(oldItem) !== null) {
          visibleIdChanged = true
        }
      }

      const keepEntriesCount = prev.entries.length - droppedVisible
      const nextEntries = prev.entries.slice(0, keepEntriesCount)
      const nextKeys = prev.keys.slice(0, keepEntriesCount)
      const nextFlags = new Uint8Array(items.length)
      if (fromIndex > 0) {
        nextFlags.set(prev._flags.subarray(0, fromIndex), 0)
      }

      for (let i = fromIndex; i < items.length; i++) {
        const item = items[i]
        if (!itemByIdChanged && getLookupId(item) !== null) itemByIdChanged = true

        const { entry, flags } = projectBotSingleItem(item, i, showThinkingAndTools, nextLinkedToolCallIds)
        nextFlags[i] = flags
        if (flags & FLAG_HIDDEN) hiddenCount++
        if (flags & FLAG_PENDING_APPROVAL) pendingApprovalCount++
        if (flags & FLAG_RUNNING_TOOL) runningToolCount++
        if (entry) {
          nextEntries.push(entry)
          nextKeys.push(formatEntryKey(keyPrefix, item, i))
          if (!visibleIdChanged && getVisibleMessageId(item) !== null) visibleIdChanged = true
        }
      }

      let nextItemById = prev.itemById
      if (itemByIdChanged) {
        const cloned = new Map(prev.itemById)
        for (let i = fromIndex; i < prevLen; i++) {
          const oldId = getLookupId(prev.sourceItems[i])
          if (oldId) cloned.delete(oldId)
        }
        for (let i = fromIndex; i < items.length; i++) {
          const newId = getLookupId(items[i])
          if (newId) cloned.set(newId, items[i])
        }
        nextItemById = cloned
      }

      let nextVisibleIndexByMessageId = prev.visibleIndexByMessageId
      if (visibleIdChanged) {
        const cloned = new Map(prev.visibleIndexByMessageId)
        for (let i = keepEntriesCount; i < prev.entries.length; i++) {
          const oldId = getVisibleMessageId(prev.entries[i].item)
          if (oldId) cloned.delete(oldId)
        }
        for (let i = keepEntriesCount; i < nextEntries.length; i++) {
          const newId = getVisibleMessageId(nextEntries[i].item)
          if (newId) cloned.set(newId, i)
        }
        nextVisibleIndexByMessageId = cloned
      }

      // Preserve exact keys array reference when every key stayed identical (e.g., streaming text deltas).
      let keysEqual = nextKeys.length === prev.keys.length
      if (keysEqual) {
        for (let i = keepEntriesCount; i < nextKeys.length; i++) {
          if (nextKeys[i] !== prev.keys[i]) {
            keysEqual = false
            break
          }
        }
      }

      return {
        sourceItems: items,
        showThinkingAndTools,
        keyPrefix,
        entries: nextEntries,
        keys: keysEqual ? prev.keys : nextKeys,
        hiddenCount,
        itemById: nextItemById,
        visibleIndexByMessageId: nextVisibleIndexByMessageId,
        pendingApprovalCount,
        runningToolCount,
        _linkedToolCallIds: nextLinkedToolCallIds,
        _flags: nextFlags,
      }
    }

    if (change?.kind === 'prepend' && change.addedCount > 0 && change.addedCount <= items.length) {
      const added = change.addedCount
      let nextLinkedToolCallIds: ReadonlySet<string> = prev._linkedToolCallIds
      let addedNewLinked = false
      for (let i = 0; i < added; i++) {
        const item = items[i]
        if (isLinkedOutgoingItem(item) && !prev._linkedToolCallIds.has(item.toolCallId)) {
          addedNewLinked = true
          break
        }
      }
      if (addedNewLinked) {
        const merged = new Set(prev._linkedToolCallIds)
        for (let i = 0; i < added; i++) {
          const item = items[i]
          if (isLinkedOutgoingItem(item)) {
            merged.add(item.toolCallId)
          }
        }
        nextLinkedToolCallIds = merged
        // If any previously-projected tool in `prev.sourceItems` is now suppressed, rebuild cleanly.
        for (let i = 0; i < prev.sourceItems.length; i++) {
          const existing = prev.sourceItems[i]
          if (
            existing.kind === 'tool' &&
            !isSuppressedLinkedOutgoingTool(existing, prev._linkedToolCallIds) &&
            isSuppressedLinkedOutgoingTool(existing, nextLinkedToolCallIds)
          ) {
            return buildFullBotProjection(items, showThinkingAndTools, keyPrefix)
          }
        }
      }

      const prependedEntries: VisibleTranscriptEntry[] = []
      const prependedKeys: string[] = []
      const nextFlags = new Uint8Array(items.length)
      nextFlags.set(prev._flags, added)

      let hiddenCount = prev.hiddenCount
      let pendingApprovalCount = prev.pendingApprovalCount
      let runningToolCount = prev.runningToolCount
      const nextItemById = new Map(prev.itemById)
      const nextVisibleIndexByMessageId = new Map<string, number>()

      for (let i = 0; i < added; i++) {
        const item = items[i]
        const lookupId = getLookupId(item)
        if (lookupId) nextItemById.set(lookupId, item)

        const { entry, flags } = projectBotSingleItem(item, i, showThinkingAndTools, nextLinkedToolCallIds)
        nextFlags[i] = flags
        if (flags & FLAG_HIDDEN) hiddenCount++
        if (flags & FLAG_PENDING_APPROVAL) pendingApprovalCount++
        if (flags & FLAG_RUNNING_TOOL) runningToolCount++
        if (entry) {
          const visibleIdx = prependedEntries.length
          prependedEntries.push(entry)
          prependedKeys.push(formatEntryKey(keyPrefix, item, i))
          const msgId = getVisibleMessageId(item)
          if (msgId) nextVisibleIndexByMessageId.set(msgId, visibleIdx)
        }
      }

      const entryShift = prependedEntries.length
      const nextEntries = new Array<VisibleTranscriptEntry>(entryShift + prev.entries.length)
      const nextKeys = new Array<string>(entryShift + prev.entries.length)
      for (let i = 0; i < entryShift; i++) {
        nextEntries[i] = prependedEntries[i]
        nextKeys[i] = prependedKeys[i]
      }
      for (let i = 0; i < prev.entries.length; i++) {
        const old = prev.entries[i]
        const shiftedIndex = old.index + added
        nextEntries[entryShift + i] = {
          item: old.item,
          index: shiftedIndex,
          showThinking: old.showThinking,
        }
        nextKeys[entryShift + i] = formatEntryKey(keyPrefix, old.item, shiftedIndex)
      }
      for (const [id, oldVisibleIdx] of prev.visibleIndexByMessageId) {
        nextVisibleIndexByMessageId.set(id, oldVisibleIdx + entryShift)
      }

      return {
        sourceItems: items,
        showThinkingAndTools,
        keyPrefix,
        entries: nextEntries,
        keys: nextKeys,
        hiddenCount,
        itemById: nextItemById,
        visibleIndexByMessageId: nextVisibleIndexByMessageId,
        pendingApprovalCount,
        runningToolCount,
        _linkedToolCallIds: nextLinkedToolCallIds,
        _flags: nextFlags,
      }
    }
  }

  return buildFullBotProjection(items, showThinkingAndTools, keyPrefix)
}

// ---------------------------------------------------------------------------
// Incremental Agent Chat transcript projection
// ---------------------------------------------------------------------------

export interface IncrementalAgentTranscriptProjection {
  readonly sourceItems: readonly AgentTranscriptItem[]
  readonly minimal: boolean
  readonly keyPrefix: string
  readonly entries: readonly VisibleTranscriptEntry[]
  /** Stable per-visible-entry keys maintained incrementally alongside `entries`. */
  readonly keys: readonly string[]
  readonly pendingApprovalCount: number
  readonly runningToolCount: number
  readonly _linkedToolCallIds: ReadonlySet<string>
  readonly _flags: Uint8Array
}

export const EMPTY_AGENT_INCREMENTAL_PROJECTION: IncrementalAgentTranscriptProjection = {
  sourceItems: [],
  minimal: false,
  keyPrefix: '',
  entries: [],
  keys: [],
  pendingApprovalCount: 0,
  runningToolCount: 0,
  _linkedToolCallIds: new Set(),
  _flags: new Uint8Array(0),
}

function buildFullAgentProjection(
  items: readonly AgentTranscriptItem[],
  minimal: boolean,
  keyPrefix: string,
): IncrementalAgentTranscriptProjection {
  const linkedToolCallIds = collectLinkedOutgoingToolCallIds(items)
  const entries: VisibleTranscriptEntry[] = []
  const keys: string[] = []
  const flagsArr = new Uint8Array(items.length)
  let pendingApprovalCount = 0
  let runningToolCount = 0

  for (let i = 0; i < items.length; i++) {
    const { entry, flags } = projectAgentSingleItem(items[i], i, minimal, linkedToolCallIds)
    flagsArr[i] = flags
    if (flags & FLAG_PENDING_APPROVAL) pendingApprovalCount++
    if (flags & FLAG_RUNNING_TOOL) runningToolCount++
    if (entry) {
      entries.push(entry)
      keys.push(formatEntryKey(keyPrefix, items[i], i))
    }
  }

  return {
    sourceItems: items,
    minimal,
    keyPrefix,
    entries,
    keys,
    pendingApprovalCount,
    runningToolCount,
    _linkedToolCallIds: linkedToolCallIds,
    _flags: flagsArr,
  }
}

/** Incrementally project an Agent Chat transcript for rendering. */
export function projectAgentTranscriptIncremental(
  prev: IncrementalAgentTranscriptProjection | null,
  items: readonly AgentTranscriptItem[],
  minimal: boolean,
  keyPrefix = '',
): IncrementalAgentTranscriptProjection {
  if (
    prev &&
    prev.sourceItems === items &&
    prev.minimal === minimal &&
    prev.keyPrefix === keyPrefix
  ) {
    return prev
  }

  if (items.length === 0) {
    if (
      prev &&
      prev.sourceItems.length === 0 &&
      prev.minimal === minimal &&
      prev.keyPrefix === keyPrefix
    ) {
      return prev
    }
    return {
      ...EMPTY_AGENT_INCREMENTAL_PROJECTION,
      sourceItems: items,
      minimal,
      keyPrefix,
    }
  }

  if (
    prev &&
    prev.minimal === minimal &&
    prev.keyPrefix === keyPrefix &&
    prev.sourceItems.length > 0
  ) {
    const change = resolveChangePath(prev.sourceItems, items)
    if (change?.kind === 'update-from') {
      const fromIndex = Math.max(0, Math.min(change.fromIndex, prev.sourceItems.length))
      const prevLen = prev.sourceItems.length
      let linkedSetChanged = false
      for (let i = fromIndex; i < prevLen; i++) {
        const oldItem = prev.sourceItems[i]
        if (isLinkedOutgoingItem(oldItem)) {
          linkedSetChanged = true
          break
        }
      }
      if (!linkedSetChanged) {
        for (let i = fromIndex; i < items.length; i++) {
          const item = items[i]
          if (isLinkedOutgoingItem(item) && !prev._linkedToolCallIds.has(item.toolCallId)) {
            linkedSetChanged = true
            break
          }
        }
      }
      let nextLinkedToolCallIds: ReadonlySet<string> = prev._linkedToolCallIds
      if (linkedSetChanged) {
        nextLinkedToolCallIds = collectLinkedOutgoingToolCallIds(items)
        for (let i = 0; i < fromIndex; i++) {
          const kept = items[i]
          if (kept.kind !== 'tool') continue
          const wasSuppressed = isSuppressedLinkedOutgoingTool(kept, prev._linkedToolCallIds)
          const nowSuppressed = isSuppressedLinkedOutgoingTool(kept, nextLinkedToolCallIds)
          if (wasSuppressed !== nowSuppressed) {
            return buildFullAgentProjection(items, minimal, keyPrefix)
          }
        }
      }

      let droppedVisible = 0
      let pendingApprovalCount = prev.pendingApprovalCount
      let runningToolCount = prev.runningToolCount
      for (let i = fromIndex; i < prevLen; i++) {
        const oldFlags = prev._flags[i]
        if (oldFlags & FLAG_VISIBLE) droppedVisible++
        if (oldFlags & FLAG_PENDING_APPROVAL) pendingApprovalCount--
        if (oldFlags & FLAG_RUNNING_TOOL) runningToolCount--
      }

      const keepEntriesCount = prev.entries.length - droppedVisible
      const nextEntries = prev.entries.slice(0, keepEntriesCount)
      const nextKeys = prev.keys.slice(0, keepEntriesCount)
      const nextFlags = new Uint8Array(items.length)
      if (fromIndex > 0) {
        nextFlags.set(prev._flags.subarray(0, fromIndex), 0)
      }

      for (let i = fromIndex; i < items.length; i++) {
        const { entry, flags } = projectAgentSingleItem(items[i], i, minimal, nextLinkedToolCallIds)
        nextFlags[i] = flags
        if (flags & FLAG_PENDING_APPROVAL) pendingApprovalCount++
        if (flags & FLAG_RUNNING_TOOL) runningToolCount++
        if (entry) {
          nextEntries.push(entry)
          nextKeys.push(formatEntryKey(keyPrefix, items[i], i))
        }
      }

      let keysEqual = nextKeys.length === prev.keys.length
      if (keysEqual) {
        for (let i = keepEntriesCount; i < nextKeys.length; i++) {
          if (nextKeys[i] !== prev.keys[i]) {
            keysEqual = false
            break
          }
        }
      }

      return {
        sourceItems: items,
        minimal,
        keyPrefix,
        entries: nextEntries,
        keys: keysEqual ? prev.keys : nextKeys,
        pendingApprovalCount,
        runningToolCount,
        _linkedToolCallIds: nextLinkedToolCallIds,
        _flags: nextFlags,
      }
    }
  }

  return buildFullAgentProjection(items, minimal, keyPrefix)
}

/**
 * O(1) replacement for scanning `transcript.items` in `activeTranscriptStatus`
 * using the incremental projection's pending-approval and running-tool counts.
 */
export function activeTranscriptStatusFromProjection(
  transcript: AgentTranscript | null,
  projection: Pick<IncrementalBotTranscriptProjection, 'pendingApprovalCount' | 'runningToolCount'>,
  options?: { hideThinkingAndTools?: boolean },
): { label: string; since?: number } | null {
  if (!transcript?.busy) return null
  if (projection.pendingApprovalCount > 0) return null
  if (options?.hideThinkingAndTools) {
    return { label: 'Working…', since: transcript.activityStartedAt }
  }
  if (projection.runningToolCount > 0) return null
  const last = transcript.items.at(-1)
  if (last?.kind === 'assistant' && last.streaming) {
    if (last.thinkingActive) return null
    if (last.preparingTool) return { label: 'Preparing tool call…', since: transcript.activityStartedAt }
    if (last.text) return { label: 'Working…', since: transcript.activityStartedAt }
  }
  return { label: 'Thinking…', since: transcript.activityStartedAt }
}

// ---------------------------------------------------------------------------
// Bounded-interval stream delta coalescer (for main-process IPC & SSE)
// ---------------------------------------------------------------------------

export interface TimedCoalescerHandle {
  unref?: () => void
}

export interface TimedCoalescerScheduler {
  setTimeout: (callback: () => void, ms: number) => TimedCoalescerHandle | number
  clearTimeout: (handle: TimedCoalescerHandle | number) => void
}

export interface TimedDeltaCoalescer<K> {
  /** Enqueue an event; `text`/`thinking` deltas coalesce over `intervalMs`, non-deltas flush immediately in order. */
  push: (key: K, event: AgentChatEvent) => void
  /** Synchronously flush buffered deltas for `key` (or all keys when omitted). */
  flush: (key?: K) => void
  /** Discard buffered deltas for `key` without emitting. */
  clear: (key: K) => void
  /** Discard all buffered deltas and cancel any active timer. */
  clearAll: () => void
  /** True when buffered deltas are waiting to be emitted. */
  hasPending: (key?: K) => boolean
}

type DeltaChatEvent = Extract<AgentChatEvent, { type: 'text' | 'thinking' }>

function isDeltaChatEvent(event: AgentChatEvent): event is DeltaChatEvent {
  return event.type === 'text' || event.type === 'thinking'
}

const DEFAULT_COALESCE_INTERVAL_MS = 24

const DEFAULT_TIMER_SCHEDULER: TimedCoalescerScheduler = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms) as unknown as TimedCoalescerHandle | number,
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
}

/**
 * Create a per-key bounded-interval coalescer for high-frequency `text` and
 * `thinking` deltas.
 *
 * Consecutive same-type deltas for a key are concatenated and emitted together
 * once per `intervalMs`. Any non-delta event synchronously flushes all buffered
 * deltas for that key in strict arrival order before emitting the non-delta
 * event, guaranteeing exact final text and ordering for lifecycle events
 * (`tool_start`, `approval`, `notice`, `message_end`, `settled`, etc.).
 */
export function createTimedDeltaCoalescer<K>(
  onEmit: (key: K, event: AgentChatEvent) => void,
  options?: {
    intervalMs?: number
    scheduler?: TimedCoalescerScheduler | null
  },
): TimedDeltaCoalescer<K> {
  const intervalMs = Math.max(0, options?.intervalMs ?? DEFAULT_COALESCE_INTERVAL_MS)
  const scheduler = options?.scheduler === undefined ? DEFAULT_TIMER_SCHEDULER : options.scheduler
  const pending = new Map<K, DeltaChatEvent[]>()
  let timerHandle: TimedCoalescerHandle | number | null = null

  const cancelTimerIfIdle = () => {
    if (pending.size === 0 && timerHandle !== null) {
      scheduler?.clearTimeout(timerHandle)
      timerHandle = null
    }
  }

  const flushKey = (key: K) => {
    const queued = pending.get(key)
    if (!queued || queued.length === 0) return
    pending.delete(key)
    cancelTimerIfIdle()
    for (const event of queued) {
      onEmit(key, event)
    }
  }

  const flushAll = () => {
    if (timerHandle !== null) {
      scheduler?.clearTimeout(timerHandle)
      timerHandle = null
    }
    if (pending.size === 0) return
    const snapshot = [...pending.entries()]
    pending.clear()
    for (const [key, queued] of snapshot) {
      for (const event of queued) {
        onEmit(key, event)
      }
    }
  }

  const armTimer = () => {
    if (timerHandle !== null || !scheduler) return
    const handle = scheduler.setTimeout(() => {
      timerHandle = null
      flushAll()
    }, intervalMs)
    if (handle && typeof handle === 'object' && typeof handle.unref === 'function') {
      handle.unref()
    }
    timerHandle = handle
  }

  return {
    push(key, event) {
      if (isDeltaChatEvent(event)) {
        if (!scheduler || intervalMs === 0) {
          onEmit(key, event)
          return
        }
        let queue = pending.get(key)
        if (!queue) {
          queue = []
          pending.set(key, queue)
        }
        const prev = queue.at(-1)
        if (prev && prev.type === event.type) {
          queue[queue.length - 1] = {
            ...prev,
            delta: prev.delta + event.delta,
            ...(event.at !== undefined ? { at: event.at } : {}),
          }
        } else {
          queue.push(event)
        }
        armTimer()
        return
      }

      // Non-delta event: synchronously flush any buffered deltas for this key first.
      flushKey(key)
      onEmit(key, event)
    },

    flush(key) {
      if (key !== undefined) flushKey(key)
      else flushAll()
    },

    clear(key) {
      pending.delete(key)
      cancelTimerIfIdle()
    },

    clearAll() {
      pending.clear()
      if (timerHandle !== null) {
        scheduler?.clearTimeout(timerHandle)
        timerHandle = null
      }
    },

    hasPending(key) {
      if (key !== undefined) return (pending.get(key)?.length ?? 0) > 0
      return pending.size > 0
    },
  }
}
