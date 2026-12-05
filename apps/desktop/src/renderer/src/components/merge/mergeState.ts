/**
 * State of the merge tool's output: the text being edited, which conflicts are
 * resolved, and the undo history. The history covers typed and button-driven
 * edits alike, because a programmatic edit cannot be undone natively.
 */
import type { ConflictBlock, ConflictChoice, ConflictParse, MergeStages } from '@opengit/core'
import { parseConflicts, resolveConflicts } from '@opengit/core'
import { locateResolvedRegions } from './resolvedRegions'

/** Whether two loaded merge stage snapshots have identical file content. */
export function sameStages(a: MergeStages | null, b: MergeStages): boolean {
  return (
    a !== null &&
    a.base === b.base &&
    a.ours === b.ours &&
    a.theirs === b.theirs &&
    a.result === b.result &&
    a.binary === b.binary &&
    a.isImage === b.isImage &&
    a.stageShas?.base === b.stageShas?.base &&
    a.stageShas?.ours === b.stageShas?.ours &&
    a.stageShas?.theirs === b.stageShas?.theirs
  )
}

/** Typing that comes in bursts is undone one burst at a time. */
const EDIT_GROUP_MS = 400
/** Longest edit, in characters, that may join the burst before it. */
const EDIT_GROUP_CHARS = 4
const HISTORY_LIMIT = 100

export type ResolutionOrigin = 'ours' | 'theirs' | 'both' | 'both-reversed' | 'base' | 'picked' | 'ai' | 'manual'

export interface PickedLine {
  side: 'ours' | 'theirs'
  /** 0-based index of the line within this conflict's side section. */
  index: number
  text: string
}

export interface Caret {
  start: number
  end: number
}

/** One undo step. */
interface Snapshot {
  text: string
  /** Per conflict: its block no longer has markers. */
  resolved: boolean[]
  /** How each resolved conflict was settled, or null while open. */
  origins: (ResolutionOrigin | null)[]
  /** Checkbox-picked lines per conflict slot, preserved in exact click order. */
  picks: Record<number, PickedLine[]>
  /** The text each conflict's block last had, to know it again when it comes back. */
  signatures: string[]
  caret: Caret
}

export interface MergeState {
  originalText: string
  history: Snapshot[]
  /** Index of the current snapshot. */
  index: number
  /** Conflicts that still have markers in the current text. */
  blocks: ConflictBlock[]
  /** Conflict each entry of `blocks` belongs to. */
  blockSlots: number[]
  /** Conflict being looked at (open or resolved), or -1 when the file has no conflicts. */
  current: number
  /** Line after which the next line picked from a side pane goes, so picks keep their order. */
  tail: { slot: number; line: number } | null
  /** Selection after the latest change. `restore` asks the editor to put the caret there. */
  caret: (Caret & { restore: boolean }) | null
  lastEditAt: number
}

export type MergeAction =
  | { type: 'reset'; text: string }
  | { type: 'propose'; text: string }
  | { type: 'edit'; text: string; caret: Caret; now: number }
  | { type: 'resolve'; block: number; choice: ConflictChoice; origin?: ResolutionOrigin }
  | { type: 'resolve-all'; choice: 'ours' | 'theirs' }
  | { type: 'apply-ai-hunks'; hunks: readonly { slot: number; lines: string[] }[] }
  | { type: 'toggle-pick'; slot: number; side: 'ours' | 'theirs'; index: number; text: string }
  | { type: 'insert'; block: number; line: string }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'show'; slot: number }
  | { type: 'step'; delta: 1 | -1 }

const signature = (lines: readonly string[], block: ConflictBlock) => lines.slice(block.start, block.end + 1).join('\n')

/** Character offset of the start of a line. */
function offsetOf(lines: readonly string[], line: number): number {
  let offset = 0
  for (let i = 0; i < line; i++) offset += lines[i].length + 1
  return offset
}

/**
 * Pair the conflicts of a text with the conflicts they belong to. A conflict
 * is counted from the moment its block first appears until its markers leave
 * the text, whether by a button or by hand.
 */
function place(resolvedIn: readonly boolean[], signaturesIn: readonly string[], parse: ConflictParse) {
  const resolved = [...resolvedIn]
  const signatures = [...signaturesIn]
  const used = resolved.map(() => false)
  const blockSlots = parse.conflicts.map(() => -1)
  const texts = parse.conflicts.map((block) => signature(parse.lines, block))

  // A block that kept its text keeps its conflict, even one closed a moment ago.
  parse.conflicts.forEach((_, i) => {
    const open = signatures.findIndex((text, slot) => !used[slot] && !resolved[slot] && text === texts[i])
    const slot = open >= 0 ? open : signatures.findIndex((text, k) => !used[k] && text === texts[i])
    if (slot >= 0) {
      blockSlots[i] = slot
      used[slot] = true
      resolved[slot] = false
    }
  })
  // A block whose text was edited by hand takes the next open conflict.
  parse.conflicts.forEach((_, i) => {
    if (blockSlots[i] >= 0) return
    const slot = resolved.findIndex((done, k) => !done && !used[k])
    if (slot < 0) return
    blockSlots[i] = slot
    used[slot] = true
    signatures[slot] = texts[i]
  })
  // Whatever is left is a conflict that was pasted in.
  parse.conflicts.forEach((_, i) => {
    if (blockSlots[i] >= 0) return
    blockSlots[i] = resolved.length
    resolved.push(false)
    used.push(true)
    signatures.push(texts[i])
  })
  // An open conflict without a block lost its markers by hand.
  for (let slot = 0; slot < resolved.length; slot++) if (!used[slot]) resolved[slot] = true
  return { resolved, signatures, blockSlots }
}

/** The conflict to look at: `preferred` while it is open, else the next/previous open one, else a resolved slot for review. */
function pickCurrent(resolved: readonly boolean[], preferred: number): number {
  if (resolved.length === 0) return -1
  if (resolved[preferred] === false) return preferred
  for (let slot = preferred + 1; slot < resolved.length; slot++) if (!resolved[slot]) return slot
  for (let slot = preferred - 1; slot >= 0; slot--) if (!resolved[slot]) return slot
  return preferred >= 0 && preferred < resolved.length ? preferred : 0
}

function stepSlot(resolved: readonly boolean[], from: number, delta: 1 | -1): number {
  if (resolved.length === 0) return -1
  if (resolved.some((done) => !done)) {
    let cursor = delta > 0 ? from : from < 0 ? resolved.length : from
    for (let step = 0; step < resolved.length; step++) {
      cursor += delta
      if (cursor < 0) cursor = resolved.length - 1
      if (cursor >= resolved.length) cursor = 0
      if (!resolved[cursor]) return cursor
    }
    return -1
  }
  const start = from < 0 ? (delta > 0 ? -1 : 0) : from
  return (start + delta + resolved.length) % resolved.length
}

function view(text: string): { blocks: ConflictBlock[]; parse: ConflictParse } {
  const parse = parseConflicts(text)
  return { blocks: parse.conflicts, parse }
}

/** The state for a file as it was opened. */
export function initialState(text: string): MergeState {
  const { blocks, parse } = view(text)
  const placed = place([], [], parse)
  return {
    originalText: text,
    history: [
      {
        text,
        resolved: placed.resolved,
        origins: placed.resolved.map(() => null),
        picks: {},
        signatures: placed.signatures,
        caret: { start: 0, end: 0 },
      },
    ],
    index: 0,
    blocks,
    blockSlots: placed.blockSlots,
    current: pickCurrent(placed.resolved, 0),
    tail: null,
    caret: null,
    lastEditAt: 0,
  }
}

export function mergeReducer(state: MergeState, action: MergeAction): MergeState {
  const before = state.history[state.index]
  if (action.type === 'reset') return initialState(action.text)

  if (action.type === 'propose') {
    if (action.text === before.text) return state
    const { blocks, parse } = view(action.text)
    const placed = place(before.resolved, before.signatures, parse)
    const origins: (ResolutionOrigin | null)[] = placed.resolved.map((done) => (done ? 'ai' : null))
    const snapshot: Snapshot = {
      text: action.text,
      resolved: placed.resolved,
      origins,
      picks: {},
      signatures: placed.signatures,
      caret: { start: 0, end: 0 },
    }
    const history = [...state.history.slice(0, state.index + 1), snapshot].slice(-HISTORY_LIMIT)
    return {
      ...state,
      history,
      index: history.length - 1,
      blocks,
      blockSlots: placed.blockSlots,
      current: pickCurrent(placed.resolved, 0),
      tail: null,
      caret: { start: 0, end: 0, restore: false },
      lastEditAt: 0,
    }
  }

  if (action.type === 'show') return state.current === action.slot ? state : { ...state, current: action.slot, tail: null }
  if (action.type === 'step') {
    const slot = stepSlot(before.resolved, state.current, action.delta)
    return slot < 0 || slot === state.current ? state : { ...state, current: slot, tail: null }
  }

  if (action.type === 'undo' || action.type === 'redo') {
    const index = action.type === 'undo' ? state.index - 1 : state.index + 1
    const target = state.history[index]
    if (!target) return state
    const { blocks, parse } = view(target.text)
    const placed = place(target.resolved, target.signatures, parse)
    // Look at the conflict that came back, if any.
    const current = placed.resolved.findIndex((done, slot) => !done && before.resolved[slot])
    return {
      ...state,
      index,
      blocks,
      blockSlots: placed.blockSlots,
      current: current >= 0 ? current : pickCurrent(placed.resolved, state.current),
      tail: null,
      caret: { ...target.caret, restore: true },
      lastEditAt: 0,
    }
  }

  let text: string
  let resolved = before.resolved
  let signatures = before.signatures
  let picks = before.picks
  let caret: Caret
  let tail: MergeState['tail'] = null
  let resolvedSlot: number | null = null
  let resolvedOrigin: ResolutionOrigin | null = null
  let keepCurrentSlot: number | null = null

  if (action.type === 'edit') {
    if (action.text === before.text) return state
    text = action.text
    caret = action.caret
  } else if (action.type === 'toggle-pick') {
    const { slot, side, index, text: lineText } = action
    const existing = before.picks[slot] ?? []
    const already = existing.some((item) => item.side === side && item.index === index)
    const nextSlotPicks = already
      ? existing.filter((item) => !(item.side === side && item.index === index))
      : [...existing, { side, index, text: lineText }]

    const parse = parseConflicts(before.text)
    const contentLines = before.text === '' ? [] : parse.lines
    const blockIdx = state.blockSlots.indexOf(slot)
    let startLine: number
    let endLine: number
    let replacement: string[]

    if (blockIdx >= 0) {
      const block = state.blocks[blockIdx]!
      startLine = block.start
      endLine = block.end + 1
      replacement = nextSlotPicks.map((item) => item.text)
      signatures = [...before.signatures]
      signatures[slot] = signature(parse.lines, block)
    } else {
      const originalParse = parseConflicts(state.originalText)
      const region = locateResolvedRegions(originalParse, before.text, state.blocks, state.blockSlots).find((r) => r.slot === slot)
      if (!region) return state
      startLine = region.start
      endLine = region.end
      replacement = nextSlotPicks.length > 0 ? nextSlotPicks.map((item) => item.text) : (before.signatures[slot] ?? '').split('\n')
    }

    const nextLines = [...contentLines]
    nextLines.splice(startLine, endLine - startLine, ...replacement)
    const trailing = before.text === '' ? parseConflicts(state.originalText).endsWithNewline : parse.endsWithNewline
    text = nextLines.length === 0 ? '' : nextLines.join('\n') + (trailing ? '\n' : '')

    resolved = [...before.resolved]
    resolved[slot] = nextSlotPicks.length > 0
    picks = { ...before.picks }
    if (nextSlotPicks.length > 0) {
      picks[slot] = nextSlotPicks
      resolvedSlot = slot
      resolvedOrigin = 'picked'
    } else {
      delete picks[slot]
    }
    keepCurrentSlot = slot
    const caretLine = Math.min(startLine + Math.max(0, replacement.length - 1), Math.max(0, nextLines.length - 1))
    const caretPos = nextLines.length === 0 ? 0 : offsetOf(nextLines, caretLine) + (nextLines[caretLine]?.length ?? 0)
    caret = { start: caretPos, end: caretPos }
  } else if (action.type === 'resolve-all') {
    const parse = parseConflicts(before.text)
    if (parse.conflicts.length === 0) return state
    const resolvedBySlot = new Set<number>()
    const choices: ConflictChoice[] = parse.conflicts.map((_, i) => {
      const slot = state.blockSlots[i]
      if (slot !== undefined) resolvedBySlot.add(slot)
      return action.choice
    })
    text = resolveConflicts(parse, choices)
    resolved = [...before.resolved]
    signatures = [...before.signatures]
    picks = { ...before.picks }
    parse.conflicts.forEach((block, i) => {
      const slot = state.blockSlots[i]
      if (slot !== undefined) {
        resolved[slot] = true
        signatures[slot] = signature(parse.lines, block)
        delete picks[slot]
      }
    })
    const { blocks, parse: nextParse } = view(text)
    const placed = place(resolved, signatures, nextParse)
    const origins: (ResolutionOrigin | null)[] = placed.resolved.map((done, slot) => {
      if (!done) return null
      if (resolvedBySlot.has(slot)) return action.choice
      if (!before.resolved[slot]) return 'manual'
      return before.origins[slot] ?? 'manual'
    })
    const cleanedPicks: Record<number, PickedLine[]> = {}
    for (const [key, list] of Object.entries(picks)) {
      const slot = Number(key)
      if (origins[slot] === 'picked') cleanedPicks[slot] = list
    }
    const snapshot: Snapshot = { text, resolved: placed.resolved, origins, picks: cleanedPicks, signatures: placed.signatures, caret: { start: 0, end: 0 } }
    const history = [...state.history.slice(0, state.index + 1), snapshot].slice(-HISTORY_LIMIT)
    return {
      ...state,
      history,
      index: history.length - 1,
      blocks,
      blockSlots: placed.blockSlots,
      current: pickCurrent(placed.resolved, state.current),
      tail: null,
      caret: { start: 0, end: 0, restore: false },
      lastEditAt: 0,
    }
  } else if (action.type === 'apply-ai-hunks') {
    const bySlot = new Map(action.hunks.map((h) => [h.slot, h.lines]))
    const parse = parseConflicts(before.text)
    if (parse.conflicts.length === 0) return state
    const resolvedBySlot = new Set<number>()
    const choices: ConflictChoice[] = parse.conflicts.map((other, i) => {
      const slot = state.blockSlots[i]
      const proposed = slot !== undefined ? bySlot.get(slot) : undefined
      if (proposed) {
        resolvedBySlot.add(slot)
        return { lines: proposed }
      }
      return { lines: parse.lines.slice(other.start, other.end + 1) }
    })
    if (resolvedBySlot.size === 0) return state
    text = resolveConflicts(parse, choices)
    resolved = [...before.resolved]
    signatures = [...before.signatures]
    picks = { ...before.picks }
    parse.conflicts.forEach((block, i) => {
      const slot = state.blockSlots[i]
      if (slot !== undefined && resolvedBySlot.has(slot)) {
        resolved[slot] = true
        signatures[slot] = signature(parse.lines, block)
        delete picks[slot]
      }
    })
    const { blocks, parse: nextParse } = view(text)
    const placed = place(resolved, signatures, nextParse)
    const origins: (ResolutionOrigin | null)[] = placed.resolved.map((done, slot) => {
      if (!done) return null
      if (resolvedBySlot.has(slot)) return 'ai'
      if (!before.resolved[slot]) return 'manual'
      return before.origins[slot] ?? 'manual'
    })
    const cleanedPicks: Record<number, PickedLine[]> = {}
    for (const [key, list] of Object.entries(picks)) {
      const slot = Number(key)
      if (origins[slot] === 'picked') cleanedPicks[slot] = list
    }
    const snapshot: Snapshot = { text, resolved: placed.resolved, origins, picks: cleanedPicks, signatures: placed.signatures, caret: { start: 0, end: 0 } }
    const history = [...state.history.slice(0, state.index + 1), snapshot].slice(-HISTORY_LIMIT)
    return {
      ...state,
      history,
      index: history.length - 1,
      blocks,
      blockSlots: placed.blockSlots,
      current: pickCurrent(placed.resolved, state.current),
      tail: null,
      caret: { start: 0, end: 0, restore: false },
      lastEditAt: 0,
    }
  } else {
    const block = state.blocks[action.block]
    if (!block) return state
    const slot = state.blockSlots[action.block]
    const parse = parseConflicts(before.text)
    if (action.type === 'resolve') {
      // Every other conflict is chosen as itself, markers included.
      const choices = parse.conflicts.map((other, i) =>
        i === action.block ? action.choice : { lines: parse.lines.slice(other.start, other.end + 1) },
      )
      text = resolveConflicts(parse, choices)
      resolved = [...before.resolved]
      resolved[slot] = true
      signatures = [...before.signatures]
      signatures[slot] = signature(parse.lines, block)
      if (picks[slot]) {
        picks = { ...picks }
        delete picks[slot]
      }
      resolvedSlot = slot
      resolvedOrigin = action.origin ?? (typeof action.choice === 'string' ? action.choice : 'manual')
      const start = offsetOf(parse.lines, block.start)
      caret = { start, end: start }
    } else {
      const at = state.tail?.slot === slot ? state.tail.line + 1 : block.end + 1
      const lines = [...parse.lines]
      lines.splice(at, 0, action.line)
      text = lines.join('\n') + (parse.endsWithNewline ? '\n' : '')
      tail = { slot, line: at }
      const end = offsetOf(lines, at) + action.line.length
      caret = { start: end, end }
    }
  }

  const { blocks, parse } = view(text)
  const placed = place(resolved, signatures, parse)
  const origins: (ResolutionOrigin | null)[] = placed.resolved.map((done, slot) => {
    if (!done) return null
    if (slot === resolvedSlot && resolvedOrigin) return resolvedOrigin
    if (!before.resolved[slot]) return 'manual'
    return before.origins[slot] ?? 'manual'
  })
  const cleanedPicks: Record<number, PickedLine[]> = {}
  for (const [key, list] of Object.entries(picks)) {
    const slot = Number(key)
    if (origins[slot] === 'picked') cleanedPicks[slot] = list
  }
  const snapshot: Snapshot = { text, resolved: placed.resolved, origins, picks: cleanedPicks, signatures: placed.signatures, caret }
  const burst = action.type === 'edit'
  const join = burst && action.now - state.lastEditAt < EDIT_GROUP_MS && Math.abs(text.length - before.text.length) <= EDIT_GROUP_CHARS
  const history = join ? state.history.with(state.index, snapshot) : [...state.history.slice(0, state.index + 1), snapshot].slice(-HISTORY_LIMIT)
  return {
    ...state,
    history,
    index: join ? state.index : history.length - 1,
    blocks,
    blockSlots: placed.blockSlots,
    current: keepCurrentSlot ?? pickCurrent(placed.resolved, state.current),
    tail,
    caret: { ...caret, restore: !burst },
    lastEditAt: burst ? action.now : 0,
  }
}
