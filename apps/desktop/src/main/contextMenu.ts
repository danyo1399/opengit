import type { BrowserWindow, ContextMenuParams } from 'electron'
import type { EditableContextMenuPayload } from '../shared/types'

const TEXT_FORM_CONTROL_TYPES: ReadonlySet<ContextMenuParams['formControlType']> = new Set([
  'input-text',
  'input-search',
  'input-url',
  'input-telephone',
  'input-email',
  'input-password',
  'input-number',
  'text-area',
])

export interface EditableContextMenuSource {
  x: number
  y: number
  isEditable: boolean
  formControlType: ContextMenuParams['formControlType']
  selectionText?: string
  misspelledWord: string
  dictionarySuggestions: readonly string[]
  editFlags: Pick<
    ContextMenuParams['editFlags'],
    'canUndo' | 'canRedo' | 'canCut' | 'canCopy' | 'canPaste' | 'canSelectAll'
  >
}

/**
 * Extract spellcheck suggestions and edit flags from Electron's context-menu
 * parameters when the target is an editable text field or text form control.
 * Returns `null` for non-editable, non-text-control elements.
 */
export function extractEditableContextMenuParams(
  params: EditableContextMenuSource,
  zoomFactor = 1,
): EditableContextMenuPayload | null {
  if (!params.isEditable && !TEXT_FORM_CONTROL_TYPES.has(params.formControlType)) return null
  const zoom = Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1
  const allowSpellcheck = params.isEditable && params.formControlType !== 'input-password'
  return {
    x: Math.round(params.x / zoom),
    y: Math.round(params.y / zoom),
    isEditable: params.isEditable,
    selectionText: params.formControlType === 'input-password' ? '' : (params.selectionText ?? ''),
    misspelledWord: allowSpellcheck ? params.misspelledWord : '',
    dictionarySuggestions: allowSpellcheck ? [...params.dictionarySuggestions] : [],
    editFlags: {
      canUndo: params.editFlags.canUndo,
      canRedo: params.editFlags.canRedo,
      canCut: params.editFlags.canCut,
      canCopy: params.editFlags.canCopy,
      canPaste: params.editFlags.canPaste,
      canSelectAll: params.editFlags.canSelectAll,
    },
  }
}

/** Forward Chromium spellcheck and editing context-menu parameters to the window's renderer. */
export function attachEditableContextMenu(window: BrowserWindow): void {
  window.webContents.on('context-menu', (_event, params) => {
    if (window.webContents.isDestroyed()) return
    const payload = extractEditableContextMenuParams(params, window.webContents.getZoomFactor())
    if (!payload) return
    window.webContents.send('opengit:event', 'context-menu:editable', payload)
  })
}
