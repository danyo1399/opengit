import type { EditableContextMenuPayload, TextEditCommand } from '@shared/types'
import { api } from '@renderer/api/client'
import { openMenuAt, type MenuItem } from '@renderer/state/uiStore'
import { shortcutLabel } from '@renderer/ui/Misc'
import { platform } from '@renderer/util/platform'

const TEXT_INPUT_TYPES: ReadonlySet<string> = new Set([
  '',
  'text',
  'search',
  'url',
  'tel',
  'email',
  'password',
  'number',
])

interface TargetLike {
  tagName?: unknown
  type?: unknown
  disabled?: unknown
  isContentEditable?: unknown
  closest?: (selector: string) => unknown
}

/**
 * True when the target is an enabled text input, textarea, or contenteditable
 * element outside opengit's own menu overlay.
 */
export function isEditableTextTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false
  const el = target as TargetLike
  if (typeof el.tagName !== 'string') return false
  if (typeof el.closest === 'function' && el.closest('.og-menu')) return false
  const tag = el.tagName.toUpperCase()
  if (tag === 'TEXTAREA') return !el.disabled
  if (tag === 'INPUT') {
    if (el.disabled) return false
    const type = typeof el.type === 'string' ? el.type.toLowerCase() : 'text'
    return TEXT_INPUT_TYPES.has(type)
  }
  return Boolean(el.isContentEditable)
}

export interface EditableContextMenuActions {
  replaceMisspelling: (word: string) => void
  addWordToDictionary: (word: string) => void
  editCommand: (command: TextEditCommand) => void
}

/** Build the custom menu items for an editable text field, including spellcheck suggestions when present. */
export function buildEditableContextMenu(
  payload: EditableContextMenuPayload,
  actions: EditableContextMenuActions,
  os: string,
): MenuItem[] {
  const items: MenuItem[] = []

  if (payload.isEditable && payload.misspelledWord) {
    if (payload.dictionarySuggestions.length > 0) {
      for (const suggestion of payload.dictionarySuggestions) {
        items.push({
          label: suggestion,
          strong: true,
          onSelect: () => actions.replaceMisspelling(suggestion),
        })
      }
      items.push({ type: 'separator' })
    } else {
      items.push({ label: 'No spelling suggestions', disabled: true })
    }
    items.push({
      label: 'Add to dictionary',
      onSelect: () => actions.addWordToDictionary(payload.misspelledWord),
    })
    items.push({ type: 'separator' })
  }

  items.push(
    {
      label: 'Cut',
      shortcut: shortcutLabel('Mod+X', os),
      disabled: !payload.isEditable || !payload.editFlags.canCut,
      onSelect: () => actions.editCommand('cut'),
    },
    {
      label: 'Copy',
      shortcut: shortcutLabel('Mod+C', os),
      disabled: !payload.editFlags.canCopy,
      onSelect: () => actions.editCommand('copy'),
    },
    {
      label: 'Paste',
      shortcut: shortcutLabel('Mod+V', os),
      // Keep Paste enabled on editable fields even when Chromium reports canPaste=false
      // (for example, clipboard images/files that an input's onPaste handler accepts).
      disabled: !payload.isEditable,
      onSelect: () => actions.editCommand('paste'),
    },
    { type: 'separator' },
    {
      label: 'Select all',
      shortcut: shortcutLabel('Mod+A', os),
      disabled: !payload.editFlags.canSelectAll,
      onSelect: () => actions.editCommand('selectAll'),
    },
  )

  return items
}

/**
 * Suppress native browser context menus everywhere except unhandled editable text
 * fields, where Chromium's spellcheck results arrive via `context-menu:editable`
 * and are rendered with opengit's custom menu.
 */
export function installEditableContextMenu(): () => void {
  let lastContext: { target: HTMLElement; x: number; y: number; at: number } | null = null

  const onContextMenu = (event: MouseEvent) => {
    if (event.defaultPrevented) return
    if (isEditableTextTarget(event.target)) {
      lastContext = {
        target: event.target as HTMLElement,
        x: event.clientX,
        y: event.clientY,
        at: Date.now(),
      }
      return
    }
    event.preventDefault()
  }

  window.addEventListener('contextmenu', onContextMenu)

  const unsubscribe = window.opengit?.on('context-menu:editable', (payload) => {
    const recent = lastContext && Date.now() - lastContext.at < 1000 ? lastContext : null
    lastContext = null
    const x = recent && (recent.x !== 0 || recent.y !== 0) ? recent.x : payload.x
    const y = recent && (recent.x !== 0 || recent.y !== 0) ? recent.y : payload.y
    const target = recent?.target ?? null

    const ensureFocus = () => {
      if (target?.isConnected && document.activeElement !== target) {
        target.focus({ preventScroll: true })
      }
    }

    const actions: EditableContextMenuActions = {
      replaceMisspelling: (word) => {
        ensureFocus()
        void api.app.replaceMisspelling(word)
      },
      addWordToDictionary: (word) => {
        ensureFocus()
        void api.app.addWordToDictionary(word)
      },
      editCommand: (command) => {
        ensureFocus()
        void api.app.editCommand(command)
      },
    }

    openMenuAt(x, y, buildEditableContextMenu(payload, actions, platform()), target)
  })

  return () => {
    window.removeEventListener('contextmenu', onContextMenu)
    unsubscribe?.()
  }
}
