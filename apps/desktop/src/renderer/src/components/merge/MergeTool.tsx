/**
 * Resolves the conflicts of one file: the ours and theirs sides next to each
 * other above the editable output, scrolled together, each conflict settled
 * with a click or by hand.
 */
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type KeyboardEvent } from 'react'
import { parseConflicts } from '@opengit/core'
import { CaseSensitive, Check, ChevronDown, ChevronRight, ChevronUp, Columns2, Columns3, GitMerge, History, Link2, Redo2, RotateCcw, Save, Search, Sparkles, TriangleAlert, Undo2, Unlink2, WholeWord, X } from 'lucide-react'
import { languageForPath } from '@renderer/components/diff/highlight'
import { useUi } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { Spinner } from '@renderer/ui/Misc'
import { cx } from '@renderer/util/cx'
import { AiResolutionReview, type AiReviewMode } from './AiResolutionReview'
import { BinaryMerge } from './BinaryMerge'
import { SidePane, type CodePaneHandle } from './CodePane'
import { summarizeConflictDeletions } from './conflictDeletions'
import { TreeConflictMerge } from './TreeConflictMerge'
import { buildMergeChatSelection, findRelevantConflictBlock, type MergePane } from './mergeChatContext'
import { initialState, mergeReducer, type PickedLine, type ResolutionOrigin } from './mergeState'
import type { MergeToolProps } from './mergeTypes'
import { useHighlight } from './outputHighlight'
import { countStray, markLines } from './lineMarks'
import { OutputEditor, type CursorPosition, type OutputEditorHandle } from './OutputEditor'
import { findMatches, matchesByLine, nearestMatchIndex, offsetForPosition, parseLineTarget } from './outputSearch'
import { locateResolvedRegions } from './resolvedRegions'
import { anchorsForAlignedTop, anchorsForSpans, mapLine } from './scrollSync'
import { alignSides, rangeToAlignedRows } from './sideAlignment'
import { locateBaseSections, locateSections, type LineRange } from './sideRanges'
import { computeConflictWordSpans, createSideWordDiffCache } from './wordDiff'
import './MergeTool.css'

const ORIGIN_TIP: Record<ResolutionOrigin, string> = {
  ours: 'ours',
  theirs: 'theirs',
  both: 'both',
  'both-reversed': 'reverse',
  base: 'base',
  picked: 'picked',
  ai: 'AI',
  manual: 'edited',
}

const NO_LINES: string[] = []
const NO_PICKS: PickedLine[] = []
const SIDES_COLLAPSED_KEY = 'opengit.merge-sides-collapsed'

function readSidesCollapsed(): boolean {
  try {
    return localStorage.getItem(SIDES_COLLAPSED_KEY) === 'true'
  } catch {
    return false
  }
}

/** The editor works in line feeds; the file's own ending goes back on save. */
const toEditor = (content: string) => content.replace(/\r\n?/g, '\n')
const toLines = (content: string | null) => (content === null ? null : toEditor(content).split('\n'))

function failure(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

export function MergeTool({
  path,
  stages,
  labels,
  wordDiff,
  onWordDiffChange,
  images,
  onCancel,
  cancelLabel = 'Abort',
  onSave,
  onTakeSide,
  onDeleteFile,
  rerereApplied = false,
  onForgetRerere,
  suggestion = null,
  aiProposal = null,
  onApplyAiHunk,
  onApplyAllAi,
  onDismissAi,
  onAskAiHunk,
  askingHunk = null,
  onSuggest,
  suggesting = false,
  onAddToChat,
  className,
}: MergeToolProps) {
  const source = useMemo(() => toEditor(stages.result), [stages.result])
  const [state, dispatch] = useReducer(mergeReducer, source, initialState)
  const hasBaseStage = stages.base !== null
  const [showBase, setShowBase] = useState(false)
  const [sidesCollapsed, setSidesCollapsedState] = useState(readSidesCollapsed)
  const setSidesCollapsed = useCallback((next: boolean | ((prev: boolean) => boolean)) => {
    setSidesCollapsedState((prev) => {
      const value = typeof next === 'function' ? next(prev) : next
      try {
        localStorage.setItem(SIDES_COLLAPSED_KEY, String(value))
      } catch {
        // Ignore storage quota / availability failures.
      }
      return value
    })
  }, [])
  const toggleSidesCollapsed = useCallback(() => setSidesCollapsed((prev) => !prev), [setSidesCollapsed])
  const [forceEditor, setForceEditor] = useState(false)
  const [forgettingRerere, setForgettingRerere] = useState(false)
  const hasAiProposal = Boolean(aiProposal && aiProposal.hunks.length > 0)
  const [aiPanelMode, setAiPanelMode] = useState<AiReviewMode>('docked')
  useEffect(() => {
    if (!hasAiProposal) setAiPanelMode('docked')
  }, [hasAiProposal])
  useEffect(() => {
    if (!hasBaseStage) setShowBase(false)
  }, [hasBaseStage])
  const opened = useRef(source)
  // A different file, or one that changed on disk, starts over.
  useEffect(() => {
    if (opened.current === source) return
    opened.current = source
    lastOutputLine.current = null
    setForceEditor(false)
    dispatch({ type: 'reset', text: source })
  }, [source])

  // A proposal from outside takes the place of what is in the result, for the user to read, edit and save.
  const proposed = useRef<number | null>(null)
  useEffect(() => {
    if (!suggestion || proposed.current === suggestion.nonce) return
    proposed.current = suggestion.nonce
    dispatch({ type: 'propose', text: toEditor(suggestion.text) })
    setTrip((n) => n + 1)
  }, [suggestion])

  const snapshot = state.history[state.index]!
  const text = snapshot.text
  const lines = useMemo(() => text.split('\n'), [text])
  const language = useMemo(() => languageForPath(path), [path])
  const originalParse = useMemo(() => parseConflicts(source), [source])
  const eol = useMemo(() => parseConflicts(stages.result).eol, [stages.result])
  const total = snapshot.resolved.length
  const resolved = snapshot.resolved.filter(Boolean).length
  const currentBlock = state.blockSlots.indexOf(state.current)
  const resolvedRegions = useMemo(
    () => locateResolvedRegions(originalParse, text, state.blocks, state.blockSlots),
    [originalParse, text, state.blocks, state.blockSlots],
  )
  const resolvedBySlot = useMemo(() => new Map(resolvedRegions.map((region) => [region.slot, region])), [resolvedRegions])
  // Each line's tint, and the markers outside complete blocks that would be saved as ordinary text.
  const { marks, stray } = useMemo(
    () => ({ marks: markLines(lines, state.blocks, resolvedRegions, state.current), stray: countStray(lines, state.blocks) }),
    [lines, state.blocks, resolvedRegions, state.current],
  )

  const oursLines = useMemo(() => toLines(stages.ours), [stages.ours])
  const theirsLines = useMemo(() => toLines(stages.theirs), [stages.theirs])
  const baseLines = useMemo(() => toLines(stages.base), [stages.base])
  const sideAlignment = useMemo(() => alignSides(oursLines, theirsLines, baseLines), [oursLines, theirsLines, baseLines])
  const hasDeletedBaseRows = useMemo(
    () =>
      sideAlignment.oursDeletedBaseLine.some((line) => line >= 0) ||
      sideAlignment.theirsDeletedBaseLine.some((line) => line >= 0),
    [sideAlignment],
  )
  const oursTokens = useHighlight(language, oursLines ?? NO_LINES)
  const theirsTokens = useHighlight(language, theirsLines ?? NO_LINES)
  const baseTokens = useHighlight(language, showBase || hasDeletedBaseRows ? (baseLines ?? NO_LINES) : NO_LINES)
  const oursRanges = useMemo(
    () => (oursLines ? locateSections(oursLines, lines, state.blocks, (block) => block.ours) : []),
    [oursLines, lines, state.blocks],
  )
  const theirsRanges = useMemo(
    () => (theirsLines ? locateSections(theirsLines, lines, state.blocks, (block) => block.theirs) : []),
    [theirsLines, lines, state.blocks],
  )
  const oursOriginalRanges = useMemo(
    () => (oursLines ? locateSections(oursLines, originalParse.lines, originalParse.conflicts, (block) => block.ours) : []),
    [oursLines, originalParse],
  )
  const theirsOriginalRanges = useMemo(
    () => (theirsLines ? locateSections(theirsLines, originalParse.lines, originalParse.conflicts, (block) => block.theirs) : []),
    [theirsLines, originalParse],
  )
  const baseOriginalRanges = useMemo(
    () => (baseLines ? locateBaseSections(baseLines, originalParse.lines, originalParse.conflicts) : []),
    [baseLines, originalParse],
  )
  const blockDeletions = useMemo(
    () =>
      state.blocks.map((block, i) => {
        const slot = state.blockSlots[i]!
        const baseRange = baseOriginalRanges[slot]
        const baseSlice =
          block.base ?? (baseLines && baseRange ? baseLines.slice(baseRange.start, baseRange.end) : null)
        return summarizeConflictDeletions(block, baseSlice)
      }),
    [state.blocks, state.blockSlots, baseLines, baseOriginalRanges],
  )
  const oursActive =
    (currentBlock >= 0 ? oursRanges[currentBlock] : state.current >= 0 ? oursOriginalRanges[state.current] : null) ?? null
  const theirsActive =
    (currentBlock >= 0 ? theirsRanges[currentBlock] : state.current >= 0 ? theirsOriginalRanges[state.current] : null) ?? null
  const baseActive = (state.current >= 0 ? baseOriginalRanges[state.current] : null) ?? null
  const canTogglePick = state.current >= 0 && (currentBlock >= 0 || snapshot.origins[state.current] === 'picked')
  const activePicks = canTogglePick ? (snapshot.picks[state.current] ?? NO_PICKS) : undefined
  const togglePickSide = (side: 'ours' | 'theirs') =>
    canTogglePick
      ? (index: number, line: string) => dispatch({ type: 'toggle-pick', slot: state.current, side, index, text: line })
      : undefined
  const useBaseForCurrent =
    currentBlock >= 0 && baseLines && baseActive
      ? () =>
          dispatch({
            type: 'resolve',
            block: currentBlock,
            choice: { lines: baseLines.slice(baseActive.start, baseActive.end) },
            origin: 'base',
          })
      : undefined

  // Show the conflict being looked at in all panes; straight away on opening.
  const [trip, setTrip] = useState(0)
  const [syncScroll, setSyncScroll] = useState(true)
  const [localWordDiff, setLocalWordDiff] = useState(true)
  const wordDiffEnabled = wordDiff ?? localWordDiff
  const toggleWordDiff = () => {
    const next = !wordDiffEnabled
    if (onWordDiffChange) onWordDiffChange(next)
    else setLocalWordDiff(next)
  }
  const output = useRef<OutputEditorHandle>(null)
  const oursPane = useRef<CodePaneHandle>(null)
  const theirsPane = useRef<CodePaneHandle>(null)
  const basePane = useRef<CodePaneHandle>(null)
  const lastOutputLine = useRef<number | null>(null)

  const sideWordDiffs = useMemo(
    () => createSideWordDiffCache(oursLines, theirsLines, sideAlignment),
    [oursLines, theirsLines, sideAlignment],
  )
  const outputWordDiffs = useMemo(
    () => (wordDiffEnabled ? computeConflictWordSpans(state.blocks) : undefined),
    [wordDiffEnabled, state.blocks],
  )
  const topAnchors = useMemo(
    () =>
      oursLines || theirsLines
        ? anchorsForAlignedTop(lines, sideAlignment, oursLines, theirsLines, state.blocks, oursRanges, theirsRanges)
        : null,
    [lines, sideAlignment, oursLines, theirsLines, state.blocks, oursRanges, theirsRanges],
  )

  // Only the output is scrolled there when synced; when unlinked, side panes jump explicitly.
  useEffect(() => {
    const behavior = trip === 0 ? 'auto' : 'smooth'
    const targetLine =
      currentBlock >= 0 ? state.blocks[currentBlock]!.start : (resolvedBySlot.get(state.current)?.start ?? null)
    if (targetLine === null) return
    output.current?.scrollToLine(targetLine, behavior)
    if (!syncScroll) {
      const oursRow = oursActive
        ? rangeToAlignedRows(oursActive, sideAlignment.oursLineToRow, sideAlignment.rowCount).start
        : topAnchors
          ? mapLine(topAnchors, targetLine, 0)
          : null
      const theirsRow = theirsActive
        ? rangeToAlignedRows(theirsActive, sideAlignment.theirsLineToRow, sideAlignment.rowCount).start
        : topAnchors
          ? mapLine(topAnchors, targetLine, 0)
          : null
      if (oursRow !== null) oursPane.current?.scrollToLine(oursRow, behavior)
      if (theirsRow !== null) theirsPane.current?.scrollToLine(theirsRow, behavior)
      if (showBase) {
        const baseLine = baseActive ? baseActive.start : baseAnchors ? mapLine(baseAnchors, targetLine, 0) : null
        if (baseLine !== null) basePane.current?.scrollToLine(baseLine, behavior)
      }
    }
  }, [trip])

  // Scrolling any pane scrolls the other two (and optional Base) to the matching lines.
  const allSpans = useMemo(() => {
    const entries: Array<{ slot: number; start: number; end: number; liveIndex?: number }> = []
    state.blocks.forEach((block, i) => {
      entries.push({ slot: state.blockSlots[i]!, start: block.start, end: block.end + 1, liveIndex: i })
    })
    for (const region of resolvedRegions) {
      entries.push({ slot: region.slot, start: region.start, end: region.end })
    }
    return entries.sort((a, b) => a.start - b.start)
  }, [state.blocks, state.blockSlots, resolvedRegions])
  const baseAnchors = useMemo(() => {
    if (!showBase || !baseLines) return null
    const spans: LineRange[] = []
    const side: LineRange[] = []
    for (const entry of allSpans) {
      const range = baseOriginalRanges[entry.slot]
      if (!range) continue
      spans.push({ start: entry.start, end: entry.end })
      side.push(range)
    }
    return anchorsForSpans(spans, side, lines.length, baseLines.length)
  }, [showBase, allSpans, baseLines, baseOriginalRanges, lines.length])
  const syncFrom = (source: 'output' | 'ours' | 'theirs' | 'base', line: number) => {
    if (source === 'output') lastOutputLine.current = line
    if (!syncScroll) return
    if (source === 'output') {
      if (topAnchors) {
        const topRow = mapLine(topAnchors, line, 0)
        oursPane.current?.setScrollLine(topRow)
        theirsPane.current?.setScrollLine(topRow)
      }
      if (baseAnchors) basePane.current?.setScrollLine(mapLine(baseAnchors, line, 0))
      return
    }
    if (source === 'base') {
      if (!baseAnchors) return
      const outputLine = mapLine(baseAnchors, line, 1)
      output.current?.setScrollLine(outputLine)
      if (topAnchors) {
        const topRow = mapLine(topAnchors, outputLine, 0)
        oursPane.current?.setScrollLine(topRow)
        theirsPane.current?.setScrollLine(topRow)
      }
      return
    }
    if (source !== 'ours') oursPane.current?.setScrollLine(line)
    if (source !== 'theirs') theirsPane.current?.setScrollLine(line)
    if (topAnchors) {
      const outputLine = mapLine(topAnchors, line, 1)
      output.current?.setScrollLine(outputLine)
      if (baseAnchors) basePane.current?.setScrollLine(mapLine(baseAnchors, outputLine, 0))
    }
  }
  const wasSidesCollapsed = useRef(sidesCollapsed)
  useEffect(() => {
    const wasCollapsed = wasSidesCollapsed.current
    wasSidesCollapsed.current = sidesCollapsed
    if (!wasCollapsed || sidesCollapsed) return

    if (syncScroll && lastOutputLine.current !== null) {
      const line = lastOutputLine.current
      if (topAnchors) {
        const topRow = mapLine(topAnchors, line, 0)
        oursPane.current?.setScrollLine(topRow)
        theirsPane.current?.setScrollLine(topRow)
      }
      if (showBase && baseAnchors) basePane.current?.setScrollLine(mapLine(baseAnchors, line, 0))
      return
    }

    const targetLine =
      currentBlock >= 0 ? state.blocks[currentBlock]!.start : (resolvedBySlot.get(state.current)?.start ?? null)
    const oursRow = oursActive
      ? rangeToAlignedRows(oursActive, sideAlignment.oursLineToRow, sideAlignment.rowCount).start
      : topAnchors && targetLine !== null
        ? mapLine(topAnchors, targetLine, 0)
        : null
    const theirsRow = theirsActive
      ? rangeToAlignedRows(theirsActive, sideAlignment.theirsLineToRow, sideAlignment.rowCount).start
      : topAnchors && targetLine !== null
        ? mapLine(topAnchors, targetLine, 0)
        : null
    if (oursRow !== null) oursPane.current?.scrollToLine(oursRow, 'auto')
    if (theirsRow !== null) theirsPane.current?.scrollToLine(theirsRow, 'auto')
    if (showBase) {
      const baseLine = baseActive ? baseActive.start : baseAnchors && targetLine !== null ? mapLine(baseAnchors, targetLine, 0) : null
      if (baseLine !== null) basePane.current?.scrollToLine(baseLine, 'auto')
    }
  }, [sidesCollapsed])
  const syncHorizontal = (source: 'ours' | 'theirs', left: number) => {
    if (!syncScroll) return
    if (source !== 'ours') oursPane.current?.setScrollLeft(left)
    if (source !== 'theirs') theirsPane.current?.setScrollLeft(left)
  }

  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const canSave = state.blocks.length === 0 && stray === 0 && !saving
  const save = async () => {
    setSaving(true)
    setSaveError(null)
    try {
      await onSave(eol === '\n' ? text : text.replace(/\n/g, eol))
    } catch (cause) {
      setSaveError(failure(cause))
    } finally {
      setSaving(false)
    }
  }

  // A programmatic edit clears the native undo stack, so undo and redo run on the history instead.
  const undo = useCallback(() => dispatch({ type: 'undo' }), [dispatch])
  const redo = useCallback(() => dispatch({ type: 'redo' }), [dispatch])
  const onHistory = useCallback((direction: 'undo' | 'redo') => dispatch({ type: direction }), [dispatch])
  // The shortcut is kept from the rest of the app, whose undo would act on the repository.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return
    // Let native undo/redo work inside the Find and Go-to-line inputs.
    if (event.target instanceof HTMLInputElement) return
    const key = event.key.toLowerCase()
    const undoKey = (event.metaKey || event.ctrlKey) && key === 'z'
    const redoKey = (undoKey && event.shiftKey) || (event.ctrlKey && !event.metaKey && key === 'y')
    if (!undoKey && !redoKey) return
    event.preventDefault()
    event.stopPropagation()
    if (undoKey && !event.shiftKey) undo()
    else redo()
  }

  const conflictsBySlot = useMemo(() => {
    const map = new Map<number, (typeof originalParse.conflicts)[number]>()
    originalParse.conflicts.forEach((block, slot) => map.set(slot, block))
    state.blocks.forEach((block, i) => {
      const slot = state.blockSlots[i]
      if (slot !== undefined) map.set(slot, block)
    })
    return map
  }, [originalParse.conflicts, state.blocks, state.blockSlots])

  const go = (action: { type: 'step'; delta: 1 | -1 } | { type: 'show'; slot: number }) => {
    dispatch(action)
    setTrip((n) => n + 1)
  }

  const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  const directory = slash >= 0 ? path.slice(0, slash + 1) : ''
  const name = slash >= 0 ? path.slice(slash + 1) : path
  const binary = stages.binary
  const isTreeConflict = !binary && !forceEditor && (stages.ours === null || stages.theirs === null) && originalParse.conflicts.length === 0
  const showEditor = !binary && !isTreeConflict

  // Output navigation: Find bar and Go-to-line bar.
  const mergeRootRef = useRef<HTMLDivElement>(null)
  const findInputRef = useRef<HTMLInputElement>(null)
  const gotoInputRef = useRef<HTMLInputElement>(null)
  const [findOpen, setFindOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [wholeWord, setWholeWord] = useState(false)
  const [activeMatch, setActiveMatch] = useState(-1)
  const [gotoOpen, setGotoOpen] = useState(false)
  const [gotoInput, setGotoInput] = useState('')
  const [gotoError, setGotoError] = useState(false)
  const [cursor, setCursor] = useState<CursorPosition>({ line: 1, column: 1, offset: 0 })

  const matches = useMemo(
    () => (findOpen && query ? findMatches(lines, query, { caseSensitive, wholeWord }, marks) : []),
    [findOpen, lines, query, caseSensitive, wholeWord, marks],
  )
  const lineMatches = useMemo(() => matchesByLine(matches, activeMatch), [matches, activeMatch])

  const searchKey = `${findOpen ? 1 : 0}\0${query}\0${caseSensitive ? 1 : 0}\0${wholeWord ? 1 : 0}`
  const prevSearchKey = useRef(searchKey)
  useEffect(() => {
    const keyChanged = prevSearchKey.current !== searchKey
    prevSearchKey.current = searchKey
    if (!findOpen) return
    if (keyChanged) {
      const next = nearestMatchIndex(matches, cursor.offset)
      setActiveMatch(next)
      if (next >= 0) {
        const target = matches[next]!
        output.current?.revealPosition(target.line, target.start, 'auto')
      }
      return
    }
    setActiveMatch((prev) => {
      if (matches.length === 0) return -1
      if (prev < 0) return 0
      return Math.min(prev, matches.length - 1)
    })
  }, [searchKey, findOpen, matches, cursor.offset])

  const openFind = useCallback(() => {
    if (aiPanelMode === 'expanded') setAiPanelMode('docked')
    setGotoOpen(false)
    setGotoError(false)
    const selection = output.current?.getSelection()
    if (selection && selection.text && !selection.text.includes('\n')) {
      setQuery(selection.text)
    }
    setFindOpen(true)
    requestAnimationFrame(() => {
      findInputRef.current?.focus()
      findInputRef.current?.select()
    })
  }, [aiPanelMode])

  const closeFind = useCallback(() => {
    setFindOpen(false)
    const target = activeMatch >= 0 ? matches[activeMatch] : undefined
    if (target) {
      output.current?.focusRange(target.offset, target.offset + target.length, 'auto')
    } else {
      const selection = output.current?.getSelection()
      output.current?.focusRange(selection?.start ?? 0, selection?.end ?? 0, 'auto')
    }
  }, [activeMatch, matches])

  const stepMatch = useCallback(
    (delta: 1 | -1) => {
      if (matches.length === 0) return
      const next = ((activeMatch < 0 ? (delta > 0 ? -1 : 0) : activeMatch) + delta + matches.length) % matches.length
      setActiveMatch(next)
      const target = matches[next]!
      output.current?.revealPosition(target.line, target.start, 'smooth')
    },
    [matches, activeMatch],
  )

  const openGoto = useCallback(() => {
    if (aiPanelMode === 'expanded') setAiPanelMode('docked')
    setGotoOpen(true)
    setGotoInput('')
    setGotoError(false)
    requestAnimationFrame(() => gotoInputRef.current?.focus())
  }, [aiPanelMode])

  const closeGoto = useCallback(() => {
    setGotoOpen(false)
    setGotoError(false)
    const selection = output.current?.getSelection()
    output.current?.focusRange(selection?.start ?? 0, selection?.end ?? 0, 'auto')
  }, [])

  const submitGoto = () => {
    const target = parseLineTarget(gotoInput, lines.length)
    if (!target) {
      setGotoError(true)
      return
    }
    const offset = offsetForPosition(lines, target.line, target.column)
    setGotoOpen(false)
    setGotoError(false)
    output.current?.focusRange(offset, offset, 'smooth')
  }

  useEffect(() => {
    if (!showEditor) return
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing) return
      const ui = useUi.getState()
      if (ui.dialog || ui.menu) return
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest('[role="dialog"], .og-menu, .og-fuzzy, .og-terminal, [data-testid="chat-panel"]')) return

      const key = event.key.toLowerCase()
      const outsideMerge = target !== null && !mergeRootRef.current?.contains(target) && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')
      const inMergeInput = target instanceof HTMLInputElement && Boolean(mergeRootRef.current?.contains(target))

      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && key === 'f') {
        if (outsideMerge) return
        event.preventDefault()
        event.stopPropagation()
        openFind()
        return
      }
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && key === 's') {
        if (outsideMerge || !canSave) return
        event.preventDefault()
        event.stopPropagation()
        void save()
        return
      }
      if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && key === 'g') {
        if (outsideMerge) return
        event.preventDefault()
        event.stopPropagation()
        openGoto()
        return
      }
      if (!outsideMerge && !inMergeInput) {
        if ((event.altKey && !event.metaKey && !event.ctrlKey && event.key === 'ArrowDown') || (event.key === 'F7' && !event.shiftKey)) {
          if (total > 0) {
            event.preventDefault()
            event.stopPropagation()
            go({ type: 'step', delta: 1 })
            return
          }
        }
        if ((event.altKey && !event.metaKey && !event.ctrlKey && event.key === 'ArrowUp') || (event.key === 'F7' && event.shiftKey)) {
          if (total > 0) {
            event.preventDefault()
            event.stopPropagation()
            go({ type: 'step', delta: -1 })
            return
          }
        }
        if (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && currentBlock >= 0) {
          const choice = key === '1' ? 'ours' : key === '2' ? 'theirs' : key === '3' ? 'both' : null
          if (choice) {
            event.preventDefault()
            event.stopPropagation()
            dispatch({ type: 'resolve', block: currentBlock, choice })
            return
          }
        }
      }
      const nextMatchKey = event.key === 'F3' || (event.metaKey && !event.ctrlKey && !event.altKey && key === 'g')
      if (nextMatchKey && findOpen && matches.length > 0) {
        event.preventDefault()
        event.stopPropagation()
        stepMatch(event.shiftKey ? -1 : 1)
        return
      }
      if (event.key === 'Escape') {
        if (aiPanelMode === 'expanded') {
          event.preventDefault()
          event.stopPropagation()
          setAiPanelMode('docked')
        } else if (gotoOpen) {
          event.preventDefault()
          event.stopPropagation()
          closeGoto()
        } else if (findOpen) {
          event.preventDefault()
          event.stopPropagation()
          closeFind()
        }
      }
    }
    window.addEventListener('keydown', onWindowKeyDown, true)
    return () => window.removeEventListener('keydown', onWindowKeyDown, true)
  }, [showEditor, canSave, total, currentBlock, aiPanelMode, findOpen, gotoOpen, matches.length, openFind, closeFind, openGoto, closeGoto, stepMatch])

  const handlePaneAddToChat = useCallback(
    (selection: {
      pane: MergePane
      startLine: number
      endLine: number
      startColumn?: number
      endColumn?: number
      selectedText: string
    }) => {
      if (!onAddToChat) return
      const paneLines =
        selection.pane === 'ours'
          ? (oursLines ?? NO_LINES)
          : selection.pane === 'theirs'
            ? (theirsLines ?? NO_LINES)
            : selection.pane === 'base'
              ? (baseLines ?? NO_LINES)
              : lines
      const paneLabel =
        selection.pane === 'ours'
          ? labels.ours
          : selection.pane === 'theirs'
            ? labels.theirs
            : selection.pane === 'base'
              ? 'common ancestor'
              : 'output'
      const conflictBlock = findRelevantConflictBlock({
        pane: selection.pane,
        startLine: selection.startLine,
        endLine: selection.endLine,
        blocks: state.blocks,
        oursRanges,
        theirsRanges,
        baseRanges: baseOriginalRanges,
      })
      onAddToChat(
        buildMergeChatSelection({
          pane: selection.pane,
          label: paneLabel,
          lines: paneLines,
          startLine: selection.startLine,
          endLine: selection.endLine,
          ...(selection.startColumn !== undefined && selection.endColumn !== undefined
            ? { startColumn: selection.startColumn, endColumn: selection.endColumn }
            : {}),
          selectedText: selection.selectedText,
          conflictBlock,
          labels,
        }),
      )
    },
    [onAddToChat, oursLines, theirsLines, baseLines, lines, labels, state.blocks, oursRanges, theirsRanges, baseOriginalRanges],
  )

  return (
    <div ref={mergeRootRef} className={cx('og-merge', className)} data-testid="merge-tool" onKeyDown={onKeyDown}>
      <header className="og-merge__header">
        <div className="og-merge__title-row">
          <GitMerge className="og-merge__icon" aria-hidden />
          <span className="og-merge__path" data-tip={path}>
            {directory && <span className="og-merge__directory">{directory}</span>}
            <span className="og-merge__name">{name}</span>
          </span>
          <div className="og-merge__sides">
            <span>
              Current: <span className="og-merge__side-name">
                <i className="og-merge__dot og-merge__dot--ours" />
                <span className="og-merge__side-branch">{labels.ours}</span>
              </span>
            </span>
            <span>
              Incoming: <span className="og-merge__side-name">
                <i className="og-merge__dot og-merge__dot--theirs" />
                <span className="og-merge__side-branch">{labels.theirs}</span>
              </span>
            </span>
          </div>
        </div>
        {showEditor && (
          <div className="og-merge__nav">
            <span
              className={cx('og-merge__counter', total > 0 && resolved === total && 'og-merge__counter--done')}
              data-testid="merge-counter"
              aria-live="polite"
            >
              {total === 0 ? 'No conflicts' : `${resolved} of ${total} conflicts resolved`}
            </span>
            {rerereApplied && (
              <span className="og-merge-rerere" data-testid="merge-rerere-badge">
                <History aria-hidden />
                <span>Pre-resolved by git rerere</span>
                {onForgetRerere && (
                  <button
                    type="button"
                    className="og-merge-rerere__forget"
                    data-testid="merge-rerere-forget"
                    disabled={forgettingRerere}
                    onClick={() => {
                      setForgettingRerere(true)
                      void Promise.resolve(onForgetRerere()).finally(() => setForgettingRerere(false))
                    }}
                  >
                    {forgettingRerere ? 'Restoring…' : 'Forget & re-resolve'}
                  </button>
                )}
              </span>
            )}
            {stray > 0 && (
              <span className="og-merge__warning" role="status">
                <TriangleAlert aria-hidden />A conflict marker is left over from an incomplete block. Remove it by
                hand to save.
              </span>
            )}
            <div className="og-merge__nav-end">
              {state.blocks.length > 1 && (
                <div className="og-merge__bulk">
                  <button
                    type="button"
                    className="og-merge-action og-merge-action--ours"
                    data-testid="merge-all-ours"
                    data-tip="Resolve all remaining conflicts in this file using Ours"
                    onClick={() => dispatch({ type: 'resolve-all', choice: 'ours' })}
                  >
                    All ours
                  </button>
                  <button
                    type="button"
                    className="og-merge-action og-merge-action--theirs"
                    data-testid="merge-all-theirs"
                    data-tip="Resolve all remaining conflicts in this file using Theirs"
                    onClick={() => dispatch({ type: 'resolve-all', choice: 'theirs' })}
                  >
                    All theirs
                  </button>
                </div>
              )}
              <div className="og-merge__nav-controls">
                <IconButton icon={ChevronUp} label="Previous conflict" tip="Previous conflict (Alt+↑)" disabled={total === 0} onClick={() => go({ type: 'step', delta: -1 })} />
                <IconButton icon={ChevronDown} label="Next conflict" tip="Next conflict (Alt+↓)" disabled={total === 0} onClick={() => go({ type: 'step', delta: 1 })} />
                <div className="og-merge__chips">
                  {snapshot.resolved.map((done, slot) => {
                    const origin = snapshot.origins[slot]
                    const statusLabel = done ? (origin ? `resolved (${ORIGIN_TIP[origin]})` : 'resolved') : 'unresolved'
                    const label = `Conflict ${slot + 1} — ${statusLabel}`
                    return (
                      <button
                        key={slot}
                        type="button"
                        className={cx('og-merge-chip', slot === state.current && 'og-merge-chip--current', done && 'og-merge-chip--resolved')}
                        data-testid="merge-chip"
                        data-conflict={slot}
                        aria-label={label}
                        data-tip={label}
                        aria-current={slot === state.current ? 'true' : undefined}
                        onClick={() => go({ type: 'show', slot })}
                      >
                        {done ? (
                          <>
                            <Check aria-hidden />
                            <span>{slot + 1}</span>
                          </>
                        ) : (
                          slot + 1
                        )}
                      </button>
                    )
                  })}
                </div>
              </div>
              <div className="og-merge__sync">
                <button
                  type="button"
                  className={cx('og-chip', wordDiffEnabled && 'og-chip--active')}
                  aria-pressed={wordDiffEnabled}
                  data-testid="merge-word-diff"
                  data-tip="Highlight the words that changed within a line"
                  onClick={toggleWordDiff}
                >
                  Word diff
                </button>
                <IconButton
                  icon={syncScroll ? Link2 : Unlink2}
                  active={syncScroll}
                  aria-pressed={syncScroll}
                  data-testid="merge-sync-scroll"
                  label={syncScroll ? 'Synchronized scrolling on' : 'Synchronized scrolling off'}
                  tip={syncScroll ? 'Synced scrolling (click to unlink)' : 'Independent scrolling (click to sync)'}
                  onClick={() => setSyncScroll((value) => !value)}
                />
              </div>
              <div className="og-merge__views">
                <button
                  type="button"
                  className={cx('og-chip', !sidesCollapsed && 'og-chip--active')}
                  data-testid="merge-toggle-sides"
                  aria-pressed={!sidesCollapsed}
                  data-tip={sidesCollapsed ? 'Show Ours / Theirs panes' : 'Collapse Ours / Theirs panes'}
                  onClick={toggleSidesCollapsed}
                >
                  <Columns2 className="og-btn__icon" aria-hidden />
                  Sides
                </button>
                {hasBaseStage && (
                  <button
                    type="button"
                    className={cx('og-chip', showBase && !sidesCollapsed && 'og-chip--active')}
                    data-testid="merge-toggle-base"
                    aria-pressed={showBase && !sidesCollapsed}
                    data-tip="Show common ancestor (Base) pane"
                    onClick={() => {
                      if (sidesCollapsed) {
                        setShowBase(true)
                        setSidesCollapsed(false)
                      } else {
                        setShowBase((value) => !value)
                      }
                    }}
                  >
                    <Columns3 className="og-btn__icon" aria-hidden />
                    Base
                  </button>
                )}
              </div>
              <div className="og-merge__history">
                <IconButton icon={Undo2} label="Undo" disabled={state.index === 0} onClick={undo} />
                <IconButton icon={Redo2} label="Redo" disabled={state.index === state.history.length - 1} onClick={redo} />
                {state.index > 0 && (
                  <IconButton
                    icon={RotateCcw}
                    label="Reset file"
                    tip="Reset this file to initial conflicts"
                    data-testid="merge-reset-file"
                    onClick={() => dispatch({ type: 'reset', text: source })}
                  />
                )}
              </div>
            </div>
          </div>
        )}
      </header>

      {binary ? (
        <BinaryMerge
          path={path}
          labels={labels}
          hasBase={images ? images.base !== null : stages.base !== null}
          images={images}
          onTakeSide={onTakeSide}
        />
      ) : isTreeConflict ? (
        <TreeConflictMerge
          path={path}
          stages={stages}
          labels={labels}
          onTakeSide={onTakeSide}
          onDeleteFile={onDeleteFile}
          onEditManually={() => setForceEditor(true)}
          onAddToChat={onAddToChat}
        />
      ) : (
        <div
          className={cx(
            'og-merge__panes',
            !sidesCollapsed && showBase && hasBaseStage && 'og-merge__panes--with-base',
            hasAiProposal && aiPanelMode === 'docked' && 'og-merge__panes--has-ai',
            sidesCollapsed && 'og-merge__panes--sides-collapsed',
          )}
        >
          {sidesCollapsed ? (
            <button
              type="button"
              className="og-merge-sides-collapsed"
              data-testid="merge-sides-collapsed"
              aria-expanded={false}
              aria-label="Expand Ours and Theirs panes"
              onClick={() => setSidesCollapsed(false)}
            >
              <ChevronRight className="og-merge-sides-collapsed__caret" aria-hidden />
              <span className="og-merge-sides-collapsed__side">
                <i className="og-merge__dot og-merge__dot--ours" aria-hidden />
                <span className="og-merge-sides-collapsed__title">Ours</span>
                <span className="og-merge-pane__label">{labels.ours}</span>
              </span>
              {showBase && hasBaseStage && (
                <>
                  <span className="og-merge-sides-collapsed__sep" aria-hidden>
                    /
                  </span>
                  <span className="og-merge-sides-collapsed__side">
                    <i className="og-merge__dot og-merge__dot--base" aria-hidden />
                    <span className="og-merge-sides-collapsed__title">Base</span>
                  </span>
                </>
              )}
              <span className="og-merge-sides-collapsed__sep" aria-hidden>
                /
              </span>
              <span className="og-merge-sides-collapsed__side">
                <i className="og-merge__dot og-merge__dot--theirs" aria-hidden />
                <span className="og-merge-sides-collapsed__title">Theirs</span>
                <span className="og-merge-pane__label">{labels.theirs}</span>
              </span>
              <span className="og-merge-sides-collapsed__action">
                <span>Show panes</span>
                <ChevronDown aria-hidden />
              </span>
            </button>
          ) : (
            <>
              <SidePane
                side="ours"
                label={labels.ours}
                paneRef={oursPane}
                lines={oursLines}
                tokens={oursTokens}
                rowToLine={oursLines ? sideAlignment.oursRowToLine : undefined}
                deletedBaseRowToLine={oursLines && baseLines ? sideAlignment.oursDeletedBaseLine : undefined}
                baseLines={baseLines}
                baseTokens={baseTokens}
                active={oursActive}
                activeBase={baseActive}
                activePicks={activePicks}
                onTogglePick={togglePickSide('ours')}
                onScrollLine={(line) => syncFrom('ours', line)}
                onScrollLeft={(left) => syncHorizontal('ours', left)}
                getWordSpans={wordDiffEnabled ? sideWordDiffs.ours : undefined}
                onAddToChat={onAddToChat ? handlePaneAddToChat : undefined}
              />
              {showBase && hasBaseStage && (
                <SidePane
                  side="base"
                  label="common ancestor"
                  paneRef={basePane}
                  lines={baseLines}
                  tokens={baseTokens}
                  active={baseActive}
                  onScrollLine={(line) => syncFrom('base', line)}
                  onAddToChat={onAddToChat ? handlePaneAddToChat : undefined}
                  headerAction={
                    useBaseForCurrent && (
                      <Button size="sm" data-testid="merge-use-base" onClick={useBaseForCurrent}>
                        Use base
                      </Button>
                    )
                  }
                />
              )}
              <SidePane
                side="theirs"
                label={labels.theirs}
                paneRef={theirsPane}
                lines={theirsLines}
                tokens={theirsTokens}
                rowToLine={theirsLines ? sideAlignment.theirsRowToLine : undefined}
                deletedBaseRowToLine={theirsLines && baseLines ? sideAlignment.theirsDeletedBaseLine : undefined}
                baseLines={baseLines}
                baseTokens={baseTokens}
                active={theirsActive}
                activeBase={baseActive}
                activePicks={activePicks}
                onTogglePick={togglePickSide('theirs')}
                onScrollLine={(line) => syncFrom('theirs', line)}
                onScrollLeft={(left) => syncHorizontal('theirs', left)}
                getWordSpans={wordDiffEnabled ? sideWordDiffs.theirs : undefined}
                onAddToChat={onAddToChat ? handlePaneAddToChat : undefined}
                headerAction={
                  <IconButton
                    icon={ChevronUp}
                    size="sm"
                    label="Collapse Ours / Theirs panes"
                    data-testid="merge-collapse-sides"
                    aria-expanded={true}
                    onClick={toggleSidesCollapsed}
                  />
                }
              />
            </>
          )}
          <section className="og-merge-pane og-merge-pane--output">
            <div className="og-merge-pane__header">
              <h2 className="og-merge-pane__title">Output</h2>
              <span className="og-merge-pane__hint">Editable</span>
              <div className="og-merge-pane__tools">
                <button
                  type="button"
                  className="og-merge-pane__pos"
                  data-testid="merge-goto-line"
                  data-tip="Go to line (Ctrl+G)"
                  onClick={openGoto}
                >
                  Ln {cursor.line}, Col {cursor.column}
                </button>
                <IconButton
                  icon={Search}
                  label="Find in output"
                  tip="Find in output (⌘F)"
                  data-testid="merge-find-toggle"
                  aria-expanded={findOpen}
                  onClick={() => (findOpen ? closeFind() : openFind())}
                />
              </div>
            </div>
            {aiProposal && aiProposal.hunks.length > 0 && (
              <AiResolutionReview
                proposal={aiProposal}
                conflictsBySlot={conflictsBySlot}
                mode={aiPanelMode}
                onModeChange={setAiPanelMode}
                onFocusConflict={(slot) => go({ type: 'show', slot })}
                onApplyHunk={(hunk) => {
                  dispatch({ type: 'apply-ai-hunks', hunks: [{ slot: hunk.index, lines: hunk.lines }] })
                  onApplyAiHunk?.(hunk)
                }}
                onApplyAll={() => {
                  dispatch({
                    type: 'apply-ai-hunks',
                    hunks: aiProposal.hunks.map((h) => ({ slot: h.index, lines: h.lines })),
                  })
                  onApplyAllAi?.()
                }}
                onDismiss={(slot) => onDismissAi?.(slot)}
              />
            )}
            {findOpen && (
              <div className="og-merge-find" role="search" aria-label="Find in output" data-testid="merge-find-bar">
                <div className="og-merge-find__box">
                  <Search className="og-merge-find__icon" aria-hidden />
                  <input
                    ref={findInputRef}
                    type="text"
                    className="og-merge-find__input"
                    data-testid="merge-find-input"
                    aria-label="Find in output"
                    placeholder="Find in output…"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing) return
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        stepMatch(event.shiftKey ? -1 : 1)
                      } else if (event.key === 'Escape') {
                        event.preventDefault()
                        event.stopPropagation()
                        closeFind()
                      }
                    }}
                  />
                  <button
                    type="button"
                    className={cx('og-merge-find__toggle', caseSensitive && 'og-merge-find__toggle--active')}
                    data-testid="merge-find-case"
                    aria-label="Match case"
                    aria-pressed={caseSensitive}
                    data-tip="Match case"
                    onClick={() => setCaseSensitive((value) => !value)}
                  >
                    <CaseSensitive aria-hidden />
                  </button>
                  <button
                    type="button"
                    className={cx('og-merge-find__toggle', wholeWord && 'og-merge-find__toggle--active')}
                    data-testid="merge-find-word"
                    aria-label="Whole word"
                    aria-pressed={wholeWord}
                    data-tip="Whole word"
                    onClick={() => setWholeWord((value) => !value)}
                  >
                    <WholeWord aria-hidden />
                  </button>
                </div>
                <span
                  className={cx('og-merge-find__count', query && matches.length === 0 && 'og-merge-find__count--empty')}
                  data-testid="merge-find-count"
                  aria-live="polite"
                >
                  {!query ? '' : matches.length === 0 ? 'No matches' : `${activeMatch + 1} of ${matches.length}`}
                </span>
                <IconButton
                  icon={ChevronUp}
                  label="Previous match"
                  data-testid="merge-find-prev"
                  disabled={matches.length === 0}
                  onClick={() => stepMatch(-1)}
                />
                <IconButton
                  icon={ChevronDown}
                  label="Next match"
                  data-testid="merge-find-next"
                  disabled={matches.length === 0}
                  onClick={() => stepMatch(1)}
                />
                <IconButton icon={X} label="Close find" data-testid="merge-find-close" onClick={closeFind} />
              </div>
            )}
            {gotoOpen && (
              <form
                className="og-merge-goto"
                data-testid="merge-goto-bar"
                onSubmit={(event) => {
                  event.preventDefault()
                  submitGoto()
                }}
              >
                <label className="og-merge-goto__label" htmlFor="og-merge-goto-input">
                  Go to line
                </label>
                <input
                  id="og-merge-goto-input"
                  ref={gotoInputRef}
                  type="text"
                  className={cx('og-merge-goto__input', gotoError && 'og-merge-goto__input--error')}
                  data-testid="merge-goto-input"
                  aria-label="Go to line"
                  placeholder={`Line (1–${lines.length}) or line:col`}
                  value={gotoInput}
                  onChange={(event) => {
                    setGotoInput(event.target.value)
                    if (gotoError) setGotoError(false)
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                      event.preventDefault()
                      event.stopPropagation()
                      closeGoto()
                    }
                  }}
                />
                <Button type="submit" size="sm" variant="primary">
                  Go
                </Button>
                <IconButton icon={X} label="Close go to line" onClick={closeGoto} />
              </form>
            )}
            <OutputEditor
              ref={output}
              text={text}
              lines={lines}
              blocks={state.blocks}
              blockDeletions={blockDeletions}
              blockSlots={state.blockSlots}
              current={state.current}
              marks={marks}
              resolvedRegions={resolvedRegions}
              origins={snapshot.origins}
              caret={state.caret}
              labels={labels}
              language={language}
              lineMatches={lineMatches}
              wordSpans={outputWordDiffs}
              onChange={(next, caret) => dispatch({ type: 'edit', text: next, caret, now: Date.now() })}
              onResolve={(block, choice) => dispatch({ type: 'resolve', block, choice })}
              onAskAiHunk={onAskAiHunk ? (_block, slot) => onAskAiHunk(slot) : undefined}
              askingHunk={askingHunk}
              onSelectConflict={(slot) => go({ type: 'show', slot })}
              onHistory={onHistory}
              onScrollLine={(line) => syncFrom('output', line)}
              onCursorChange={setCursor}
              onAddToChat={onAddToChat ? handlePaneAddToChat : undefined}
            />
          </section>
        </div>
      )}

      <footer className="og-merge__footer">
        <div className="og-merge__footer-note">
          {saveError && (
            <p className="og-error-text" role="alert">
              {saveError}
            </p>
          )}
        </div>
        {showEditor && onSuggest && (
          <Button variant="ghost" icon={Sparkles} data-testid="merge-suggest" disabled={saving || suggesting} onClick={onSuggest}>
            {suggesting && <Spinner />}
            Suggest a resolution
          </Button>
        )}
        <Button variant="ghost" className="og-merge__abort" disabled={saving} onClick={onCancel}>
          {cancelLabel}
        </Button>
        {showEditor && (
          <Button
            variant="primary"
            icon={Save}
            data-testid="merge-save"
            disabled={!canSave}
            data-tip={canSave ? undefined : 'Resolve every conflict first'}
            onClick={() => void save()}
          >
            {saving && <Spinner />}
            Save &amp; stage
          </Button>
        )}
      </footer>
    </div>
  )
}
