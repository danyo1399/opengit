import type { MenuItem } from '@renderer/state/uiStore'
import { shortcutLabel } from '@renderer/ui/Misc'

export interface TerminalContextMenuOptions {
  hasSelection: boolean
  maximized: boolean
  platform: string
  onCopy: () => void
  onPaste: () => void
  onSelectAll: () => void
  onAddToChat?: () => void
  promptsSubmenu?: MenuItem[]
  onSaveSelectionAsPrompt?: () => void
  onDeleteLine: () => void
  onClear: () => void
  onToggleMaximize: () => void
  onKill: () => void
  onHide: () => void
}

/** Build the right-click context menu items for an active terminal screen. */
export function buildTerminalContextMenu(options: TerminalContextMenuOptions): MenuItem[] {
  const mac = options.platform === 'darwin'
  return [
    {
      label: 'Copy',
      shortcut: shortcutLabel(mac ? 'Mod+C' : 'Ctrl+Shift+C', options.platform),
      disabled: !options.hasSelection,
      onSelect: options.onCopy,
    },
    {
      label: 'Paste',
      shortcut: shortcutLabel(mac ? 'Mod+V' : 'Ctrl+Shift+V', options.platform),
      onSelect: options.onPaste,
    },
    {
      label: 'Select All',
      onSelect: options.onSelectAll,
    },
    ...(options.hasSelection && options.onAddToChat
      ? [
          {
            label: 'Add to chat',
            onSelect: options.onAddToChat,
          },
        ]
      : []),
    ...(options.promptsSubmenu || (options.hasSelection && options.onSaveSelectionAsPrompt)
      ? [
          { type: 'separator' as const },
          ...(options.promptsSubmenu ? [{ label: 'Prompts', submenu: options.promptsSubmenu }] : []),
          ...(options.hasSelection && options.onSaveSelectionAsPrompt
            ? [{ label: 'Save selection as prompt…', onSelect: options.onSaveSelectionAsPrompt }]
            : []),
        ]
      : []),
    { type: 'separator' },
    {
      label: 'Delete Line',
      shortcut: shortcutLabel('Ctrl+U', options.platform),
      onSelect: options.onDeleteLine,
    },
    {
      label: 'Clear',
      shortcut: shortcutLabel('Ctrl+L', options.platform),
      onSelect: options.onClear,
    },
    { type: 'separator' },
    {
      label: options.maximized ? 'Minimize Terminal' : 'Maximize Terminal',
      onSelect: options.onToggleMaximize,
    },
    {
      label: 'Kill Terminal',
      onSelect: options.onKill,
    },
    {
      label: 'Hide Terminal',
      onSelect: options.onHide,
    },
  ]
}
