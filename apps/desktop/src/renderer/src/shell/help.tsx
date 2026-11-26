import { Fragment, useState } from 'react'
import { Search } from 'lucide-react'
import type { AppInfo } from '@shared/types'
import { useApp } from '@renderer/state/appStore'
import { Kbd } from '@renderer/ui/Misc'
import { prompt } from '@renderer/ui/prompt'
import { SHORTCUTS, keysOf, splitCombo, type ShortcutGroup } from '@renderer/util/shortcuts'

const GROUPS: ShortcutGroup[] = ['Repo Actions', 'Navigation', 'Command Palette', 'UI']

/** A key's name on its keycap: `⌘`, `Option` and `Return` on a Mac; `Ctrl`, `Alt` and `Enter` elsewhere. */
function keycap(key: string, mac: boolean): string {
  switch (key) {
    case 'Mod':
      return mac ? '⌘' : 'Ctrl'
    case 'Alt':
      return mac ? 'Option' : 'Alt'
    case 'Enter':
      return mac ? 'Return' : 'Enter'
    case 'Escape':
      return mac ? 'Escape' : 'Esc'
    default:
      return key
  }
}

/** A combination as a row of keycaps; a `1-9` key as the first and last of the range. */
function Combo({ combo, mac }: { combo: string; mac: boolean }) {
  const { modifiers, key } = splitCombo(combo)
  const range = /^(\d)-(\d)$/.exec(key)
  return (
    <span className="og-shortcuts__combo">
      {modifiers.map((modifier) => (
        <Kbd key={modifier}>{keycap(modifier, mac)}</Kbd>
      ))}
      {range ? (
        <>
          <Kbd>{range[1]}</Kbd>
          <span className="og-shortcuts__sep">–</span>
          <Kbd>{range[2]}</Kbd>
        </>
      ) : (
        <Kbd>{keycap(key, mac)}</Kbd>
      )}
    </span>
  )
}

/** The words a shortcut can be found by in the filter: its name and the names of its keys. */
function searchText(label: string, combos: string[], mac: boolean): string {
  const keys = combos.flatMap((combo) => {
    const { modifiers, key } = splitCombo(combo)
    return [...modifiers, key].map((part) => keycap(part, mac))
  })
  return `${label} ${keys.join(' ')}`.toLowerCase()
}

function ShortcutReference({ mac }: { mac: boolean }) {
  const [filter, setFilter] = useState('')
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean)
  const shown = SHORTCUTS.filter((shortcut) => {
    const text = searchText(shortcut.label, keysOf(shortcut, mac), mac)
    return words.every((word) => text.includes(word))
  })
  return (
    <div className="og-shortcuts">
      <div className="og-shortcuts__filter">
        <Search className="og-shortcuts__filter-icon" aria-hidden />
        <input
          className="og-input"
          placeholder="Filter shortcuts"
          aria-label="Filter shortcuts"
          value={filter}
          autoFocus
          spellCheck={false}
          onChange={(event) => setFilter(event.target.value)}
          // Enter would submit the dialog, which only shows the list.
          onKeyDown={(event) => event.key === 'Enter' && event.preventDefault()}
          data-testid="shortcuts-filter"
        />
      </div>
      {shown.length === 0 && <div className="og-empty">No shortcuts match "{filter.trim()}".</div>}
      {GROUPS.map((group) => {
        const rows = shown.filter((shortcut) => shortcut.group === group)
        if (rows.length === 0) return null
        return (
          <section key={group}>
            <h3>{group}</h3>
            <dl>
              {rows.map((shortcut) => (
                <div key={shortcut.id} data-testid={`shortcut-${shortcut.id}`}>
                  <dt>{shortcut.label}</dt>
                  <dd>
                    {keysOf(shortcut, mac).map((combo, index) => (
                      <Fragment key={combo}>
                        {index > 0 && <span className="og-shortcuts__or">or</span>}
                        <Combo combo={combo} mac={mac} />
                      </Fragment>
                    ))}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        )
      })}
    </div>
  )
}

/** The keyboard reference, grouped by area, with a filter. */
export function showShortcuts(): void {
  const mac = (useApp.getState().info?.platform ?? 'darwin') === 'darwin'
  void prompt({
    title: 'Keyboard Shortcuts',
    width: 'lg',
    hideSubmit: true,
    body: <ShortcutReference mac={mac} />,
    onSubmit: () => undefined,
  })
}

/** Version and tooling information. */
export function showAbout(info: AppInfo): void {
  void prompt({
    title: 'About opengit',
    description: 'A cross-platform Git client.',
    hideSubmit: true,
    body: (
      <table className="og-about">
        <tbody>
          <tr>
            <th>Version</th>
            <td>{info.version}</td>
          </tr>
          <tr>
            <th>Git</th>
            <td>
              {info.git} ({info.gitPath})
            </td>
          </tr>
          <tr>
            <th>Electron</th>
            <td>{info.electron}</td>
          </tr>
          <tr>
            <th>Node</th>
            <td>{info.node}</td>
          </tr>
          <tr>
            <th>Chromium</th>
            <td>{info.chrome}</td>
          </tr>
        </tbody>
      </table>
    ),
    onSubmit: () => undefined,
  })
}
