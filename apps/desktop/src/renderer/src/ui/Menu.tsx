import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import { Check, ChevronRight } from 'lucide-react'
import { useUi, type MenuItem } from '@renderer/state/uiStore'
import { cx } from '@renderer/util/cx'

interface Placement {
  x: number
  y: number
  /** When the menu would overflow to the right, align its right edge here instead. */
  leftBound?: number
  /** Where a submenu that flips left then starts, under the item that opened it. */
  flippedY?: number
}

/** Index of the highlighted item at each open level; `[2, 0]` is the third item of the top menu, and the first of its submenu. */
type Active = number[]

function isEnabled(item: MenuItem): boolean {
  return item.type !== 'separator' && item.type !== 'label' && !item.disabled
}

function firstEnabled(items: MenuItem[]): number {
  const index = items.findIndex(isEnabled)
  return index < 0 ? 0 : index
}

/** The items shown at the deepest open level. */
function itemsAt(root: MenuItem[], active: Active): MenuItem[] {
  let items = root
  for (const index of active.slice(0, -1)) items = items[index]?.submenu ?? []
  return items
}

function MenuItemRow({
  item,
  index,
  level,
  active,
  setActive,
  choose,
}: {
  item: MenuItem
  index: number
  level: number
  active: Active
  setActive: (next: Active) => void
  choose: (item: MenuItem) => void
}) {
  const ref = useRef<HTMLButtonElement>(null)
  const isActive = active[level] === index
  const hasSubmenu = Boolean(item.submenu?.length)

  if (item.type === 'separator') return <div className="og-menu__separator" role="separator" />
  if (item.type === 'label') return <div className="og-menu__label">{item.label}</div>

  return (
    <>
      <button
        ref={ref}
        type="button"
        role="menuitem"
        aria-disabled={item.disabled || undefined}
        aria-haspopup={hasSubmenu || undefined}
        className={cx(
          'og-menu__item',
          isActive && 'og-menu__item--active',
          item.disabled && 'og-menu__item--disabled',
          item.danger && !isActive && 'og-menu__item--danger',
        )}
        onMouseEnter={() => setActive([...active.slice(0, level), index])}
        onClick={() => choose(item)}
      >
        <span className={cx(item.checked ? 'og-menu__check' : 'og-menu__icon')}>
          {item.checked ? <Check /> : item.icon}
        </span>
        <span>{item.label}</span>
        {item.shortcut && <span className="og-menu__shortcut">{item.shortcut}</span>}
        {hasSubmenu && <ChevronRight className="og-menu__arrow" aria-hidden />}
      </button>
      {hasSubmenu && isActive && ref.current && (
        <MenuList
          items={item.submenu ?? []}
          level={level + 1}
          active={active}
          setActive={setActive}
          choose={choose}
          placement={(() => {
            const rect = ref.current!.getBoundingClientRect()
            return { x: rect.right + 2, y: rect.top - 4, leftBound: rect.left - 2, flippedY: rect.bottom + 4 }
          })()}
        />
      )}
    </>
  )
}

function MenuList({
  items,
  level,
  active,
  setActive,
  choose,
  placement,
}: {
  items: MenuItem[]
  level: number
  active: Active
  setActive: (next: Active) => void
  choose: (item: MenuItem) => void
  placement: Placement
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState<Placement | null>(null)

  // Keep the menu inside the window. A submenu that would overflow to the right flips to the left, and
  // opens under its item: over the item, a click meant to open it would pick whatever lay under the pointer.
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const { width, height } = element.getBoundingClientRect()
    let { x, y } = placement
    if (x + width > window.innerWidth - 8) {
      if (level > 0 && placement.leftBound !== undefined) {
        x = placement.leftBound - width
        y = placement.flippedY ?? y
      } else {
        x = window.innerWidth - width - 8
      }
    }
    if (y + height > window.innerHeight - 8) y = window.innerHeight - height - 8
    setPosition({ x: Math.max(8, x), y: Math.max(8, y) })
  }, [placement.x, placement.y, placement.leftBound, placement.flippedY, level])

  return (
    <div
      ref={ref}
      className="og-menu"
      role="menu"
      style={{ left: position?.x ?? 0, top: position?.y ?? 0, visibility: position ? 'visible' : 'hidden' }}
    >
      {items.map((item, index) => (
        <MenuItemRow
          key={`${index}:${item.label ?? ''}`}
          item={item}
          index={index}
          level={level}
          active={active}
          setActive={setActive}
          choose={choose}
        />
      ))}
    </div>
  )
}

/** Renders the context menu or dropdown on screen, if any. */
export function MenuHost() {
  const menu = useUi((state) => state.menu)
  const closeMenu = useUi((state) => state.closeMenu)
  const [active, showActive] = useState<Active>([])
  // The highlight as of now. The one a handler was handed at its last render can be older: a pointer that
  // arrives and clicks within one turn of the event loop is handled before the menu has drawn its arrival.
  const current = useRef<Active>([])
  const setActive = useCallback((next: Active) => {
    current.current = next
    showActive(next)
  }, [])

  // Picking an item with a submenu opens it; any other item runs and closes the menu.
  const choose = useCallback(
    (item: MenuItem) => {
      if (item.submenu?.length) {
        setActive([...current.current, firstEnabled(item.submenu)])
        return
      }
      closeMenu()
      item.onSelect?.()
    },
    [closeMenu, setActive],
  )

  // A new menu starts with nothing highlighted.
  useEffect(() => setActive([]), [menu])

  // Close on a click outside, on window blur and resize, and on Escape.
  useEffect(() => {
    if (!menu) return
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Element | null
      if (target?.closest('.og-menu') || menu.anchor?.contains(target)) return
      closeMenu()
    }
    const onScroll = (event: Event) => {
      if (event.target instanceof Element && event.target.closest('.og-menu')) return
      closeMenu()
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      closeMenu()
    }
    document.addEventListener('mousedown', onPointerDown, true)
    document.addEventListener('scroll', onScroll, true)
    window.addEventListener('blur', closeMenu)
    window.addEventListener('resize', closeMenu)
    window.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('mousedown', onPointerDown, true)
      document.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('blur', closeMenu)
      window.removeEventListener('resize', closeMenu)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [menu, closeMenu])

  // Arrow keys move the highlight, Enter picks, Left closes a submenu.
  useEffect(() => {
    if (!menu) return
    const onKey = (event: KeyboardEvent) => {
      const level = active.length - 1
      const items = itemsAt(menu.items, active)
      const move = (delta: number) => {
        if (level < 0) {
          setActive([firstEnabled(menu.items)])
          return
        }
        let next = active[level]
        do {
          next = (next + delta + items.length) % items.length
        } while (!isEnabled(items[next]) && next !== active[level])
        setActive([...active.slice(0, level), next])
      }
      switch (event.key) {
        case 'ArrowDown':
          event.preventDefault()
          move(1)
          break
        case 'ArrowUp':
          event.preventDefault()
          move(-1)
          break
        case 'ArrowRight':
          if (items[active[level]]?.submenu?.length) {
            event.preventDefault()
            setActive([...active, firstEnabled(items[active[level]].submenu!)])
          }
          break
        case 'ArrowLeft':
          if (level > 0) {
            event.preventDefault()
            setActive(active.slice(0, -1))
          }
          break
        case 'Enter':
        case ' ':
          if (level >= 0 && isEnabled(items[active[level]])) {
            event.preventDefault()
            choose(items[active[level]])
          }
          break
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [menu, active, choose])

  if (!menu) return null

  return (
    <MenuList
      items={menu.items}
      level={0}
      active={active}
      setActive={setActive}
      choose={choose}
      placement={{ x: menu.x, y: menu.y }}
    />
  )
}

/** Props for an element that opens a context menu. */
export function contextMenuProps(items: MenuItem[] | (() => MenuItem[])): {
  onContextMenu: (event: ReactMouseEvent) => void
} {
  return {
    onContextMenu: (event) => {
      event.preventDefault()
      useUi.getState().openMenu({ items: typeof items === 'function' ? items() : items, x: event.clientX, y: event.clientY })
    },
  }
}
