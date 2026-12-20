/**
 * Helpers for building the reusable Prompts context submenu and for
 * capturing/restoring selection when inserting a prompt into an editable field.
 */
import type { PromptEntry } from '@shared/prompts'
import type { MenuItem } from '@renderer/state/uiStore'

export interface BuildPromptsSubmenuOptions {
  repoPrompts: readonly PromptEntry[]
  profilePrompts: readonly PromptEntry[]
  onInsert: (entry: PromptEntry) => void
  onManage: () => void
}

const PREVIEW_MAX_LENGTH = 240

function promptPreviewTip(entry: PromptEntry): string | undefined {
  const body = entry.body.trim()
  if (!body || body === entry.label) return undefined
  if (body.length <= PREVIEW_MAX_LENGTH) return body
  return `${body.slice(0, PREVIEW_MAX_LENGTH - 1).trimEnd()}…`
}

/**
 * Build the `Prompts ▸` submenu items: repository prompts first, optional
 * separator, profile prompts, separator, then `Manage prompts…`.
 */
export function buildPromptsSubmenu(options: BuildPromptsSubmenuOptions): MenuItem[] {
  const { repoPrompts, profilePrompts, onInsert, onManage } = options
  const items: MenuItem[] = []

  const toItem = (entry: PromptEntry): MenuItem => ({
    label: entry.label,
    tip: promptPreviewTip(entry),
    onSelect: () => onInsert(entry),
  })

  if (repoPrompts.length === 0 && profilePrompts.length === 0) {
    items.push({ label: 'No saved prompts', disabled: true })
  } else {
    for (const entry of repoPrompts) items.push(toItem(entry))
    if (repoPrompts.length > 0 && profilePrompts.length > 0) {
      items.push({ type: 'separator' })
    }
    for (const entry of profilePrompts) items.push(toItem(entry))
  }

  items.push({ type: 'separator' })
  items.push({ label: 'Manage prompts…', onSelect: onManage })
  return items
}

export type EditableSelectionSnapshot =
  | { kind: 'input'; start: number; end: number }
  | { kind: 'contenteditable'; range: Range | null }

export interface CapturedEditableSelection {
  snapshot: EditableSelectionSnapshot | null
  selectedText: string
  isPassword: boolean
}

function isTextControl(element: HTMLElement): element is HTMLInputElement | HTMLTextAreaElement {
  const tag = element.tagName?.toUpperCase()
  return tag === 'TEXTAREA' || tag === 'INPUT'
}

/** Snapshot the current selection of an editable target before a context menu steals focus. */
export function captureEditableSelection(
  target: HTMLElement | null,
  fallbackSelectionText = '',
): CapturedEditableSelection {
  const isPassword = Boolean(
    target &&
      target.tagName?.toUpperCase() === 'INPUT' &&
      typeof (target as HTMLInputElement).type === 'string' &&
      (target as HTMLInputElement).type.toLowerCase() === 'password',
  )
  if (!target || isPassword) {
    return { snapshot: null, selectedText: '', isPassword }
  }

  if (isTextControl(target)) {
    try {
      const start = target.selectionStart
      const end = target.selectionEnd
      if (typeof start === 'number' && typeof end === 'number') {
        const selected = start !== end ? target.value.slice(start, end) : ''
        return {
          snapshot: { kind: 'input', start, end },
          selectedText: selected || fallbackSelectionText,
          isPassword: false,
        }
      }
    } catch {
      // Input types such as email/number throw when reading selectionStart/End.
    }
    return { snapshot: null, selectedText: fallbackSelectionText, isPassword: false }
  }

  if (target.isContentEditable) {
    const selection = typeof window !== 'undefined' && typeof window.getSelection === 'function' ? window.getSelection() : null
    const range = selection && selection.rangeCount > 0 ? selection.getRangeAt(0).cloneRange() : null
    const selectedText = selection ? selection.toString() : ''
    return {
      snapshot: { kind: 'contenteditable', range },
      selectedText: selectedText || fallbackSelectionText,
      isPassword: false,
    }
  }

  return { snapshot: null, selectedText: fallbackSelectionText, isPassword: false }
}

/**
 * Insert `text` into `target` at the saved caret/selection (replacing the selection
 * when non-empty). Never submits the enclosing form.
 */
export function insertTextIntoEditableTarget(
  target: HTMLElement | null,
  text: string,
  saved?: EditableSelectionSnapshot | null,
): boolean {
  if (!target || !target.isConnected) return false

  target.focus?.({ preventScroll: true })

  if (isTextControl(target)) {
    if (saved?.kind === 'input') {
      try {
        target.setSelectionRange(saved.start, saved.end)
      } catch {
        // Unsupported input type for selection ranges.
      }
    }

    if (typeof document !== 'undefined' && typeof document.execCommand === 'function') {
      try {
        if (document.execCommand('insertText', false, text)) return true
      } catch {
        // Fall through to direct range replacement below.
      }
    }

    const start = saved?.kind === 'input' ? saved.start : (typeof target.selectionStart === 'number' ? target.selectionStart : target.value.length)
    const end = saved?.kind === 'input' ? saved.end : (typeof target.selectionEnd === 'number' ? target.selectionEnd : start)
    const nextValue = target.value.slice(0, start) + text + target.value.slice(end)
    const caret = start + text.length

    if (typeof target.setRangeText === 'function') {
      try {
        target.setRangeText(text, start, end, 'end')
      } catch {
        target.value = nextValue
      }
    } else {
      const proto = target.tagName?.toUpperCase() === 'TEXTAREA'
        ? (typeof HTMLTextAreaElement !== 'undefined' ? HTMLTextAreaElement.prototype : null)
        : (typeof HTMLInputElement !== 'undefined' ? HTMLInputElement.prototype : null)
      const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : undefined
      if (descriptor?.set) descriptor.set.call(target, nextValue)
      else target.value = nextValue
      try {
        target.setSelectionRange?.(caret, caret)
      } catch {
        // Ignore if selection range is unsupported.
      }
    }

    if (typeof Event === 'function') {
      target.dispatchEvent?.(new Event('input', { bubbles: true }))
    }
    return true
  }

  if (target.isContentEditable) {
    if (saved?.kind === 'contenteditable' && saved.range && typeof window !== 'undefined' && typeof window.getSelection === 'function') {
      const selection = window.getSelection()
      if (selection) {
        selection.removeAllRanges()
        selection.addRange(saved.range)
      }
    }
    if (typeof document !== 'undefined' && typeof document.execCommand === 'function') {
      try {
        return document.execCommand('insertText', false, text)
      } catch {
        return false
      }
    }
  }

  return false
}
