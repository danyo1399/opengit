/**
 * Aligns Ours and Theirs line-by-line by inserting phantom (-1) rows wherever
 * one side has lines the other lacks, so both top panes share one visual row
 * coordinate space.
 */
import { diffArrays } from 'diff'
import type { LineRange } from './sideRanges'

const MAX_DIFF_LINES = 20000
const MAX_THREE_WAY_DIFF_LINES = 30000
const DIFF_TIMEOUT_MS = 150

export interface SideAlignment {
  rowCount: number
  /** Visual row index -> 0-based line index in Ours, or -1 when Ours has no live line at this row. */
  oursRowToLine: Int32Array
  /** Visual row index -> 0-based line index in Theirs, or -1 when Theirs has no live line at this row. */
  theirsRowToLine: Int32Array
  /**
   * Visual row index -> 0-based line index in Base that was deleted by Ours,
   * or -1 if this row is a live line or a pure alignment phantom spacer.
   * Only >= 0 when `oursRowToLine[row] === -1`.
   */
  oursDeletedBaseLine: Int32Array
  /**
   * Visual row index -> 0-based line index in Base that was deleted by Theirs,
   * or -1 if this row is a live line or a pure alignment phantom spacer.
   * Only >= 0 when `theirsRowToLine[row] === -1`.
   */
  theirsDeletedBaseLine: Int32Array
  /** 0-based line index in Ours -> visual row index. */
  oursLineToRow: Int32Array
  /** 0-based line index in Theirs -> visual row index. */
  theirsLineToRow: Int32Array
}

function filledMinusOne(length: number): Int32Array {
  return new Int32Array(length).fill(-1)
}

function buildLineToRow(rowToLine: Int32Array, lineCount: number): Int32Array {
  const lineToRow = new Int32Array(lineCount)
  for (let row = 0; row < rowToLine.length; row++) {
    const line = rowToLine[row]!
    if (line >= 0) lineToRow[line] = row
  }
  return lineToRow
}

function singleSideAlignment(length: number, side: 'ours' | 'theirs'): SideAlignment {
  const rowToSelf = new Int32Array(length)
  const lineToSelf = new Int32Array(length)
  const rowToOther = filledMinusOne(length)
  const oursDeletedBaseLine = filledMinusOne(length)
  const theirsDeletedBaseLine = filledMinusOne(length)
  for (let i = 0; i < length; i++) {
    rowToSelf[i] = i
    lineToSelf[i] = i
  }
  return side === 'ours'
    ? {
        rowCount: length,
        oursRowToLine: rowToSelf,
        theirsRowToLine: rowToOther,
        oursDeletedBaseLine,
        theirsDeletedBaseLine,
        oursLineToRow: lineToSelf,
        theirsLineToRow: new Int32Array(0),
      }
    : {
        rowCount: length,
        oursRowToLine: rowToOther,
        theirsRowToLine: rowToSelf,
        oursDeletedBaseLine,
        theirsDeletedBaseLine,
        oursLineToRow: new Int32Array(0),
        theirsLineToRow: lineToSelf,
      }
}

function naivePairAlignment(oursLength: number, theirsLength: number): SideAlignment {
  const rowCount = Math.max(oursLength, theirsLength)
  const oursRowToLine = new Int32Array(rowCount)
  const theirsRowToLine = new Int32Array(rowCount)
  const oursLineToRow = new Int32Array(oursLength)
  const theirsLineToRow = new Int32Array(theirsLength)

  for (let row = 0; row < rowCount; row++) {
    if (row < oursLength) {
      oursRowToLine[row] = row
      oursLineToRow[row] = row
    } else {
      oursRowToLine[row] = -1
    }
    if (row < theirsLength) {
      theirsRowToLine[row] = row
      theirsLineToRow[row] = row
    } else {
      theirsRowToLine[row] = -1
    }
  }

  return {
    rowCount,
    oursRowToLine,
    theirsRowToLine,
    oursDeletedBaseLine: filledMinusOne(rowCount),
    theirsDeletedBaseLine: filledMinusOne(rowCount),
    oursLineToRow,
    theirsLineToRow,
  }
}

function alignTwoWay(ours: readonly string[], theirs: readonly string[]): SideAlignment {
  if (ours.length + theirs.length > MAX_DIFF_LINES) {
    return naivePairAlignment(ours.length, theirs.length)
  }

  const parts = diffArrays([...ours], [...theirs], { timeout: DIFF_TIMEOUT_MS })
  if (!parts) {
    return naivePairAlignment(ours.length, theirs.length)
  }

  const oursRows: number[] = []
  const theirsRows: number[] = []
  let oursIdx = 0
  let theirsIdx = 0
  let i = 0

  while (i < parts.length) {
    const part = parts[i]!
    if (!part.added && !part.removed) {
      for (let k = 0; k < part.value.length; k++) {
        oursRows.push(oursIdx++)
        theirsRows.push(theirsIdx++)
      }
      i++
      continue
    }

    let remCount = 0
    let addCount = 0
    while (i < parts.length && (parts[i]!.added || parts[i]!.removed)) {
      if (parts[i]!.removed) remCount += parts[i]!.value.length
      else addCount += parts[i]!.value.length
      i++
    }
    const span = Math.max(remCount, addCount)
    for (let k = 0; k < span; k++) {
      oursRows.push(k < remCount ? oursIdx++ : -1)
      theirsRows.push(k < addCount ? theirsIdx++ : -1)
    }
  }

  const rowCount = oursRows.length
  const oursRowToLine = Int32Array.from(oursRows)
  const theirsRowToLine = Int32Array.from(theirsRows)

  return {
    rowCount,
    oursRowToLine,
    theirsRowToLine,
    oursDeletedBaseLine: filledMinusOne(rowCount),
    theirsDeletedBaseLine: filledMinusOne(rowCount),
    oursLineToRow: buildLineToRow(oursRowToLine, ours.length),
    theirsLineToRow: buildLineToRow(theirsRowToLine, theirs.length),
  }
}

function matchBaseToSide(base: readonly string[], side: readonly string[]): Int32Array | null {
  const parts = diffArrays([...base], [...side], { timeout: DIFF_TIMEOUT_MS })
  if (!parts) return null
  const match = filledMinusOne(base.length)
  let bIdx = 0
  let sIdx = 0
  for (const part of parts) {
    if (!part.added && !part.removed) {
      for (let k = 0; k < part.value.length; k++) {
        match[bIdx++] = sIdx++
      }
    } else if (part.removed) {
      bIdx += part.value.length
    } else {
      sIdx += part.value.length
    }
  }
  return match
}

function alignThreeWay(
  ours: readonly string[],
  theirs: readonly string[],
  base: readonly string[],
): SideAlignment {
  if (ours.length + theirs.length + base.length > MAX_THREE_WAY_DIFF_LINES) {
    return alignTwoWay(ours, theirs)
  }

  const oursMatch = matchBaseToSide(base, ours)
  const theirsMatch = matchBaseToSide(base, theirs)
  if (!oursMatch || !theirsMatch) {
    return alignTwoWay(ours, theirs)
  }

  const oursRows: number[] = []
  const theirsRows: number[] = []
  const oursDelRows: number[] = []
  const theirsDelRows: number[] = []

  const pushRow = (o: number, t: number, oDel: number, tDel: number) => {
    oursRows.push(o)
    theirsRows.push(t)
    oursDelRows.push(oDel)
    theirsDelRows.push(tDel)
  }

  const emitOneSideDeleted = (
    keptIsOurs: boolean,
    keptMatch: Int32Array,
    bStart: number,
    bEnd: number,
    keptStart: number,
    keptEnd: number,
  ) => {
    let cursor = keptStart
    const pendingBase: number[] = []
    const flushGap = (targetCursor: number) => {
      const gapLen = targetCursor - cursor
      const span = Math.max(gapLen, pendingBase.length)
      for (let k = 0; k < span; k++) {
        const line = k < gapLen ? cursor + k : -1
        const delBase = k < pendingBase.length ? pendingBase[k]! : -1
        if (keptIsOurs) pushRow(line, -1, -1, delBase)
        else pushRow(-1, line, delBase, -1)
      }
      pendingBase.length = 0
    }

    for (let b = bStart; b < bEnd; b++) {
      const matched = keptMatch[b]!
      if (matched >= 0) {
        flushGap(matched)
        if (keptIsOurs) pushRow(matched, -1, -1, b)
        else pushRow(-1, matched, b, -1)
        cursor = matched + 1
      } else {
        pendingBase.push(b)
      }
    }
    flushGap(keptEnd)
  }

  const emitBothSidesRegion = (
    bStart: number,
    bEnd: number,
    oStart: number,
    oEnd: number,
    tStart: number,
    tEnd: number,
  ) => {
    const oursLineToBase = new Map<number, number>()
    const theirsLineToBase = new Map<number, number>()
    for (let b = bStart; b < bEnd; b++) {
      const om = oursMatch[b]!
      if (om >= 0) oursLineToBase.set(om, b)
      const tm = theirsMatch[b]!
      if (tm >= 0) theirsLineToBase.set(tm, b)
    }

    const oursSlice = ours.slice(oStart, oEnd)
    const theirsSlice = theirs.slice(tStart, tEnd)
    const parts = diffArrays(oursSlice, theirsSlice, { timeout: DIFF_TIMEOUT_MS })
    if (!parts) {
      const remCount = oEnd - oStart
      const addCount = tEnd - tStart
      const span = Math.max(remCount, addCount)
      for (let k = 0; k < span; k++) {
        const o = k < remCount ? oStart + k : -1
        const t = k < addCount ? tStart + k : -1
        if (o >= 0 && t >= 0) {
          pushRow(o, t, -1, -1)
        } else if (o >= 0) {
          pushRow(o, -1, -1, oursLineToBase.get(o) ?? -1)
        } else if (t >= 0) {
          pushRow(-1, t, theirsLineToBase.get(t) ?? -1, -1)
        }
      }
      return
    }

    let oIdx = 0
    let tIdx = 0
    let i = 0
    while (i < parts.length) {
      const part = parts[i]!
      if (!part.added && !part.removed) {
        for (let k = 0; k < part.value.length; k++) {
          pushRow(oStart + oIdx++, tStart + tIdx++, -1, -1)
        }
        i++
        continue
      }

      let remCount = 0
      let addCount = 0
      while (i < parts.length && (parts[i]!.added || parts[i]!.removed)) {
        if (parts[i]!.removed) remCount += parts[i]!.value.length
        else addCount += parts[i]!.value.length
        i++
      }

      const span = Math.max(remCount, addCount)
      for (let k = 0; k < span; k++) {
        const o = k < remCount ? oStart + oIdx++ : -1
        const t = k < addCount ? tStart + tIdx++ : -1
        if (o >= 0 && t >= 0) {
          const bO = oursLineToBase.get(o)
          const bT = theirsLineToBase.get(t)
          if (bO !== undefined && bT !== undefined) {
            if (bO < bT) {
              pushRow(o, -1, -1, bO)
              pushRow(-1, t, bT, -1)
            } else {
              pushRow(-1, t, bT, -1)
              pushRow(o, -1, -1, bO)
            }
          } else {
            pushRow(o, t, -1, -1)
          }
        } else if (o >= 0) {
          pushRow(o, -1, -1, oursLineToBase.get(o) ?? -1)
        } else if (t >= 0) {
          pushRow(-1, t, theirsLineToBase.get(t) ?? -1, -1)
        }
      }
    }
  }

  let bPrev = -1
  for (let bNext = 0; bNext <= base.length; bNext++) {
    const isEnd = bNext === base.length
    if (!isEnd && (oursMatch[bNext]! < 0 || theirsMatch[bNext]! < 0)) continue

    const bStart = bPrev + 1
    const bEnd = bNext
    const oStart = bPrev < 0 ? 0 : oursMatch[bPrev]! + 1
    const oEnd = isEnd ? ours.length : oursMatch[bNext]!
    const tStart = bPrev < 0 ? 0 : theirsMatch[bPrev]! + 1
    const tEnd = isEnd ? theirs.length : theirsMatch[bNext]!

    if (oStart === oEnd && tStart === tEnd) {
      // Both sides empty (including identical deletions of base lines).
    } else if (bStart === bEnd) {
      emitBothSidesRegion(bStart, bEnd, oStart, oEnd, tStart, tEnd)
    } else if (tStart === tEnd) {
      emitOneSideDeleted(true, oursMatch, bStart, bEnd, oStart, oEnd)
    } else if (oStart === oEnd) {
      emitOneSideDeleted(false, theirsMatch, bStart, bEnd, tStart, tEnd)
    } else {
      emitBothSidesRegion(bStart, bEnd, oStart, oEnd, tStart, tEnd)
    }

    if (!isEnd) {
      pushRow(oursMatch[bNext]!, theirsMatch[bNext]!, -1, -1)
    }
    bPrev = bNext
  }

  const rowCount = oursRows.length
  const oursRowToLine = Int32Array.from(oursRows)
  const theirsRowToLine = Int32Array.from(theirsRows)

  return {
    rowCount,
    oursRowToLine,
    theirsRowToLine,
    oursDeletedBaseLine: Int32Array.from(oursDelRows),
    theirsDeletedBaseLine: Int32Array.from(theirsDelRows),
    oursLineToRow: buildLineToRow(oursRowToLine, ours.length),
    theirsLineToRow: buildLineToRow(theirsRowToLine, theirs.length),
  }
}

/**
 * Compute aligned visual rows across `oursLines` and `theirsLines`.
 * When `baseLines` is provided, also tracks which missing rows are lines
 * deleted from `baseLines` vs pure alignment spacers.
 * Falls back to naive 1:1 pairing with trailing phantom rows if diffing exceeds
 * the line cap or time budget.
 */
export function alignSides(
  oursLines: readonly string[] | null,
  theirsLines: readonly string[] | null,
  baseLines?: readonly string[] | null,
): SideAlignment {
  if (!oursLines && !theirsLines) {
    return {
      rowCount: 0,
      oursRowToLine: new Int32Array(0),
      theirsRowToLine: new Int32Array(0),
      oursDeletedBaseLine: new Int32Array(0),
      theirsDeletedBaseLine: new Int32Array(0),
      oursLineToRow: new Int32Array(0),
      theirsLineToRow: new Int32Array(0),
    }
  }
  if (oursLines && !theirsLines) return singleSideAlignment(oursLines.length, 'ours')
  if (!oursLines && theirsLines) return singleSideAlignment(theirsLines.length, 'theirs')

  if (baseLines) {
    return alignThreeWay(oursLines!, theirsLines!, baseLines)
  }
  return alignTwoWay(oursLines!, theirsLines!)
}

/** Map a half-open line range in one side's file into aligned visual row coordinates. */
export function rangeToAlignedRows(range: LineRange, lineToRow: Int32Array, rowCount: number): LineRange {
  const start = range.start < lineToRow.length ? lineToRow[range.start]! : rowCount
  const end = range.end > range.start ? (range.end - 1 < lineToRow.length ? lineToRow[range.end - 1]! + 1 : rowCount) : start
  return { start, end }
}
