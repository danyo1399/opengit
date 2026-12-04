/**
 * State of the merge tool's output: the text being edited, which conflicts are
 * resolved, and the undo history. The history covers typed and button-driven
 * edits alike, because a programmatic edit cannot be undone natively.
 */
import type { ConflictBlock, ConflictChoice, ConflictParse, MergeStages } from '@opengit/core'
import { parseConflicts, resolveConflicts } from '@opengit/core'

/** Whether two loaded merge stage snapshots have identical file content. */
export function sameStages(a: MergeStages | null, b: MergeStages): boolean {
  return (
    a !== null &&
    a.base === b.base &&
    a.ours === b.ours &&
    a.theirs === b.theirs &&
    a.result === b.result &&
    a.binary === b.binary
  )
}

/** Typing that comes in bursts is undone one burst at a time. */
const EDIT_GROUP_MS = 400
/** Longest edit, in characters, that may join the burst before it. */
const EDIT_GROUP_CHARS = 4
const HISTORY_LIMIT = 100

export type ResolutionOrigin = 'ours' | 'theirs' | 'both' | 'both-reversed' | 'base' | 'ai' | 'manual'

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
  /** The text each conflict's block last had, to know it again when it comes back. */
  signatures: string[]
  caret: Caret
}

export interface MergeState {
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
  | { type: 'resolve'; block: number; choice: ConflictChoice }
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
    history: [
      {
        text,
        resolved: placed.resolved,
        origins: placed.resolved.map(() => null),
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
      signatures: placed.signatures,
      caret: { start: 0, end: 0 },
    }
    const history = [...state.history.slice(0, state.index + 1), snapshot].slice(-HISTORY_LIMIT)
    return {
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
  let caret: Caret
  let tail: MergeState['tail'] = null
  let resolvedSlot: number | null = null
  let resolvedOrigin: ResolutionOrigin | null = null

  if (action.type === 'edit') {
    if (action.text === before.text) return state
    text = action.text
    caret = action.caret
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
      resolvedSlot = slot
      resolvedOrigin = typeof action.choice === 'string' ? action.choice : 'manual'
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
  const snapshot: Snapshot = { text, resolved: placed.resolved, origins, signatures: placed.signatures, caret }
  const burst = action.type === 'edit'
  const join = burst && action.now - state.lastEditAt < EDIT_GROUP_MS && Math.abs(text.length - before.text.length) <= EDIT_GROUP_CHARS
  const history = join ? state.history.with(state.index, snapshot) : [...state.history.slice(0, state.index + 1), snapshot].slice(-HISTORY_LIMIT)
  return {
    history,
    index: join ? state.index : history.length - 1,
    blocks,
    blockSlots: placed.blockSlots,
    current: pickCurrent(placed.resolved, state.current),
    tail,
    caret: { ...caret, restore: !burst },
    lastEditAt: burst ? action.now : 0,
  }
}
