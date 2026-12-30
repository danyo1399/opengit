/**
 * The application menu. Menu items tell the interface what to do over IPC;
 * they never act on repositories themselves.
 */
import { Menu, type BaseWindow, type MenuItemConstructorOptions } from 'electron'
import type { MenuAction } from '../shared/types'
import { appName } from './appIdentity'
import { broadcast } from './rpc'

type Item = MenuItemConstructorOptions

type MenuActionHandler = (action: MenuAction, browserWindow?: BaseWindow) => void

let menuActionHandler: MenuActionHandler | null = null

/** Register a focused-window / role-aware menu dispatcher (wired by `index.ts`). */
export function setMenuActionHandler(handler: MenuActionHandler | null): void {
  menuActionHandler = handler
}

/** Route a menu command to the registered focused/role dispatcher (fallback to broadcast in unit tests). */
function send(action: MenuAction): NonNullable<Item['click']> {
  return (_menuItem, browserWindow) => {
    if (menuActionHandler) {
      menuActionHandler(action, browserWindow)
      return
    }
    broadcast('menu:action', { action })
  }
}

/** An item that names a shortcut without registering it: the interface handles the key itself. */
function shortcut(label: string, accelerator: string, action: MenuAction): Item {
  return { label, accelerator, registerAccelerator: false, click: send(action) }
}

const separator: Item = { type: 'separator' }

/** The menu bar. `mac` adds the application menu and moves some items into it. */
export function menuTemplate(mac: boolean, options: { updateReady?: boolean; appName?: string } = {}): Item[] {
  const displayName = options.appName?.trim() || 'opengit'
  const updateLabel = options.updateReady ? 'Restart to Update…' : 'Check for Updates…'
  const file: Item[] = [
    shortcut('New tab', 'CmdOrCtrl+T', 'new-tab'),
    shortcut('Open Repository…', 'CmdOrCtrl+O', 'open-repo'),
    { label: 'Clone Repository…', click: send('clone-repo') },
    { label: 'Create Repository…', click: send('init-repo') },
    { label: 'New Agent Session…', click: send('agent-session') },
    { label: 'New File…', click: send('new-file') },
    separator,
    // A file or diff open over the graph, else the tab; not the window: a window closes when its last tab does.
    shortcut('Close File/Tab', 'CmdOrCtrl+W', 'close-tab'),
  ]
  const quitItems: Item[] = [separator, { label: 'Preferences…', accelerator: 'CmdOrCtrl+,', click: send('preferences') }, separator, { role: 'quit' }]
  if (!mac) file.push(...quitItems)

  const application: Item[] = mac
    ? [
        {
          role: 'appMenu',
          submenu: [
            { label: `About ${displayName}`, click: send('about') },
            { label: updateLabel, click: send('check-updates') },
            separator,
            { label: 'Preferences…', accelerator: 'CmdOrCtrl+,', click: send('preferences') },
            separator,
            { role: 'services' },
            separator,
            { role: 'hide' },
            { role: 'hideOthers' },
            { role: 'unhide' },
            separator,
            { role: 'quit' },
          ],
        },
      ]
    : []

  const pasteItems: Item[] = mac ? [{ role: 'pasteAndMatchStyle' }] : []
  const windowItems: Item[] = mac ? [separator, { role: 'front' }] : [{ role: 'close' }]

  return [
    ...application,
    { label: 'File', id: 'file', submenu: file },
    {
      label: 'Edit',
      id: 'edit',
      submenu: [
        // Undo is resolved in the interface: in a text field it edits the text,
        // elsewhere it undoes the last repository action.
        shortcut('Undo', 'CmdOrCtrl+Z', 'undo'),
        shortcut('Redo', 'Shift+CmdOrCtrl+Z', 'redo'),
        separator,
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        ...pasteItems,
        { role: 'delete' },
        shortcut('Select All', 'CmdOrCtrl+A', 'select-all'),
      ],
    },
    {
      label: 'View',
      id: 'view',
      submenu: [
        shortcut('Launchpad', 'Shift+CmdOrCtrl+L', 'launchpad'),
        shortcut('Fuzzy finder…', 'CmdOrCtrl+P', 'fuzzy'),
        // Control on every platform. It works while the terminal has every other
        // key: the terminal lets this one through.
        shortcut('Terminal', 'Ctrl+`', 'terminal'),
        shortcut('Toggle Commit Graph', 'CmdOrCtrl+Alt+G', 'toggle-graph'),
        { label: 'Activity log', click: send('activity') },
        { label: 'Background jobs', click: send('jobs') },
        { label: 'Bots', click: send('bots') },
        { label: 'Bots Dashboard', click: send('bots-dashboard') },
        { label: 'CLI Sessions', click: send('cli-sessions') },
        { label: 'Workflows', click: send('workflows') },
        { label: 'Toggle light/dark theme', click: send('toggle-theme') },
        { label: 'Repository Management', click: send('repo-management') },
        { label: 'Database', click: send('database') },
        separator,
        // The interface zooms, to the steps the status bar offers, and keeps the zoom in the settings.
        shortcut('Actual Size', 'CmdOrCtrl+0', 'zoom-reset'),
        shortcut('Zoom In', 'CmdOrCtrl+=', 'zoom-in'),
        shortcut('Zoom Out', 'CmdOrCtrl+-', 'zoom-out'),
        separator,
        // Ctrl+Cmd+F on a Mac, F11 elsewhere.
        { role: 'togglefullscreen' },
        separator,
        { role: 'toggleDevTools' },
      ],
    },
    { label: 'Window', role: 'window', submenu: [{ role: 'minimize' }, { role: 'zoom' }, ...windowItems] },
    {
      role: 'help',
      submenu: [
        shortcut('Keyboard Shortcuts', 'CmdOrCtrl+/', 'shortcuts'),
        ...(mac ? [] : [separator, { label: updateLabel, click: send('check-updates') }]),
      ],
    },
  ]
}

export function installMenu(options: { updateReady?: boolean } = {}): void {
  Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate(process.platform === 'darwin', { ...options, appName: appName() })))
}
