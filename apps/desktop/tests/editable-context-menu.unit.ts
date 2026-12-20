import { describe, expect, it, vi } from 'vitest'
import type { EditableContextMenuPayload } from '../src/shared/types'
import { extractEditableContextMenuParams } from '../src/main/contextMenu'

vi.mock('@renderer/api/client', () => ({
  api: { app: {}, prompts: { list: vi.fn(), save: vi.fn(), delete: vi.fn() } },
}))

vi.mock('@renderer/state/appStore', () => ({
  useApp: { getState: () => ({ info: { platform: 'darwin' }, tabs: [], activeTabId: null, settings: { repoAliases: {} }, repoCommonDirs: {}, showPreferences: vi.fn() }) },
}))

vi.mock('@renderer/state/uiStore', () => ({
  openMenuAt: vi.fn(),
  toast: vi.fn(),
  useUi: { getState: () => ({ showDialog: vi.fn() }) },
}))

vi.mock('@renderer/ui/confirm', () => ({
  confirm: vi.fn(),
}))

import { buildEditableContextMenu, isEditableTextTarget } from '../src/renderer/src/util/editableContextMenu'

function makeSource(overrides: Partial<Parameters<typeof extractEditableContextMenuParams>[0]> = {}) {
  return {
    x: 250,
    y: 500,
    isEditable: true,
    formControlType: 'text-area' as const,
    selectionText: '',
    misspelledWord: 'speling',
    dictionarySuggestions: ['spelling', 'spieling'],
    editFlags: {
      canUndo: true,
      canRedo: false,
      canCut: true,
      canCopy: true,
      canPaste: true,
      canSelectAll: true,
    },
    ...overrides,
  }
}

function makePayload(overrides: Partial<EditableContextMenuPayload> = {}): EditableContextMenuPayload {
  return {
    x: 200,
    y: 400,
    isEditable: true,
    selectionText: '',
    misspelledWord: '',
    dictionarySuggestions: [],
    editFlags: {
      canUndo: false,
      canRedo: false,
      canCut: false,
      canCopy: false,
      canPaste: true,
      canSelectAll: true,
    },
    ...overrides,
  }
}

describe('extractEditableContextMenuParams', () => {
  it('returns null for non-editable non-text-control targets', () => {
    expect(
      extractEditableContextMenuParams(
        makeSource({
          isEditable: false,
          formControlType: 'none',
        }),
      ),
    ).toBeNull()

    expect(
      extractEditableContextMenuParams(
        makeSource({
          isEditable: false,
          formControlType: 'input-checkbox',
        }),
      ),
    ).toBeNull()
  })

  it('extracts zoom-adjusted coordinates, suggestions, and editFlags for editable text controls', () => {
    const payload = extractEditableContextMenuParams(makeSource(), 1.25)
    expect(payload).toEqual({
      x: 200,
      y: 400,
      isEditable: true,
      selectionText: '',
      misspelledWord: 'speling',
      dictionarySuggestions: ['spelling', 'spieling'],
      editFlags: {
        canUndo: true,
        canRedo: false,
        canCut: true,
        canCopy: true,
        canPaste: true,
        canSelectAll: true,
      },
    })
  })

  it('omits spellcheck words, suggestions, and selection text for password inputs and spellcheck for read-only text controls', () => {
    const passwordPayload = extractEditableContextMenuParams(
      makeSource({
        formControlType: 'input-password',
        selectionText: 'hunter2',
        misspelledWord: 'secretz',
        dictionarySuggestions: ['secrets'],
      }),
    )
    expect(passwordPayload?.selectionText).toBe('')
    expect(passwordPayload?.misspelledWord).toBe('')
    expect(passwordPayload?.dictionarySuggestions).toEqual([])
    expect(passwordPayload?.editFlags.canCopy).toBe(true)

    const readonlyPayload = extractEditableContextMenuParams(
      makeSource({
        isEditable: false,
        formControlType: 'input-text',
        selectionText: 'selected text',
        misspelledWord: 'speling',
        dictionarySuggestions: ['spelling'],
      }),
    )
    expect(readonlyPayload?.isEditable).toBe(false)
    expect(readonlyPayload?.selectionText).toBe('selected text')
    expect(readonlyPayload?.misspelledWord).toBe('')
    expect(readonlyPayload?.dictionarySuggestions).toEqual([])
    expect(readonlyPayload?.editFlags.canSelectAll).toBe(true)
  })
})

describe('isEditableTextTarget', () => {
  it('returns true for enabled textareas, text inputs, and contentEditable elements', () => {
    expect(isEditableTextTarget({ tagName: 'TEXTAREA', disabled: false } as unknown as EventTarget)).toBe(true)
    for (const type of ['', 'text', 'search', 'url', 'tel', 'email', 'password', 'number']) {
      expect(isEditableTextTarget({ tagName: 'INPUT', type, disabled: false } as unknown as EventTarget)).toBe(true)
    }
    expect(isEditableTextTarget({ tagName: 'DIV', isContentEditable: true } as unknown as EventTarget)).toBe(true)
  })

  it('returns false for disabled fields, non-text inputs, menu elements, and plain elements', () => {
    expect(isEditableTextTarget(null)).toBe(false)
    expect(isEditableTextTarget({ tagName: 'TEXTAREA', disabled: true } as unknown as EventTarget)).toBe(false)
    expect(isEditableTextTarget({ tagName: 'INPUT', type: 'text', disabled: true } as unknown as EventTarget)).toBe(false)
    for (const type of ['checkbox', 'radio', 'file', 'range', 'button', 'submit', 'color']) {
      expect(isEditableTextTarget({ tagName: 'INPUT', type, disabled: false } as unknown as EventTarget)).toBe(false)
    }
    expect(
      isEditableTextTarget({
        tagName: 'INPUT',
        type: 'text',
        disabled: false,
        closest: (selector: string) => (selector === '.og-menu' ? {} : null),
      } as unknown as EventTarget),
    ).toBe(false)
    expect(isEditableTextTarget({ tagName: 'DIV', isContentEditable: false } as unknown as EventTarget)).toBe(false)
  })
})

describe('buildEditableContextMenu', () => {
  it('includes strong spelling suggestions, Add to dictionary, and edit actions for misspelled words', () => {
    const replaceMisspelling = vi.fn()
    const addWordToDictionary = vi.fn()
    const editCommand = vi.fn()

    const items = buildEditableContextMenu(
      makePayload({
        misspelledWord: 'speling',
        dictionarySuggestions: ['spelling', 'spieling'],
        editFlags: {
          canUndo: true,
          canRedo: false,
          canCut: true,
          canCopy: true,
          canPaste: true,
          canSelectAll: true,
        },
      }),
      { replaceMisspelling, addWordToDictionary, editCommand },
      'darwin',
    )

    expect(
      items.map((item) =>
        item.type === 'separator'
          ? { type: 'separator' }
          : { label: item.label, shortcut: item.shortcut, strong: item.strong, disabled: item.disabled },
      ),
    ).toEqual([
      { label: 'spelling', shortcut: undefined, strong: true, disabled: undefined },
      { label: 'spieling', shortcut: undefined, strong: true, disabled: undefined },
      { type: 'separator' },
      { label: 'Add to dictionary', shortcut: undefined, strong: undefined, disabled: undefined },
      { type: 'separator' },
      { label: 'Cut', shortcut: '⌘X', strong: undefined, disabled: false },
      { label: 'Copy', shortcut: '⌘C', strong: undefined, disabled: false },
      { label: 'Paste', shortcut: '⌘V', strong: undefined, disabled: false },
      { type: 'separator' },
      { label: 'Select all', shortcut: '⌘A', strong: undefined, disabled: false },
    ])

    items.find((item) => item.label === 'spelling')?.onSelect?.()
    items.find((item) => item.label === 'Add to dictionary')?.onSelect?.()
    items.find((item) => item.label === 'Cut')?.onSelect?.()
    items.find((item) => item.label === 'Copy')?.onSelect?.()
    items.find((item) => item.label === 'Paste')?.onSelect?.()
    items.find((item) => item.label === 'Select all')?.onSelect?.()

    expect(replaceMisspelling).toHaveBeenCalledWith('spelling')
    expect(addWordToDictionary).toHaveBeenCalledWith('speling')
    expect(editCommand.mock.calls).toEqual([['cut'], ['copy'], ['paste'], ['selectAll']])
  })

  it('shows disabled No spelling suggestions and Add to dictionary when suggestions are empty', () => {
    const items = buildEditableContextMenu(
      makePayload({
        misspelledWord: 'zxqvbn',
        dictionarySuggestions: [],
      }),
      { replaceMisspelling: vi.fn(), addWordToDictionary: vi.fn(), editCommand: vi.fn() },
      'linux',
    )

    expect(items.slice(0, 3)).toEqual([
      { label: 'No spelling suggestions', disabled: true },
      expect.objectContaining({ label: 'Add to dictionary' }),
      { type: 'separator' },
    ])
    expect(items.find((item) => item.label === 'Cut')?.shortcut).toBe('Ctrl+X')
    expect(items.find((item) => item.label === 'Copy')?.shortcut).toBe('Ctrl+C')
    expect(items.find((item) => item.label === 'Paste')?.shortcut).toBe('Ctrl+V')
    expect(items.find((item) => item.label === 'Select all')?.shortcut).toBe('Ctrl+A')
  })

  it('omits spelling items when there is no misspelled word and keeps Paste enabled on editable fields', () => {
    const editableItems = buildEditableContextMenu(
      makePayload({
        isEditable: true,
        editFlags: {
          canUndo: false,
          canRedo: false,
          canCut: false,
          canCopy: false,
          canPaste: false,
          canSelectAll: false,
        },
      }),
      { replaceMisspelling: vi.fn(), addWordToDictionary: vi.fn(), editCommand: vi.fn() },
      'darwin',
    )

    expect(editableItems.map((item) => (item.type === 'separator' ? '---' : item.label))).toEqual([
      'Cut',
      'Copy',
      'Paste',
      '---',
      'Select all',
    ])
    expect(editableItems.find((item) => item.label === 'Cut')?.disabled).toBe(true)
    expect(editableItems.find((item) => item.label === 'Copy')?.disabled).toBe(true)
    expect(editableItems.find((item) => item.label === 'Paste')?.disabled).toBe(false)
    expect(editableItems.find((item) => item.label === 'Select all')?.disabled).toBe(true)

    const readonlyItems = buildEditableContextMenu(
      makePayload({
        isEditable: false,
        misspelledWord: 'speling',
        dictionarySuggestions: ['spelling'],
        editFlags: {
          canUndo: false,
          canRedo: false,
          canCut: true,
          canCopy: true,
          canPaste: true,
          canSelectAll: true,
        },
      }),
      { replaceMisspelling: vi.fn(), addWordToDictionary: vi.fn(), editCommand: vi.fn() },
      'darwin',
    )

    expect(readonlyItems.find((item) => item.label === 'spelling')).toBeUndefined()
    expect(readonlyItems.find((item) => item.label === 'Cut')?.disabled).toBe(true)
    expect(readonlyItems.find((item) => item.label === 'Copy')?.disabled).toBe(false)
    expect(readonlyItems.find((item) => item.label === 'Paste')?.disabled).toBe(true)
    expect(readonlyItems.find((item) => item.label === 'Select all')?.disabled).toBe(false)
  })

  it('includes Prompts submenu on editable fields and conditional Save selection as prompt…', () => {
    const submenu = [{ label: 'Quick review', onSelect: vi.fn() }]
    const onSaveSelectionAsPrompt = vi.fn()

    const editableItems = buildEditableContextMenu(
      makePayload({ isEditable: true }),
      {
        replaceMisspelling: vi.fn(),
        addWordToDictionary: vi.fn(),
        editCommand: vi.fn(),
        promptsSubmenu: submenu,
        onSaveSelectionAsPrompt,
      },
      'darwin',
    )
    expect(editableItems.map((item) => (item.type === 'separator' ? '---' : item.label))).toEqual([
      'Cut',
      'Copy',
      'Paste',
      '---',
      'Select all',
      '---',
      'Prompts',
      'Save selection as prompt…',
    ])
    expect(editableItems.find((item) => item.label === 'Prompts')?.submenu).toBe(submenu)
    editableItems.find((item) => item.label === 'Save selection as prompt…')?.onSelect?.()
    expect(onSaveSelectionAsPrompt).toHaveBeenCalledTimes(1)

    const readonlyItems = buildEditableContextMenu(
      makePayload({ isEditable: false }),
      {
        replaceMisspelling: vi.fn(),
        addWordToDictionary: vi.fn(),
        editCommand: vi.fn(),
        promptsSubmenu: submenu,
        onSaveSelectionAsPrompt,
      },
      'darwin',
    )
    expect(readonlyItems.find((item) => item.label === 'Prompts')).toBeUndefined()
    expect(readonlyItems.find((item) => item.label === 'Save selection as prompt…')).toBeDefined()
  })
})
