/**
 * The keyboard shortcuts, in the order the reference lists them.
 *
 * A combination names its keys joined by `+`, modifiers first: `Mod` is ⌘ on a Mac and Ctrl
 * elsewhere, `Ctrl` is the Control key on every platform (the same key as `Mod` outside macOS),
 * `Alt` is Option on a Mac. A key of `1-9` stands for any digit of that range. `keys` holds the
 * alternatives; `mac` or `other` replace them on one platform where the keys differ.
 */
export interface Shortcut {
  id: ShortcutId
  group: ShortcutGroup
  label: string
  keys: string[]
  mac?: string[]
  other?: string[]
}

export type ShortcutGroup = 'Repo Actions' | 'Navigation' | 'Command Palette' | 'UI'

export type ShortcutId =
  | 'create-branch'
  | 'fetch-all'
  | 'commit'
  | 'stage-file'
  | 'unstage-file'
  | 'stage-all'
  | 'unstage-all'
  | 'stage-all-commit'
  | 'focus-commit-message'
  | 'open-terminal'
  | 'select-previous'
  | 'select-next'
  | 'select-next-in-branch'
  | 'select-previous-in-branch'
  | 'select-first'
  | 'select-last'
  | 'undo'
  | 'redo'
  | 'command-palette'
  | 'search-commits'
  | 'focus-left-filter'
  | 'open-repo-palette'
  | 'file-history'
  | 'external-diff'
  | 'open-repo'
  | 'new-tab'
  | 'close-tab'
  | 'close-view'
  | 'next-tab'
  | 'previous-tab'
  | 'tab-n'
  | 'favorite-n'
  | 'toggle-left-panel'
  | 'toggle-details-panel'
  | 'toggle-explorer'
  | 'toggle-graph'
  | 'toggle-terminal'
  | 'new-terminal'
  | 'close-terminal'
  | 'next-terminal'
  | 'previous-terminal'
  | 'terminal-n'
  | 'zoom-in'
  | 'zoom-out'
  | 'zoom-reset'
  | 'full-screen'
  | 'tabs-list'
  | 'launchpad'
  | 'preferences'
  | 'shortcuts'

export const SHORTCUTS: Shortcut[] = [
  { id: 'create-branch', group: 'Repo Actions', label: 'Create Branch', keys: ['Mod+B'] },
  { id: 'fetch-all', group: 'Repo Actions', label: 'Fetch All', keys: ['Mod+L'] },
  { id: 'commit', group: 'Repo Actions', label: 'Commit (when in message input)', keys: ['Mod+Enter'] },
  { id: 'stage-file', group: 'Repo Actions', label: 'Stage Current File', keys: ['S'] },
  { id: 'unstage-file', group: 'Repo Actions', label: 'Unstage Current File', keys: ['U'] },
  { id: 'stage-all', group: 'Repo Actions', label: 'Stage All Files', keys: ['Mod+Shift+S'] },
  { id: 'unstage-all', group: 'Repo Actions', label: 'Unstage All Files', keys: ['Mod+Shift+U'] },
  { id: 'stage-all-commit', group: 'Repo Actions', label: 'Stage All + Commit (when in message input)', keys: ['Mod+Shift+Enter'] },
  { id: 'focus-commit-message', group: 'Repo Actions', label: 'Focus commit message', keys: ['Mod+Shift+M'] },
  { id: 'open-terminal', group: 'Repo Actions', label: 'Open in default terminal', keys: ['Alt+T'] },

  { id: 'select-previous', group: 'Navigation', label: 'Select Previous Item', keys: ['↑', 'K'] },
  { id: 'select-next', group: 'Navigation', label: 'Select Next Item', keys: ['↓', 'J'] },
  { id: 'select-next-in-branch', group: 'Navigation', label: 'Select Next Item in Branch', keys: ['Shift+↓', 'Shift+J'] },
  { id: 'select-previous-in-branch', group: 'Navigation', label: 'Select Previous Item in Branch', keys: ['Shift+↑', 'Shift+K'] },
  { id: 'select-first', group: 'Navigation', label: 'Select First Item', keys: ['Mod+↑'] },
  { id: 'select-last', group: 'Navigation', label: 'Select Last Item', keys: ['Mod+↓'] },
  { id: 'undo', group: 'Navigation', label: 'Undo', keys: ['Mod+Z'] },
  { id: 'redo', group: 'Navigation', label: 'Redo', keys: ['Mod+Y', 'Mod+Shift+Z'] },

  { id: 'command-palette', group: 'Command Palette', label: 'Toggle Command Palette', keys: ['Mod+P'] },
  { id: 'search-commits', group: 'Command Palette', label: 'Search commits', keys: ['Mod+F'] },
  { id: 'focus-left-filter', group: 'Navigation', label: 'Filter branches and tags', keys: ['Mod+Alt+F'] },
  { id: 'open-repo-palette', group: 'Command Palette', label: 'Open Repo via Command Palette', keys: ['Mod+Shift+O'] },
  { id: 'file-history', group: 'Command Palette', label: 'Search for a file to view its history / blame', keys: ['Mod+Shift+H'] },
  { id: 'external-diff', group: 'Command Palette', label: 'Open file in external diff / merge tool', keys: ['Mod+D'] },

  { id: 'new-tab', group: 'UI', label: 'Open a new tab', keys: ['Mod+T'] },
  { id: 'open-repo', group: 'UI', label: 'Open a repository', keys: ['Mod+O'] },
  { id: 'close-tab', group: 'UI', label: 'Close File/Tab', keys: ['Mod+W'] },
  { id: 'close-view', group: 'UI', label: 'Close View', keys: ['Escape'] },
  { id: 'next-tab', group: 'UI', label: 'Jump to the next open tab', keys: ['Ctrl+Tab'] },
  { id: 'previous-tab', group: 'UI', label: 'Jump to the previous open tab', keys: ['Ctrl+Shift+Tab'] },
  { id: 'tab-n', group: 'UI', label: 'Jump to a specific tab', keys: ['Mod+1-9'] },
  // Ctrl+Alt+digit is a terminal tab outside macOS, so a favorite takes Shift as well there.
  { id: 'favorite-n', group: 'UI', label: 'Jump to a favorite repository', keys: ['Ctrl+Alt+Shift+1-9'], mac: ['Ctrl+Mod+1-9'] },
  { id: 'toggle-left-panel', group: 'UI', label: 'Toggle Left Panel', keys: ['Mod+J'] },
  { id: 'toggle-details-panel', group: 'UI', label: 'Toggle Commit Details Panel', keys: ['Mod+K'] },
  { id: 'toggle-explorer', group: 'UI', label: 'Toggle File Explorer', keys: ['Mod+Shift+E'] },
  { id: 'toggle-graph', group: 'UI', label: 'Toggle Commit Graph', keys: ['Mod+Alt+G'] },
  { id: 'toggle-terminal', group: 'UI', label: 'Toggle Terminal Panel', keys: ['Ctrl+`'] },
  { id: 'new-terminal', group: 'UI', label: 'New terminal tab', keys: ['Mod+Alt+N'] },
  { id: 'close-terminal', group: 'UI', label: 'Close terminal tab', keys: ['Mod+Alt+W'] },
  { id: 'next-terminal', group: 'UI', label: 'Jump to the next terminal tab', keys: ['Mod+Alt+→'] },
  { id: 'previous-terminal', group: 'UI', label: 'Jump to the previous terminal tab', keys: ['Mod+Alt+←'] },
  { id: 'terminal-n', group: 'UI', label: 'Jump to a specific terminal tab', keys: ['Mod+Alt+1-9'] },
  // The key that has + on it, whether Shift is held to type the + or not.
  { id: 'zoom-in', group: 'UI', label: 'Increase Zoom', keys: ['Mod++', 'Mod+Shift++'] },
  { id: 'zoom-out', group: 'UI', label: 'Decrease Zoom', keys: ['Mod+-'] },
  { id: 'zoom-reset', group: 'UI', label: 'Reset Zoom', keys: ['Mod+0'] },
  { id: 'full-screen', group: 'UI', label: 'Toggle Full Screen', keys: ['F11'], mac: ['Ctrl+Mod+F'] },
  { id: 'tabs-list', group: 'UI', label: 'Open tabs list', keys: ['Mod+Shift+A'] },
  { id: 'launchpad', group: 'UI', label: 'Launchpad', keys: ['Mod+Shift+L'] },
  { id: 'preferences', group: 'UI', label: 'Preferences', keys: ['Mod+,'] },
  { id: 'shortcuts', group: 'UI', label: 'Keyboard Shortcuts', keys: ['Mod+/'] },
]

/** A shortcut's alternatives on this platform. */
export function keysOf(shortcut: Shortcut, mac: boolean): string[] {
  return (mac ? shortcut.mac : shortcut.other) ?? shortcut.keys
}

const MODIFIERS = ['Ctrl', 'Mod', 'Alt', 'Shift'] as const

/** Split a combination into its modifiers and its key; `Mod++` is Mod and the plus key. */
export function splitCombo(combo: string): { modifiers: string[]; key: string } {
  const parts = combo.endsWith('++') ? [...combo.slice(0, -2).split('+'), '+'] : combo.split('+')
  return { modifiers: parts.slice(0, -1), key: parts[parts.length - 1] }
}

/**
 * A combination in one spelling, so that two can be compared: outside macOS the Control key is
 * the `Mod` key, and the modifiers come in a fixed order.
 */
function normalize(modifiers: readonly string[], key: string, mac: boolean): string {
  const held = new Set(modifiers.map((modifier) => (modifier === 'Ctrl' && !mac ? 'Mod' : modifier)))
  return [...MODIFIERS.filter((modifier) => held.has(modifier)), key].join('+')
}

const NAMED_KEYS: Record<string, string> = {
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  Enter: 'Enter',
  Tab: 'Tab',
  Escape: 'Escape',
  F11: 'F11',
}

const PUNCTUATION_CODES: Record<string, string> = {
  Backquote: '`',
  Slash: '/',
  Comma: ',',
  Equal: '+',
  Minus: '-',
}

/**
 * The key of a keyboard event in the spelling of `SHORTCUTS`. A letter is the one it types, so
 * that ⌘Z undoes on every layout; when Option or Shift turn it into another character, the
 * physical key stands in for it.
 */
function keyName(event: KeyboardEvent): string | null {
  if (NAMED_KEYS[event.key]) return NAMED_KEYS[event.key]
  if (/^[a-z0-9]$/i.test(event.key)) return event.key.toUpperCase()
  const letter = /^Key([A-Z])$/.exec(event.code) ?? /^Digit([0-9])$/.exec(event.code)
  if (letter) return letter[1]
  return PUNCTUATION_CODES[event.code] ?? null
}

/** The shortcuts that zoom: they work wherever the focus is, in a field, the terminal or a dialog, as the menu's did. */
export const ZOOM_SHORTCUTS: ReadonlySet<ShortcutId> = new Set<ShortcutId>(['zoom-in', 'zoom-out', 'zoom-reset'])

/** The shortcuts the built-in terminal lets through to the app instead of sending them to its shell. */
export const TERMINAL_SHORTCUTS: ReadonlySet<ShortcutId> = new Set<ShortcutId>([
  'toggle-terminal',
  'new-terminal',
  'close-terminal',
  'next-terminal',
  'previous-terminal',
  'terminal-n',
  'next-tab',
  'previous-tab',
])

/** Shortcuts that work while typing in a field: the ones a field has no use of its own for. */
export const WHILE_TYPING: ReadonlySet<ShortcutId> = new Set<ShortcutId>([
  'create-branch',
  'fetch-all',
  'stage-all',
  'unstage-all',
  'focus-commit-message',
  'command-palette',
  'search-commits',
  'focus-left-filter',
  'open-repo-palette',
  'file-history',
  'open-repo',
  'new-tab',
  'close-tab',
  'close-view',
  'next-tab',
  'previous-tab',
  'tab-n',
  'favorite-n',
  'toggle-left-panel',
  'toggle-details-panel',
  'toggle-explorer',
  'toggle-graph',
  'toggle-terminal',
  'new-terminal',
  'close-terminal',
  'next-terminal',
  'previous-terminal',
  'terminal-n',
  'tabs-list',
  'launchpad',
  'preferences',
  'shortcuts',
])

/** The shortcut a keyboard event presses on this platform, and the digit it carries for a `1-9` key. */
export function matchShortcut(event: KeyboardEvent, mac: boolean): { id: ShortcutId; digit?: number } | null {
  // AltGr reaches the page as Ctrl+Alt outside macOS: it types `{`, `@` or `€`, and is not a shortcut.
  // With Shift as well it is the favorites' keys, whose digits Shift has turned into symbols.
  const altGrText = event.ctrlKey && event.altKey && !event.shiftKey && event.key.length === 1 && !/^[a-z0-9]$/i.test(event.key)
  if (!mac && (event.getModifierState?.('AltGraph') || altGrText)) {
    return null
  }
  const key = keyName(event)
  if (!key) return null
  const held = [
    ...(event.ctrlKey ? ['Ctrl'] : []),
    ...((mac ? event.metaKey : event.ctrlKey) ? ['Mod'] : []),
    ...(event.altKey ? ['Alt'] : []),
    ...(event.shiftKey ? ['Shift'] : []),
  ]
  const pressed = normalize(held, key, mac)
  const digit = /^[1-9]$/.test(key) ? Number(key) : undefined
  const asRange = digit === undefined ? null : normalize(held, '1-9', mac)
  for (const shortcut of SHORTCUTS) {
    for (const combo of keysOf(shortcut, mac)) {
      const { modifiers, key: comboKey } = splitCombo(combo)
      const spelled = normalize(modifiers, comboKey, mac)
      if (spelled === pressed) return { id: shortcut.id }
      if (asRange && spelled === asRange) return { id: shortcut.id, digit }
    }
  }
  return null
}
