import { describe, expect, it, vi } from 'vitest'
import { buildTerminalContextMenu, type TerminalContextMenuOptions } from '../src/renderer/src/components/terminal/terminalContextMenu'

function makeOptions(overrides: Partial<TerminalContextMenuOptions> = {}): TerminalContextMenuOptions {
  return {
    hasSelection: false,
    maximized: false,
    platform: 'darwin',
    onCopy: vi.fn(),
    onPaste: vi.fn(),
    onSelectAll: vi.fn(),
    onDeleteLine: vi.fn(),
    onClear: vi.fn(),
    onToggleMaximize: vi.fn(),
    onKill: vi.fn(),
    onHide: vi.fn(),
    ...overrides,
  }
}

describe('buildTerminalContextMenu', () => {
  it('returns the terminal context menu items in three grouped sections with macOS shortcuts', () => {
    const items = buildTerminalContextMenu(makeOptions({ platform: 'darwin', hasSelection: false, maximized: false }))

    expect(
      items.map((item) =>
        item.type === 'separator'
          ? { type: 'separator' }
          : { label: item.label, shortcut: item.shortcut, disabled: item.disabled },
      ),
    ).toEqual([
      { label: 'Copy', shortcut: '⌘C', disabled: true },
      { label: 'Paste', shortcut: '⌘V', disabled: undefined },
      { label: 'Select All', shortcut: undefined, disabled: undefined },
      { type: 'separator' },
      { label: 'Delete Line', shortcut: '⌃U', disabled: undefined },
      { label: 'Clear', shortcut: '⌃L', disabled: undefined },
      { type: 'separator' },
      { label: 'Maximize Terminal', shortcut: undefined, disabled: undefined },
      { label: 'Kill Terminal', shortcut: undefined, disabled: undefined },
      { label: 'Hide Terminal', shortcut: undefined, disabled: undefined },
    ])
  })

  it('uses non-macOS shortcuts and enables Copy when text is selected', () => {
    const items = buildTerminalContextMenu(makeOptions({ platform: 'linux', hasSelection: true }))

    expect(
      items
        .filter((item) => item.type !== 'separator')
        .map((item) => ({ label: item.label, shortcut: item.shortcut, disabled: item.disabled })),
    ).toEqual([
      { label: 'Copy', shortcut: 'Ctrl+Shift+C', disabled: false },
      { label: 'Paste', shortcut: 'Ctrl+Shift+V', disabled: undefined },
      { label: 'Select All', shortcut: undefined, disabled: undefined },
      { label: 'Delete Line', shortcut: 'Ctrl+U', disabled: undefined },
      { label: 'Clear', shortcut: 'Ctrl+L', disabled: undefined },
      { label: 'Maximize Terminal', shortcut: undefined, disabled: undefined },
      { label: 'Kill Terminal', shortcut: undefined, disabled: undefined },
      { label: 'Hide Terminal', shortcut: undefined, disabled: undefined },
    ])
  })

  it('switches Maximize Terminal to Minimize Terminal when maximized', () => {
    const maximizedItems = buildTerminalContextMenu(makeOptions({ maximized: true }))
    const toggleItem = maximizedItems.find((item) => item.label === 'Minimize Terminal')
    expect(toggleItem).toBeDefined()
    expect(maximizedItems.find((item) => item.label === 'Maximize Terminal')).toBeUndefined()
  })

  it('shows Add to chat right after Select All only when text is selected and onAddToChat is provided', () => {
    const noSelection = buildTerminalContextMenu(makeOptions({ hasSelection: false, onAddToChat: vi.fn() }))
    expect(noSelection.find((item) => item.label === 'Add to chat')).toBeUndefined()

    const noHandler = buildTerminalContextMenu(makeOptions({ hasSelection: true }))
    expect(noHandler.find((item) => item.label === 'Add to chat')).toBeUndefined()

    const onAddToChat = vi.fn()
    const withSelection = buildTerminalContextMenu(makeOptions({ hasSelection: true, onAddToChat }))
    const labels = withSelection.map((item) => (item.type === 'separator' ? '---' : item.label))
    expect(labels).toEqual([
      'Copy',
      'Paste',
      'Select All',
      'Add to chat',
      '---',
      'Delete Line',
      'Clear',
      '---',
      'Maximize Terminal',
      'Kill Terminal',
      'Hide Terminal',
    ])

    withSelection.find((item) => item.label === 'Add to chat')?.onSelect?.()
    expect(onAddToChat).toHaveBeenCalledTimes(1)
  })

  it('invokes the corresponding handler when each item is selected', () => {
    const options = makeOptions({ hasSelection: true })
    const items = buildTerminalContextMenu(options)
    const byLabel = (label: string) => items.find((item) => item.label === label)!

    byLabel('Copy').onSelect?.()
    byLabel('Paste').onSelect?.()
    byLabel('Select All').onSelect?.()
    byLabel('Delete Line').onSelect?.()
    byLabel('Clear').onSelect?.()
    byLabel('Maximize Terminal').onSelect?.()
    byLabel('Kill Terminal').onSelect?.()
    byLabel('Hide Terminal').onSelect?.()

    expect(options.onCopy).toHaveBeenCalledTimes(1)
    expect(options.onPaste).toHaveBeenCalledTimes(1)
    expect(options.onSelectAll).toHaveBeenCalledTimes(1)
    expect(options.onDeleteLine).toHaveBeenCalledTimes(1)
    expect(options.onClear).toHaveBeenCalledTimes(1)
    expect(options.onToggleMaximize).toHaveBeenCalledTimes(1)
    expect(options.onKill).toHaveBeenCalledTimes(1)
    expect(options.onHide).toHaveBeenCalledTimes(1)
  })

  it('shows Prompts submenu and conditional Save selection as prompt…', () => {
    const promptsSubmenu = [{ label: 'Run tests', onSelect: vi.fn() }]
    const onSaveSelectionAsPrompt = vi.fn()

    const noSelection = buildTerminalContextMenu(
      makeOptions({ hasSelection: false, promptsSubmenu, onSaveSelectionAsPrompt }),
    )
    expect(noSelection.map((item) => (item.type === 'separator' ? '---' : item.label))).toEqual([
      'Copy',
      'Paste',
      'Select All',
      '---',
      'Prompts',
      '---',
      'Delete Line',
      'Clear',
      '---',
      'Maximize Terminal',
      'Kill Terminal',
      'Hide Terminal',
    ])
    expect(noSelection.find((item) => item.label === 'Prompts')?.submenu).toBe(promptsSubmenu)
    expect(noSelection.find((item) => item.label === 'Save selection as prompt…')).toBeUndefined()

    const withSelection = buildTerminalContextMenu(
      makeOptions({ hasSelection: true, promptsSubmenu, onSaveSelectionAsPrompt }),
    )
    expect(withSelection.map((item) => (item.type === 'separator' ? '---' : item.label))).toEqual([
      'Copy',
      'Paste',
      'Select All',
      '---',
      'Prompts',
      'Save selection as prompt…',
      '---',
      'Delete Line',
      'Clear',
      '---',
      'Maximize Terminal',
      'Kill Terminal',
      'Hide Terminal',
    ])
    withSelection.find((item) => item.label === 'Save selection as prompt…')?.onSelect?.()
    expect(onSaveSelectionAsPrompt).toHaveBeenCalledTimes(1)
  })
})
