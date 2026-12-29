import { describe, expect, it } from 'vitest'
import { SHORTCUTS, TERMINAL_SHORTCUTS, WHILE_TYPING, keysOf, matchShortcut } from '../src/renderer/src/util/shortcuts'

/** A keydown as the browser reports it. */
function key(init: { key: string; code?: string; meta?: boolean; ctrl?: boolean; alt?: boolean; shift?: boolean; altGraph?: boolean }): KeyboardEvent {
  return {
    key: init.key,
    code: init.code ?? '',
    metaKey: init.meta ?? false,
    ctrlKey: init.ctrl ?? false,
    altKey: init.alt ?? false,
    shiftKey: init.shift ?? false,
    getModifierState: (name: string) => name === 'AltGraph' && Boolean(init.altGraph),
  } as unknown as KeyboardEvent
}

describe('matchShortcut', () => {
  it('reads Mod as Command on a Mac and Control elsewhere', () => {
    expect(matchShortcut(key({ key: 'b', meta: true }), true)?.id).toBe('create-branch')
    expect(matchShortcut(key({ key: 'b', ctrl: true }), true)).toBeNull()
    expect(matchShortcut(key({ key: 'b', ctrl: true }), false)?.id).toBe('create-branch')
    expect(matchShortcut(key({ key: 'b', meta: true }), false)).toBeNull()
  })

  it('keeps Control as Control on a Mac', () => {
    expect(matchShortcut(key({ key: '`', code: 'Backquote', ctrl: true }), true)?.id).toBe('toggle-terminal')
    expect(matchShortcut(key({ key: '`', code: 'Backquote', meta: true }), true)).toBeNull()
    expect(matchShortcut(key({ key: '`', code: 'Backquote', ctrl: true }), false)?.id).toBe('toggle-terminal')
    expect(matchShortcut(key({ key: 'Tab', ctrl: true, shift: true }), true)?.id).toBe('previous-tab')
    expect(matchShortcut(key({ key: 'Tab', ctrl: true }), false)?.id).toBe('next-tab')
  })

  it('finds a letter that Option or Shift turned into another character by its key', () => {
    expect(matchShortcut(key({ key: '†', code: 'KeyT', alt: true }), true)?.id).toBe('open-terminal')
    expect(matchShortcut(key({ key: '˜', code: 'KeyN', meta: true, alt: true }), true)?.id).toBe('new-terminal')
    expect(matchShortcut(key({ key: 'S', code: 'KeyS', meta: true, shift: true }), true)?.id).toBe('stage-all')
    expect(matchShortcut(key({ key: 'Z', code: 'KeyZ', meta: true, shift: true }), true)?.id).toBe('redo')
    expect(matchShortcut(key({ key: 'y', meta: true }), true)?.id).toBe('redo')
    expect(matchShortcut(key({ key: 'ƒ', code: 'KeyF', meta: true, alt: true }), true)?.id).toBe('focus-left-filter')
    expect(matchShortcut(key({ key: 'f', code: 'KeyF', ctrl: true, alt: true }), false)?.id).toBe('focus-left-filter')
    expect(matchShortcut(key({ key: '©', code: 'KeyG', meta: true, alt: true }), true)?.id).toBe('toggle-graph')
    expect(matchShortcut(key({ key: 'g', code: 'KeyG', meta: true, alt: true }), true)?.id).toBe('toggle-graph')
    expect(matchShortcut(key({ key: 'g', code: 'KeyG', ctrl: true, alt: true }), true)).toBeNull()
    expect(matchShortcut(key({ key: 'g', code: 'KeyG', ctrl: true, alt: true }), false)?.id).toBe('toggle-graph')
    expect(matchShortcut(key({ key: 'g', code: 'KeyG', meta: true, alt: true }), false)).toBeNull()
  })

  it('carries the digit of a range', () => {
    expect(matchShortcut(key({ key: '3', code: 'Digit3', meta: true }), true)).toEqual({ id: 'tab-n', digit: 3 })
    expect(matchShortcut(key({ key: '¡', code: 'Digit1', meta: true, alt: true }), true)).toEqual({ id: 'terminal-n', digit: 1 })
    expect(matchShortcut(key({ key: '2', code: 'Digit2', meta: true, ctrl: true }), true)).toEqual({ id: 'favorite-n', digit: 2 })
    expect(matchShortcut(key({ key: '2', code: 'Digit2', ctrl: true, alt: true }), false)).toEqual({ id: 'terminal-n', digit: 2 })
    expect(matchShortcut(key({ key: '"', code: 'Digit2', ctrl: true, alt: true, shift: true }), false)).toEqual({ id: 'favorite-n', digit: 2 })
  })

  it('leaves AltGr text alone outside macOS', () => {
    expect(matchShortcut(key({ key: '{', code: 'Digit7', ctrl: true, alt: true }), false)).toBeNull()
    expect(matchShortcut(key({ key: '7', code: 'Digit7', ctrl: true, alt: true, altGraph: true }), false)).toBeNull()
  })

  it('matches bare keys only without modifiers', () => {
    expect(matchShortcut(key({ key: 's' }), true)?.id).toBe('stage-file')
    expect(matchShortcut(key({ key: 'Escape' }), false)?.id).toBe('close-view')
    expect(matchShortcut(key({ key: 'q' }), true)).toBeNull()
  })

  it('matches zoom keys with or without Shift on the plus key', () => {
    expect(matchShortcut(key({ key: '=', code: 'Equal', meta: true }), true)?.id).toBe('zoom-in')
    expect(matchShortcut(key({ key: '+', code: 'Equal', meta: true, shift: true }), true)?.id).toBe('zoom-in')
    expect(matchShortcut(key({ key: '-', code: 'Minus', meta: true }), true)?.id).toBe('zoom-out')
    expect(matchShortcut(key({ key: '0', code: 'Digit0', meta: true }), true)?.id).toBe('zoom-reset')
    expect(matchShortcut(key({ key: '=', code: 'Equal', ctrl: true }), false)?.id).toBe('zoom-in')
    expect(matchShortcut(key({ key: '+', code: 'Equal', ctrl: true, shift: true }), false)?.id).toBe('zoom-in')
    expect(matchShortcut(key({ key: '-', code: 'Minus', ctrl: true }), false)?.id).toBe('zoom-out')
    expect(matchShortcut(key({ key: '0', code: 'Digit0', ctrl: true }), false)?.id).toBe('zoom-reset')
  })
})

describe('SHORTCUTS', () => {
  it('gives no two shortcuts the same keys on one platform', () => {
    for (const mac of [true, false]) {
      const seen = new Map<string, string>()
      for (const shortcut of SHORTCUTS) {
        for (const combo of keysOf(shortcut, mac)) {
          const spelled = combo.replace(/^Ctrl\+/, mac ? 'Ctrl+' : 'Mod+')
          expect(seen.get(spelled), `${combo} on ${mac ? 'macOS' : 'Windows'}`).toBeUndefined()
          seen.set(spelled, shortcut.id)
        }
      }
    }
  })

  it('goes full screen with the platform key', () => {
    const fullScreen = SHORTCUTS.find((shortcut) => shortcut.id === 'full-screen')!
    expect(keysOf(fullScreen, true)).toEqual(['Ctrl+Mod+F'])
    expect(keysOf(fullScreen, false)).toEqual(['F11'])
  })

  it('includes toggle-graph in WHILE_TYPING and excludes it from TERMINAL_SHORTCUTS', () => {
    expect(WHILE_TYPING.has('toggle-graph')).toBe(true)
    expect(WHILE_TYPING.has('toggle-left-panel')).toBe(true)
    expect(WHILE_TYPING.has('toggle-details-panel')).toBe(true)
    expect(WHILE_TYPING.has('toggle-explorer')).toBe(true)
    expect(WHILE_TYPING.has('toggle-terminal')).toBe(true)
    expect(TERMINAL_SHORTCUTS.has('toggle-graph')).toBe(false)
    expect(TERMINAL_SHORTCUTS.has('toggle-terminal')).toBe(true)
  })
})
