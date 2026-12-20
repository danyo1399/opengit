import type { FileDiff, TodoMatch } from '@opengit/core'
import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, mergeSettings } from '@shared/settings'
import { buildModel, itemForNewLine } from '@renderer/components/diff/diffModel'
import {
  checkCommitMessage,
  COMMIT_SUMMARY_LIMIT,
  groupTodoMatchesByFile,
  manualToggleAmendState,
  reconcileSmartAmend,
  splitTodoHighlight,
  todoDiffNavigation,
  todoSourceLabel,
  undoSmartAmendState,
  type SmartAmendSlice,
} from '@renderer/util/commitChecks'

function baseSlice(overrides: Partial<SmartAmendSlice> = {}): SmartAmendSlice {
  return {
    commitMessage: '',
    amend: false,
    smartAmendSha: null,
    smartAmendPrefilledMessage: null,
    smartAmendSuppressedSha: null,
    ...overrides,
  }
}

describe('checkCommitMessage', () => {
  it('reports no warnings for empty or whitespace-only messages', () => {
    expect(checkCommitMessage('')).toEqual({
      summaryRemaining: COMMIT_SUMMARY_LIMIT,
      summaryLength: 0,
      subjectTooLong: false,
      missingDescription: false,
    })
    expect(checkCommitMessage('   ')).toEqual({
      summaryRemaining: COMMIT_SUMMARY_LIMIT - 3,
      summaryLength: 3,
      subjectTooLong: false,
      missingDescription: false,
    })
  })

  it('flags missing description when summary is present without a body', () => {
    expect(checkCommitMessage('Fix login redirect')).toMatchObject({
      subjectTooLong: false,
      missingDescription: true,
    })
    expect(checkCommitMessage('Fix login redirect\n\n   \t\n')).toMatchObject({
      subjectTooLong: false,
      missingDescription: true,
    })
    expect(checkCommitMessage('Fix login redirect\n\nPreserve query parameters.')).toMatchObject({
      subjectTooLong: false,
      missingDescription: false,
    })
  })

  it('uses the 72-character boundary for subject length warnings independently of description', () => {
    const exact = 'a'.repeat(72)
    expect(checkCommitMessage(exact)).toEqual({
      summaryRemaining: 0,
      summaryLength: 72,
      subjectTooLong: false,
      missingDescription: true,
    })

    const over = 'a'.repeat(73)
    expect(checkCommitMessage(over)).toEqual({
      summaryRemaining: -1,
      summaryLength: 73,
      subjectTooLong: true,
      missingDescription: true,
    })

    expect(checkCommitMessage(`${over}\n\nWith explanation`)).toEqual({
      summaryRemaining: -1,
      summaryLength: 73,
      subjectTooLong: true,
      missingDescription: false,
    })
  })
})

describe('smart amend state transitions', () => {
  const sha1 = '1'.repeat(40)
  const sha2 = '2'.repeat(40)

  it('activates amend and prefills HEAD message when eligible and box is empty', () => {
    const patch = reconcileSmartAmend(
      baseSlice(),
      { eligible: true, headSha: sha1, headMessage: 'wip: draft\n\nbody' },
      { enabled: true, hasOperation: false },
    )
    expect(patch).toEqual({
      amend: true,
      commitMessage: 'wip: draft\n\nbody',
      smartAmendSha: sha1,
      smartAmendPrefilledMessage: 'wip: draft\n\nbody',
    })
  })

  it('does not overwrite an existing drafted message or an active manual/squash amend', () => {
    expect(
      reconcileSmartAmend(
        baseSlice({ commitMessage: 'Already typing' }),
        { eligible: true, headSha: sha1, headMessage: 'HEAD msg' },
        { enabled: true, hasOperation: false },
      ),
    ).toBeNull()

    expect(
      reconcileSmartAmend(
        baseSlice({ amend: true, commitMessage: 'Squashed msg' }),
        { eligible: true, headSha: sha1, headMessage: 'HEAD msg' },
        { enabled: true, hasOperation: false },
      ),
    ).toBeNull()
  })

  it('undoes smart amend in one click, clearing untouched prefills and suppressing that HEAD', () => {
    const active = baseSlice({
      amend: true,
      commitMessage: 'HEAD msg',
      smartAmendSha: sha1,
      smartAmendPrefilledMessage: 'HEAD msg',
    })
    const undone = { ...active, ...undoSmartAmendState(active, sha1) }
    expect(undone).toEqual({
      amend: false,
      commitMessage: '',
      smartAmendSha: null,
      smartAmendPrefilledMessage: null,
      smartAmendSuppressedSha: sha1,
    })

    // Re-checking the same HEAD must not re-enable smart amend.
    expect(
      reconcileSmartAmend(
        undone,
        { eligible: true, headSha: sha1, headMessage: 'HEAD msg' },
        { enabled: true, hasOperation: false },
      ),
    ).toBeNull()
  })

  it('preserves user edits when undoing smart amend', () => {
    const active = baseSlice({
      amend: true,
      commitMessage: 'User customized message',
      smartAmendSha: sha1,
      smartAmendPrefilledMessage: 'HEAD msg',
    })
    const undone = { ...active, ...undoSmartAmendState(active, sha1) }
    expect(undone.amend).toBe(false)
    expect(undone.commitMessage).toBe('User customized message')
    expect(undone.smartAmendSuppressedSha).toBe(sha1)
  })

  it('suppresses smart amend when manually unchecking while smart-amended, and keeps manual checks free of the smart hint', () => {
    const active = baseSlice({
      amend: true,
      commitMessage: 'HEAD msg',
      smartAmendSha: sha1,
      smartAmendPrefilledMessage: 'HEAD msg',
    })
    const unchecked = { ...active, ...manualToggleAmendState(active, false, 'HEAD msg', sha1) }
    expect(unchecked.amend).toBe(false)
    expect(unchecked.commitMessage).toBe('')
    expect(unchecked.smartAmendSuppressedSha).toBe(sha1)

    const manuallyChecked = { ...unchecked, ...manualToggleAmendState(unchecked, true, 'HEAD msg', sha1) }
    expect(manuallyChecked.amend).toBe(true)
    expect(manuallyChecked.commitMessage).toBe('HEAD msg')
    expect(manuallyChecked.smartAmendSha).toBeNull()
  })

  it('clears active smart amend when HEAD becomes ineligible, an operation starts, or the setting is turned off', () => {
    const active = baseSlice({
      amend: true,
      commitMessage: 'HEAD msg',
      smartAmendSha: sha1,
      smartAmendPrefilledMessage: 'HEAD msg',
    })

    // Pushed HEAD -> ineligible.
    expect(reconcileSmartAmend(active, { eligible: false, headSha: sha1 }, { enabled: true, hasOperation: false })).toEqual({
      amend: false,
      commitMessage: '',
      smartAmendSha: null,
      smartAmendPrefilledMessage: null,
    })

    // Setting disabled.
    expect(reconcileSmartAmend(active, { eligible: true, headSha: sha1, headMessage: 'HEAD msg' }, { enabled: false, hasOperation: false })).toEqual({
      amend: false,
      commitMessage: '',
      smartAmendSha: null,
      smartAmendPrefilledMessage: null,
    })

    // In-progress operation (e.g. merge).
    expect(reconcileSmartAmend(active, { eligible: true, headSha: sha1, headMessage: 'HEAD msg' }, { enabled: true, hasOperation: true })).toEqual({
      amend: false,
      commitMessage: '',
      smartAmendSha: null,
      smartAmendPrefilledMessage: null,
    })

    // Moving to a new eligible HEAD updates untouched prefill.
    expect(
      reconcileSmartAmend(active, { eligible: true, headSha: sha2, headMessage: 'Second HEAD' }, { enabled: true, hasOperation: false }),
    ).toEqual({
      amend: true,
      commitMessage: 'Second HEAD',
      smartAmendSha: sha2,
      smartAmendPrefilledMessage: 'Second HEAD',
    })
  })
})

describe('smartAmendHint setting', () => {
  it('defaults to enabled and merges explicit toggles', () => {
    expect(DEFAULT_SETTINGS.smartAmendHint).toBe(true)
    const disabled = mergeSettings(DEFAULT_SETTINGS, { smartAmendHint: false })
    expect(disabled.smartAmendHint).toBe(false)
    const preserved = mergeSettings(disabled, { autoFetch: false })
    expect(preserved.smartAmendHint).toBe(false)
  })
})

describe('TODO helpers and diff line lookup', () => {
  it('groups matches by file, highlights the marker, and maps navigation targets', () => {
    const matches: TodoMatch[] = [
      { path: 'src/a.ts', line: 5, column: 6, text: '  // TODO: first', source: 'staged' },
      { path: 'src/b.ts', oldPath: 'src/old-b.ts', line: 12, column: 4, text: '// TODO: second', source: 'unstaged' },
      { path: 'src/a.ts', line: 18, column: 4, text: '// TODO: third', source: 'untracked' },
    ]
    const groups = groupTodoMatchesByFile(matches)
    expect(groups.map((g) => [g.path, g.matches.length])).toEqual([
      ['src/a.ts', 2],
      ['src/b.ts', 1],
    ])
    expect(splitTodoHighlight(matches[0].text, matches[0].column)).toEqual({
      before: '// ',
      marker: 'TODO',
      after: ': first',
    })
    expect(todoSourceLabel('staged')).toBe('Staged')
    expect(todoSourceLabel('unstaged')).toBe('Unstaged')
    expect(todoSourceLabel('untracked')).toBe('Untracked')
    expect(todoDiffNavigation(matches[0])).toEqual({
      kind: 'diff',
      target: { kind: 'staged' },
      path: 'src/a.ts',
      line: 5,
    })
    expect(todoDiffNavigation(matches[1])).toEqual({
      kind: 'diff',
      target: { kind: 'unstaged' },
      path: 'src/b.ts',
      oldPath: 'src/old-b.ts',
      line: 12,
    })
    expect(todoDiffNavigation(matches[2])).toEqual({
      kind: 'diff',
      target: { kind: 'unstaged' },
      path: 'src/a.ts',
      line: 18,
    })
  })

  it('finds the rendered diff model item for a 1-based new-file line in inline and split layouts', () => {
    const diff: FileDiff = {
      path: 'src/app.ts',
      oldPath: 'src/app.ts',
      status: 'modified',
      binary: false,
      additions: 2,
      deletions: 1,
      isImage: false,
      truncated: false,
      hunks: [
        {
          oldStart: 10,
          oldLines: 3,
          newStart: 10,
          newLines: 4,
          lines: [
            { type: 'context', oldLineNumber: 10, newLineNumber: 10, text: 'const a = 1', noNewline: false },
            { type: 'delete', oldLineNumber: 11, newLineNumber: null, text: 'const b = 2', noNewline: false },
            { type: 'insert', oldLineNumber: null, newLineNumber: 11, text: '// TODO: fix b', noNewline: false },
            { type: 'insert', oldLineNumber: null, newLineNumber: 12, text: 'const b = 3', noNewline: false },
            { type: 'context', oldLineNumber: 12, newLineNumber: 13, text: 'export { a, b }', noNewline: false },
          ],
        },
      ],
    }

    const inlineModel = buildModel(diff, 'inline')
    expect(itemForNewLine(inlineModel, 11)).toBeGreaterThanOrEqual(0)
    expect(itemForNewLine(inlineModel, 999)).toBe(-1)
    expect(itemForNewLine(inlineModel, 0)).toBe(-1)

    const splitModel = buildModel(diff, 'split')
    expect(itemForNewLine(splitModel, 11)).toBeGreaterThanOrEqual(0)
    expect(itemForNewLine(splitModel, 12)).toBeGreaterThan(itemForNewLine(splitModel, 11))
  })
})
