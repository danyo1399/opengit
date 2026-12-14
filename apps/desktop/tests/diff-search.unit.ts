import { describe, expect, it } from 'vitest'
import type { DiffLine, FileDiff } from '@opengit/core'
import { buildModel, segments, splitContextLines, type Mark } from '../src/renderer/src/components/diff/diffModel'
import {
  diffCellMatchKey,
  diffMatchesByCell,
  findDiffMatches,
  globToSearchRegexSource,
  MAX_DIFF_MATCHES,
  nearestDiffMatchIndex,
  scrollTopForMatch,
  searchMarkerSpans,
  stepDiffMatchIndex,
} from '../src/renderer/src/components/diff/diffSearch'

const line = (type: DiffLine['type'], text: string, oldLineNumber: number | null, newLineNumber: number | null): DiffLine => ({
  type,
  text,
  oldLineNumber,
  newLineNumber,
  noNewline: false,
})

function makeFile(hunks: FileDiff['hunks']): FileDiff {
  const all = hunks.flatMap((h) => h.lines)
  return {
    path: 'sample.ts',
    oldPath: 'sample.ts',
    status: 'modified',
    binary: false,
    additions: all.filter((l) => l.type === 'insert').length,
    deletions: all.filter((l) => l.type === 'delete').length,
    isImage: false,
    truncated: false,
    hunks,
  }
}

describe('diffSearch', () => {
  const sample = makeFile([
    {
      oldStart: 1,
      oldLines: 4,
      newStart: 1,
      newLines: 5,
      lines: [
        line('context', 'const quote = quoteQuery.data;', 1, 1),
        line('delete', 'const oldQuote = quoteAmount;', 2, null),
        line('insert', 'const apiCalculatedSellAmount = quote.sell_amount;', null, 2),
        line('insert', 'const apiCalculatedReceiptAmount = quote.receipt_amount;', null, 3),
        line('context', 'return apiCalculatedBuyAmount + apiCalculatedTaxAmount;', 3, 4),
        line('context', 'const file = "pageClient.tsx" + "other.tsx";', 4, 5),
      ],
    },
  ])

  it('finds plain text matches with case-sensitive and whole-word options', () => {
    const model = buildModel(sample, 'inline')
    expect(findDiffMatches(model, 'inline', '').matches).toEqual([])
    expect(findDiffMatches(model, 'inline', 'nonexistent').matches).toEqual([])

    const insensitive = findDiffMatches(model, 'inline', 'quote')
    expect(insensitive.error).toBeUndefined()
    expect(insensitive.matches.map((m) => m.text)).toEqual([
      'quote',
      'quote',
      'Quote',
      'quote',
      'quote',
      'quote',
    ])

    const sensitive = findDiffMatches(model, 'inline', 'Quote', { caseSensitive: true })
    expect(sensitive.matches.map((m) => [m.side, m.start, m.end, m.text])).toEqual([['old', 9, 14, 'Quote']])

    const wholeWord = findDiffMatches(model, 'inline', 'quote', { wholeWord: true })
    expect(wholeWord.matches.map((m) => [m.rowIndex, m.start, m.text])).toEqual([
      [0, 6, 'quote'],
      [2, 32, 'quote'],
      [3, 35, 'quote'],
    ])
  })

  it('supports glob patterns with wildcards, character classes, brace alternations, and escapes', () => {
    const model = buildModel(sample, 'inline')

    // Standalone '*' or '**' or '{*,**}' returns 0 matches cleanly.
    expect(globToSearchRegexSource('*')).toBeNull()
    expect(globToSearchRegexSource('**')).toBeNull()
    expect(globToSearchRegexSource('{*,**}')).toBeNull()
    expect(findDiffMatches(model, 'inline', '*', { mode: 'glob' }).matches).toEqual([])
    expect(findDiffMatches(model, 'inline', '**', { mode: 'glob' }).matches).toEqual([])

    // Middle '*' matches lazily so multiple matches on one line stay separate.
    const apiAmounts = findDiffMatches(model, 'inline', 'api*Amount', { mode: 'glob' })
    expect(apiAmounts.matches.map((m) => m.text)).toEqual([
      'apiCalculatedSellAmount',
      'apiCalculatedReceiptAmount',
      'apiCalculatedBuyAmount',
      'apiCalculatedTaxAmount',
    ])

    // Middle '*' can span spaces within a line.
    const acrossSpaces = findDiffMatches(model, 'inline', 'const * = quote*', { mode: 'glob' })
    expect(acrossSpaces.matches.map((m) => m.text)).toEqual([
      'const quote = quoteQuery',
      'const oldQuote = quoteAmount',
      'const apiCalculatedSellAmount = quote',
      'const apiCalculatedReceiptAmount = quote',
    ])

    // Leading '*' and trailing '*' expand over identifier characters without swallowing surrounding punctuation.
    const leadingStar = findDiffMatches(model, 'inline', '*Amount', { mode: 'glob' })
    expect(leadingStar.matches.map((m) => m.text)).toEqual([
      'quoteAmount',
      'apiCalculatedSellAmount',
      'sell_amount',
      'apiCalculatedReceiptAmount',
      'receipt_amount',
      'apiCalculatedBuyAmount',
      'apiCalculatedTaxAmount',
    ])

    const trailingStar = findDiffMatches(model, 'inline', 'quote*', { mode: 'glob', caseSensitive: true })
    expect(trailingStar.matches.map((m) => m.text)).toEqual([
      'quote',
      'quoteQuery',
      'quoteAmount',
      'quote',
      'quote',
    ])

    const bothStars = findDiffMatches(model, 'inline', '*Sell*', { mode: 'glob' })
    expect(bothStars.matches.map((m) => m.text)).toEqual(['apiCalculatedSellAmount', 'sell_amount'])
    expect(findDiffMatches(model, 'inline', '*Sell*', { mode: 'glob', caseSensitive: true }).matches.map((m) => m.text)).toEqual([
      'apiCalculatedSellAmount',
    ])

    // Escaped regex metacharacters like '.' work literally in glob mode.
    const tsxFiles = findDiffMatches(model, 'inline', '*.tsx', { mode: 'glob' })
    expect(tsxFiles.matches.map((m) => m.text)).toEqual(['pageClient.tsx', 'other.tsx'])

    // Brace alternations and nested braces.
    const braced = findDiffMatches(model, 'inline', 'quote{Amount,Query}', { mode: 'glob' })
    expect(braced.matches.map((m) => m.text)).toEqual(['quoteQuery', 'quoteAmount'])

    const nestedBrace = findDiffMatches(model, 'inline', 'apiCalculated{Sell,{Buy,Tax}}Amount', { mode: 'glob' })
    expect(nestedBrace.matches.map((m) => m.text)).toEqual([
      'apiCalculatedSellAmount',
      'apiCalculatedBuyAmount',
      'apiCalculatedTaxAmount',
    ])

    // Non-alternation '{' and unclosed '[' match literally.
    const specialFile = makeFile([
      {
        oldStart: 1,
        oldLines: 1,
        newStart: 1,
        newLines: 1,
        lines: [line('context', 'a?b a1b [foo {bar} a*b (x+y)', 1, 1)],
      },
    ])
    const specialModel = buildModel(specialFile, 'inline')
    expect(findDiffMatches(specialModel, 'inline', 'a?b', { mode: 'glob' }).matches.map((m) => m.text)).toEqual(['a?b', 'a1b', 'a*b'])
    expect(findDiffMatches(specialModel, 'inline', 'a\\?b', { mode: 'glob' }).matches.map((m) => m.text)).toEqual(['a?b'])
    expect(findDiffMatches(specialModel, 'inline', 'a\\*b', { mode: 'glob' }).matches.map((m) => m.text)).toEqual(['a*b'])
    expect(findDiffMatches(specialModel, 'inline', '[foo', { mode: 'glob' }).matches.map((m) => m.text)).toEqual(['[foo'])
    expect(findDiffMatches(specialModel, 'inline', '{bar}', { mode: 'glob' }).matches.map((m) => m.text)).toEqual(['{bar}'])
    expect(findDiffMatches(specialModel, 'inline', '(x+y)', { mode: 'glob' }).matches.map((m) => m.text)).toEqual(['(x+y)'])

    // Character classes [a-z] and negated [!0-9].
    expect(findDiffMatches(specialModel, 'inline', 'a[0-9]b', { mode: 'glob' }).matches.map((m) => m.text)).toEqual(['a1b'])
    expect(findDiffMatches(specialModel, 'inline', 'a[!0-9]b', { mode: 'glob' }).matches.map((m) => m.text)).toEqual(['a?b', 'a*b'])

    // Glob + wholeWord and invalid character class range.
    expect(findDiffMatches(model, 'inline', 'quote*', { mode: 'glob', wholeWord: true, caseSensitive: true }).matches).toHaveLength(5)
    const badRange = findDiffMatches(model, 'inline', '[z-a]', { mode: 'glob' })
    expect(badRange.matches).toEqual([])
    expect(badRange.error).toBeTruthy()
  })

  it('supports regex searches, reports invalid regex errors, guards zero-length matches, and caps results', () => {
    const model = buildModel(sample, 'inline')
    const regexRes = findDiffMatches(model, 'inline', 'apiCalculated(Sell|Tax)Amount', { mode: 'regex' })
    expect(regexRes.error).toBeUndefined()
    expect(regexRes.matches.map((m) => m.text)).toEqual(['apiCalculatedSellAmount', 'apiCalculatedTaxAmount'])

    const wholeRegex = findDiffMatches(model, 'inline', 'sell|quote', { mode: 'regex', wholeWord: true, caseSensitive: true })
    expect(wholeRegex.matches.map((m) => m.text)).toEqual(['quote', 'quote', 'quote'])

    const invalid = findDiffMatches(model, 'inline', '[unclosed', { mode: 'regex' })
    expect(invalid.matches).toEqual([])
    expect(invalid.error).toBeTruthy()

    const zeroFile = makeFile([
      { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [line('context', 'baa', 1, 1)] },
    ])
    const zeroModel = buildModel(zeroFile, 'inline')
    const zeroLen = findDiffMatches(zeroModel, 'inline', 'a*', { mode: 'regex' })
    expect(zeroLen.error).toBeUndefined()
    expect(zeroLen.matches.map((m) => [m.start, m.end, m.text])).toEqual([[1, 3, 'aa']])

    const anchorRes = findDiffMatches(zeroModel, 'inline', '^', { mode: 'regex' })
    expect(anchorRes.matches).toEqual([])

    const hugeLine = 'x '.repeat(10_500)
    const hugeModel = buildModel(
      makeFile([{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [line('context', hugeLine, 1, 1)] }]),
      'inline',
    )
    const capped = findDiffMatches(hugeModel, 'inline', 'x')
    expect(capped.matches).toHaveLength(MAX_DIFF_MATCHES)
    expect(capped.truncated).toBe(true)
  })

  it('deduplicates context lines in split layout while highlighting both panes and covers expanded context', () => {
    const inlineModel = buildModel(sample, 'inline')
    const splitModel = buildModel(sample, 'split')

    const inlineMatches = findDiffMatches(inlineModel, 'inline', 'quote')
    const splitMatches = findDiffMatches(splitModel, 'split', 'quote')

    // Same number of occurrences across inline and split because shared context lines count once.
    expect(splitMatches.matches).toHaveLength(inlineMatches.matches.length)
    expect(splitMatches.matches[0]?.side).toBe('both')

    // diffMatchesByCell mirrors 'both' matches onto both old and new panes.
    const byCell = diffMatchesByCell(splitMatches.matches, 0)
    expect(byCell.get(diffCellMatchKey(0, 'old', 0))).toEqual([{ start: 6, end: 11, active: true, id: 0 }, { start: 14, end: 19, active: false, id: 1 }])
    expect(byCell.get(diffCellMatchKey(0, 'new', 0))).toEqual([{ start: 6, end: 11, active: true, id: 0 }, { start: 14, end: 19, active: false, id: 1 }])

    // Expanded context lines (source === -1) are included in search.
    const fullText = ['alpha needle one', 'line 2', 'line 3', 'old line 4', 'line 5'].join('\n') + '\n'
    const hunked = makeFile([
      {
        oldStart: 4,
        oldLines: 1,
        newStart: 4,
        newLines: 1,
        lines: [line('delete', 'old line 4', 4, null), line('insert', 'new needle 4', null, 4)],
      },
    ])
    const expandedModel = buildModel(hunked, 'inline', {
      contextLines: splitContextLines(fullText),
      expansions: new Map([[0, { down: 0, up: 3 }]]),
    })
    const expandedMatches = findDiffMatches(expandedModel, 'inline', 'needle')
    expect(expandedMatches.matches.map((m) => m.text)).toEqual(['needle', 'needle'])
  })

  it('handles cyclic stepping, nearest match, scroll target calculation, overview spans, and segments()', () => {
    expect(stepDiffMatchIndex(0, -1, 1)).toBe(-1)
    expect(stepDiffMatchIndex(3, 0, 1)).toBe(1)
    expect(stepDiffMatchIndex(3, 2, 1)).toBe(0)
    expect(stepDiffMatchIndex(3, 0, -1)).toBe(2)

    const model = buildModel(sample, 'inline')
    const { matches } = findDiffMatches(model, 'inline', 'Amount')
    expect(matches).toHaveLength(7)

    // ScrollTop past row 2 (item 3) picks match on item 4.
    const row3Top = model.tops[3]!
    expect(nearestDiffMatchIndex(matches, model, row3Top + 1)).toBe(3)
    expect(nearestDiffMatchIndex(matches, model, 9999)).toBe(0)

    // scrollTopForMatch keeps visible row steady and scrolls offscreen row into view.
    expect(scrollTopForMatch(model, 2, 200, 400, 0)).toBe(0)
    expect(scrollTopForMatch(model, 5, 60, 400, 0)).toBeGreaterThan(0)

    // searchMarkerSpans deduplicates multiple matches on the same row.
    const markers = searchMarkerSpans(matches, model)
    expect(markers).toHaveLength(4)

    // segments() splits across syntax tokens, word-diff marks, and search spans.
    const tokens = [
      { offset: 0, length: 5, color: '#111' },
      { offset: 5, length: 6, color: '#222' },
    ]
    const marks: Mark[] = [{ start: 2, end: 8, mark: 'add' }]
    const spans = [{ start: 4, end: 9, active: true, id: 7 }]
    const parts = segments('hello world', tokens, marks, spans)
    expect(parts.map((p) => [p.text, p.color, p.mark ?? '', p.search ?? '', p.searchId ?? -1])).toEqual([
      ['he', '#111', '', '', -1],
      ['ll', '#111', 'add', '', -1],
      ['o', '#111', 'add', 'current', 7],
      [' wo', '#222', 'add', 'current', 7],
      ['r', '#222', '', 'current', 7],
      ['ld', '#222', '', '', -1],
    ])
  })
})
