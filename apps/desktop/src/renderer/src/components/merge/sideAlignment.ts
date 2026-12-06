/**
 * Aligns Ours and Theirs line-by-line by inserting phantom (-1) rows wherever
 * one side has lines the other lacks, so both top panes share one visual row
 * coordinate space.
 */
import { diffArrays } from 'diff'
import type { LineRange } from './sideRanges'

const MAX_DIFF_LINES = 20000
const DIFF_TIMEOUT_MS = 150

export interface SideAlignment {
  rowCount: number
  /** Visual row index -> 0-based line index in Ours, or -1 for a phantom row. */
  oursRowToLine: Int32Array
  /** Visual row index -> 0-based line index in Theirs, or -1 for a phantom row. */
  theirsRowToLine: Int32Array
  /** 0-based line index in Ours -> visual row index. */
  oursLineToRow: Int32Array
  /** 0-based line index in Theirs -> visual row index. */
  theirsLineToRow: Int32Array
}

function singleSideAlignment(length: number, side: 'ours' | 'theirs'): SideAlignment {
  const rowToSelf = new Int32Array(length)
  const lineToSelf = new Int32Array(length)
  const rowToOther = new Int32Array(length)
  for (let i = 0; i < length; i++) {
    rowToSelf[i] = i
    lineToSelf[i] = i
    rowToOther[i] = -1
  }
  return side === 'ours'
    ? {
        rowCount: length,
        oursRowToLine: rowToSelf,
        theirsRowToLine: rowToOther,
        oursLineToRow: lineToSelf,
        theirsLineToRow: new Int32Array(0),
      }
    : {
        rowCount: length,
        oursRowToLine: rowToOther,
        theirsRowToLine: rowToSelf,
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

  return { rowCount, oursRowToLine, theirsRowToLine, oursLineToRow, theirsLineToRow }
}

/**
 * Compute aligned visual rows across `oursLines` and `theirsLines`.
 * Falls back to naive 1:1 pairing with trailing phantom rows if diffing exceeds
 * the line cap or time budget.
 */
export function alignSides(oursLines: readonly string[] | null, theirsLines: readonly string[] | null): SideAlignment {
  if (!oursLines && !theirsLines) {
    return {
      rowCount: 0,
      oursRowToLine: new Int32Array(0),
      theirsRowToLine: new Int32Array(0),
      oursLineToRow: new Int32Array(0),
      theirsLineToRow: new Int32Array(0),
    }
  }
  if (oursLines && !theirsLines) return singleSideAlignment(oursLines.length, 'ours')
  if (!oursLines && theirsLines) return singleSideAlignment(theirsLines.length, 'theirs')

  const ours = oursLines!
  const theirs = theirsLines!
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
  const oursLineToRow = new Int32Array(ours.length)
  const theirsLineToRow = new Int32Array(theirs.length)

  for (let row = 0; row < rowCount; row++) {
    const ol = oursRowToLine[row]!
    if (ol >= 0) oursLineToRow[ol] = row
    const tl = theirsRowToLine[row]!
    if (tl >= 0) theirsLineToRow[tl] = row
  }

  return { rowCount, oursRowToLine, theirsRowToLine, oursLineToRow, theirsLineToRow }
}

/** Map a half-open line range in one side's file into aligned visual row coordinates. */
export function rangeToAlignedRows(range: LineRange, lineToRow: Int32Array, rowCount: number): LineRange {
  const start = range.start < lineToRow.length ? lineToRow[range.start]! : rowCount
  const end = range.end > range.start ? (range.end - 1 < lineToRow.length ? lineToRow[range.end - 1]! + 1 : rowCount) : start
  return { start, end }
}
