import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react'
import { Check, ChevronRight, Search, X } from 'lucide-react'
import { useUi, type MenuItem } from '@renderer/state/uiStore'
import { cx } from '@renderer/util/cx'
import {
  bestMatchIndex,
  filterMenuItems,
  firstEnabledIndex,
  highlightRanges,
  isEnabledMenuItem,
  lastEnabledIndex,
} from '@renderer/util/menuFilter'

interface Placement {
  x: number
  y: number
  /** When the menu would overflow to the right, align its right edge here instead. */
  leftBound?: number
  /** Where a submenu that flips left then starts, under the item that opened it. */
  flippedY?: number
  /** `y` is where the menu ends, not where it starts: it opens upward. */
  above?: boolean
  minWidth?: number
  maxHeight?: number
}

export const MENU_USER_SCROLL_WINDOW_MS = 250

export interface ScrollNodeLike {
  tagName?: unknown
  isConnected?: unknown
  closest?: (selector: string) => unknown
  contains?: (other: unknown) => boolean
  parentElement?: ScrollNodeLike | null
}

export interface RecentScrollGesture {
  target: ScrollNodeLike | null
  at: number
}

function nodeContains(container: unknown, target: unknown): boolean {
  if (!container || typeof container !== 'object') return false
  const contains = (container as ScrollNodeLike).contains
  if (typeof contains !== 'function') return false
  try {
    return Boolean(contains.call(container, target))
  } catch {
    return false
  }
}

/** True when `target` (or its parent element, for text nodes) lies inside `.og-menu`. */
export function isInsideMenu(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false
  const node = target as ScrollNodeLike
  if (typeof node.closest === 'function' && node.closest('.og-menu')) return true
  const parent = node.parentElement
  return Boolean(parent && typeof parent.closest === 'function' && parent.closest('.og-menu'))
}

/**
 * True when a `scroll` event on `target` matches a recent user wheel/touch gesture
 * inside `target`, distinguishing user scrolling from programmatic `scrollTop` updates.
 */
export function isUserScrollForTarget(
  target: unknown,
  gesture: RecentScrollGesture | null,
  now: number,
  windowMs = MENU_USER_SCROLL_WINDOW_MS,
): boolean {
  if (!gesture || now - gesture.at > windowMs) return false
  if (!gesture.target) return true
  if (target && typeof target === 'object' && typeof (target as ScrollNodeLike).contains === 'function') {
    return nodeContains(target, gesture.target)
  }
  return true
}

/**
 * Decide whether a captured `scroll` event should close the open menu.
 * Ignores menu-internal scrolling, input/textarea scrolling, programmatic scrolls,
 * and scrolls of containers that do not enclose the menu's owner element.
 */
export function shouldCloseMenuOnScroll({
  target,
  owner,
  gesture,
  now,
  windowMs = MENU_USER_SCROLL_WINDOW_MS,
}: {
  target: unknown
  owner: ScrollNodeLike | null
  gesture: RecentScrollGesture | null
  now: number
  windowMs?: number
}): boolean {
  if (isInsideMenu(target)) return false
  if (target && typeof target === 'object') {
    const tag = (target as ScrollNodeLike).tagName
    if (typeof tag === 'string') {
      const upper = tag.toUpperCase()
      if (upper === 'INPUT' || upper === 'TEXTAREA') return false
    }
  }
  if (!isUserScrollForTarget(target, gesture, now, windowMs)) return false
  if (
    owner &&
    owner.isConnected !== false &&
    target &&
    typeof target === 'object' &&
    typeof (target as ScrollNodeLike).contains === 'function' &&
    !nodeContains(target, owner)
  ) {
    return false
  }
  return true
}

/** Index of the highlighted item at each open level; `[2, 0]` is the third item of the top menu, and the first of its submenu. */
type Active = number[]

function trimQueries(queries: string[], maxLength: number): string[] {
  const next = queries.slice(0, maxLength)
  while (next.length > 0 && next[next.length - 1] === '') next.pop()
  return next
}

function updateQueriesAt(queries: string[], level: number, nextQuery: string): string[] {
  const next = queries.slice(0, level + 1)
  while (next.length <= level) next.push('')
  next[level] = nextQuery
  while (next.length > 0 && next[next.length - 1] === '') next.pop()
  return next
}

/** Raw items at `targetLevel`, walking through the filtered items and active indices of each parent level. */
function rawItemsAtLevel(root: MenuItem[], active: Active, queries: string[], targetLevel: number): MenuItem[] {
  let items = root
  for (let lvl = 0; lvl < targetLevel; lvl++) {
    const entries = filterMenuItems(items, queries[lvl] ?? '')
    const index = active[lvl]
    if (index === undefined || index < 0 || index >= entries.length) return []
    items = entries[index]?.item.submenu ?? []
  }
  return items
}

function renderHighlightedLabel(label: string | undefined, matches: number[]): ReactNode {
  if (!label) return null
  if (matches.length === 0) return label
  const ranges = highlightRanges(matches)
  const parts: ReactNode[] = []
  let cursor = 0
  for (const [start, end] of ranges) {
    if (start > cursor) parts.push(label.slice(cursor, start))
    parts.push(
      <mark key={start} className="og-menu__match">
        {label.slice(start, end)}
      </mark>,
    )
    cursor = end
  }
  if (cursor < label.length) parts.push(label.slice(cursor))
  return parts
}

function MenuItemRow({
  item,
  index,
  level,
  active,
  queries,
  matches,
  onHover,
  onQueryChange,
  onClearFilter,
  choose,
}: {
  item: MenuItem
  index: number
  level: number
  active: Active
  queries: string[]
  matches: number[]
  onHover: (level: number, index: number) => void
  onQueryChange: (level: number, nextQuery: string) => void
  onClearFilter: (level: number) => void
  choose: (item: MenuItem) => void
}) {
  const ref = useRef<HTMLButtonElement>(null)
  const isActive = active[level] === index
  const hasSubmenu = Boolean(item.submenu?.length)

  useEffect(() => {
    if (isActive) ref.current?.scrollIntoView({ block: 'nearest' })
  }, [isActive])

  if (item.type === 'separator') return <div className="og-menu__separator" role="separator" />
  if (item.type === 'label') return <div className="og-menu__label">{item.label}</div>

  return (
    <>
      <button
        ref={ref}
        type="button"
        role="menuitem"
        data-testid={item.testId}
        data-tip={item.tip}
        aria-disabled={item.disabled || undefined}
        aria-haspopup={hasSubmenu || undefined}
        className={cx(
          'og-menu__item',
          isActive && 'og-menu__item--active',
          item.strong && 'og-menu__item--strong',
          item.disabled && 'og-menu__item--disabled',
          item.danger && !isActive && 'og-menu__item--danger',
        )}
        onMouseDown={(event) => event.preventDefault()}
        onMouseEnter={() => onHover(level, index)}
        onClick={() => {
          if (!item.disabled) choose(item)
        }}
      >
        <span className={cx(item.checked ? 'og-menu__check' : 'og-menu__icon')}>
          {item.checked ? <Check /> : item.icon}
        </span>
        <span className="og-menu__item-label">{renderHighlightedLabel(item.label, matches)}</span>
        {item.shortcut && <span className="og-menu__shortcut">{item.shortcut}</span>}
        {hasSubmenu && (
          <span className="og-menu__arrow" aria-hidden>
            <ChevronRight />
          </span>
        )}
      </button>
      {hasSubmenu && !item.disabled && isActive && ref.current && (
        <MenuList
          items={item.submenu ?? []}
          level={level + 1}
          active={active}
          queries={queries}
          onHover={onHover}
          onQueryChange={onQueryChange}
          onClearFilter={onClearFilter}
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
  queries,
  showFilter,
  filterPlaceholder,
  onHover,
  onQueryChange,
  onClearFilter,
  choose,
  placement,
}: {
  items: MenuItem[]
  level: number
  active: Active
  queries: string[]
  showFilter?: boolean
  filterPlaceholder?: string
  onHover: (level: number, index: number) => void
  onQueryChange: (level: number, nextQuery: string) => void
  onClearFilter: (level: number) => void
  choose: (item: MenuItem) => void
  placement: Placement
}) {
  const ref = useRef<HTMLDivElement>(null)
  const filterInputRef = useRef<HTMLInputElement>(null)
  const [position, setPosition] = useState<Placement | null>(null)
  const naturalWidth = useRef(0)
  const lastItems = useRef(items)
  const lastPlacementKey = useRef('')

  if (items !== lastItems.current) {
    lastItems.current = items
    naturalWidth.current = 0
  }

  useEffect(() => {
    if (showFilter) filterInputRef.current?.focus({ preventScroll: true })
  }, [showFilter])

  const query = queries[level] ?? ''
  const entries = useMemo(() => filterMenuItems(items, query), [items, query])

  const placementKey = `${level}:${placement.x}:${placement.y}:${placement.leftBound ?? ''}:${placement.flippedY ?? ''}:${placement.above ? 1 : 0}:${placement.minWidth ?? ''}:${placement.maxHeight ?? ''}`

  // Keep the menu inside the window. A submenu that would overflow to the right flips to the left, and
  // opens under its item: over the item, a click meant to open it would pick whatever lay under the pointer.
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const { width, height } = element.getBoundingClientRect()
    if (query === '' && width > 0) {
      naturalWidth.current = width
    }

    const isPlacementChange = placementKey !== lastPlacementKey.current
    lastPlacementKey.current = placementKey

    setPosition((prev) => {
      if (!prev || isPlacementChange) {
        let { x, y } = placement
        if (placement.above) y -= height
        if (x + width > window.innerWidth - 8) {
          if (level > 0 && placement.leftBound !== undefined) {
            x = placement.leftBound - width
            y = placement.flippedY ?? y
          } else {
            x = window.innerWidth - width - 8
          }
        }
        if (y + height > window.innerHeight - 8) y = window.innerHeight - height - 8
        const next = { x: Math.max(8, x), y: Math.max(8, y) }
        if (prev && prev.x === next.x && prev.y === next.y) return prev
        return next
      }

      let { x, y } = prev
      if (placement.above) {
        y = Math.max(8, placement.y - height)
      } else if (y + height > window.innerHeight - 8) {
        y = Math.max(8, window.innerHeight - height - 8)
      }
      if (x + width > window.innerWidth - 8) {
        x = Math.max(8, window.innerWidth - width - 8)
      }
      if (x === prev.x && y === prev.y) return prev
      return { x, y }
    })
  }, [placementKey, placement.x, placement.y, placement.leftBound, placement.flippedY, placement.above, level, query, entries.length])

  const noMatches = query.trim().length > 0 && entries.length === 0
  const minWidth = Math.max(placement.minWidth ?? 0, query && naturalWidth.current ? naturalWidth.current : 0) || undefined

  return (
    <div
      ref={ref}
      className="og-menu"
      role="menu"
      data-escape-layer
      style={{
        left: position?.x ?? 0,
        top: position?.y ?? 0,
        visibility: position ? 'visible' : 'hidden',
        minWidth,
        maxHeight: placement.maxHeight,
      }}
    >
      {(showFilter || query.length > 0) && (
        <div className={cx('og-menu__filter', noMatches && 'og-menu__filter--empty')} data-testid="menu-filter">
          <Search className="og-menu__filter-icon" aria-hidden />
          {showFilter ? (
            <input
              ref={filterInputRef}
              type="text"
              className="og-menu__filter-input"
              aria-label={filterPlaceholder ?? 'Filter options'}
              placeholder={filterPlaceholder ?? 'Type to filter…'}
              value={query}
              onChange={(event) => onQueryChange(level, event.target.value)}
            />
          ) : (
            <span className="og-menu__filter-query">{query}</span>
          )}
          {query.length > 0 && (
            <button
              type="button"
              className="og-menu__filter-clear"
              aria-label="Clear filter"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                onClearFilter(level)
                if (showFilter) filterInputRef.current?.focus({ preventScroll: true })
              }}
            >
              <X aria-hidden />
            </button>
          )}
        </div>
      )}
      <div className="og-menu__items">
        {noMatches ? (
          <div className="og-menu__empty" role="status">
            No matching items
          </div>
        ) : (
          entries.map((entry, index) => (
            <MenuItemRow
              key={`${entry.originalIndex}:${entry.item.label ?? ''}`}
              item={entry.item}
              index={index}
              level={level}
              active={active}
              queries={queries}
              matches={entry.matches}
              onHover={onHover}
              onQueryChange={onQueryChange}
              onClearFilter={onClearFilter}
              choose={choose}
            />
          ))
        )}
      </div>
    </div>
  )
}

/** Renders the context menu or dropdown on screen, if any. */
export function MenuHost() {
  const menu = useUi((state) => state.menu)
  const closeMenu = useUi((state) => state.closeMenu)
  const [active, showActive] = useState<Active>([])
  const [queries, showQueries] = useState<string[]>([])
  // The highlight and queries as of now. The ones a handler was handed at its last render can be older:
  // rapid keystrokes or a pointer click within one turn of the event loop are handled before the next render.
  const current = useRef<Active>([])
  const queriesRef = useRef<string[]>([])
  const menuInstanceRef = useRef(0)
  const lastMenuRef = useRef(menu)
  if (menu !== lastMenuRef.current) {
    lastMenuRef.current = menu
    if (menu) menuInstanceRef.current += 1
  }

  const setActive = useCallback((next: Active) => {
    current.current = next
    showActive(next)
  }, [])

  const setQueries = useCallback((next: string[]) => {
    queriesRef.current = next
    showQueries(next)
  }, [])

  const onHover = useCallback(
    (level: number, index: number) => {
      setQueries(trimQueries(queriesRef.current, level + 1))
      setActive([...current.current.slice(0, level), index])
    },
    [setActive, setQueries],
  )

  const applyQueryAt = useCallback(
    (level: number, nextQuery: string) => {
      if (!menu) return
      const curActive = current.current
      const curQueries = queriesRef.current
      const levelRawItems = rawItemsAtLevel(menu.items, curActive, curQueries, level)
      const currentQuery = curQueries[level] ?? ''
      const entries = filterMenuItems(levelRawItems, currentQuery)
      const activeIdx = curActive[level] ?? -1
      const activeEntry = activeIdx >= 0 && activeIdx < entries.length ? entries[activeIdx] : undefined

      setQueries(updateQueriesAt(curQueries, level, nextQuery))
      const nextEntries = filterMenuItems(levelRawItems, nextQuery)
      const prefix = curActive.slice(0, level)
      if (nextQuery.trim().length > 0) {
        const best = bestMatchIndex(nextEntries)
        if (best >= 0) {
          setActive([...prefix, best])
        } else if (level > 0) {
          setActive([...prefix, -1])
        } else {
          setActive([])
        }
      } else if (activeEntry && isEnabledMenuItem(activeEntry.item)) {
        setActive([...prefix, activeEntry.originalIndex])
      } else if (level > 0) {
        setActive([...prefix, firstEnabledIndex(nextEntries)])
      } else if (menu.initialActiveIndex !== undefined && menu.initialActiveIndex >= 0) {
        setActive([menu.initialActiveIndex])
      } else {
        setActive([])
      }
    },
    [menu, setActive, setQueries],
  )

  const onClearFilter = useCallback(
    (level: number) => {
      applyQueryAt(level, '')
    },
    [applyQueryAt],
  )

  // Picking an item with a submenu opens it; any other item runs and closes the menu.
  const choose = useCallback(
    (item: MenuItem) => {
      if (item.disabled) return
      if (item.submenu?.length) {
        const nextIdx = firstEnabledIndex(filterMenuItems(item.submenu, ''))
        setQueries(trimQueries(queriesRef.current, current.current.length))
        setActive([...current.current, nextIdx])
        return
      }
      closeMenu()
      item.onSelect?.()
    },
    [closeMenu, setActive, setQueries],
  )

  // A new menu starts with nothing highlighted (or initialActiveIndex) and no filter query.
  useEffect(() => {
    setActive(menu?.initialActiveIndex !== undefined && menu.initialActiveIndex >= 0 ? [menu.initialActiveIndex] : [])
    setQueries([])
  }, [menu, setActive, setQueries])

  // Close on a click outside, user scroll of an enclosing container, and window blur/resize.
  useEffect(() => {
    if (!menu) return
    let lastScrollGesture: RecentScrollGesture | null = null
    const owner = (menu.anchor ?? menu.origin ?? null) as ScrollNodeLike | null
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Element | null
      if (target?.closest('.og-menu') || menu.anchor?.contains(target)) return
      closeMenu()
      if (target?.classList.contains('og-overlay')) event.stopPropagation()
    }
    const onUserScrollIntent = (event: Event) => {
      if (isInsideMenu(event.target)) return
      lastScrollGesture = { target: (event.target as ScrollNodeLike | null) ?? null, at: performance.now() }
    }
    const onScroll = (event: Event) => {
      if (
        shouldCloseMenuOnScroll({
          target: event.target,
          owner,
          gesture: lastScrollGesture,
          now: performance.now(),
        })
      ) {
        closeMenu()
      }
    }
    document.addEventListener('mousedown', onPointerDown, true)
    document.addEventListener('wheel', onUserScrollIntent, { capture: true, passive: true })
    document.addEventListener('touchmove', onUserScrollIntent, { capture: true, passive: true })
    document.addEventListener('scroll', onScroll, true)
    window.addEventListener('blur', closeMenu)
    window.addEventListener('resize', closeMenu)
    return () => {
      document.removeEventListener('mousedown', onPointerDown, true)
      document.removeEventListener('wheel', onUserScrollIntent, true)
      document.removeEventListener('touchmove', onUserScrollIntent, true)
      document.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('blur', closeMenu)
      window.removeEventListener('resize', closeMenu)
    }
  }, [menu, closeMenu])

  // Capture all keyboard input while a menu is open: type-to-filter, arrow navigation, Enter, and Escape.
  useEffect(() => {
    if (!menu) return
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing) return

      const curActive = current.current
      const curQueries = queriesRef.current
      const focusedLevel = Math.max(0, curActive.length - 1)
      const currentQuery = curQueries[focusedLevel] ?? ''
      const levelRawItems = rawItemsAtLevel(menu.items, curActive, curQueries, focusedLevel)
      const entries = filterMenuItems(levelRawItems, currentQuery)
      const activeIdx = curActive[focusedLevel] ?? -1
      const activeEntry = activeIdx >= 0 && activeIdx < entries.length ? entries[activeIdx] : undefined
      const inFilterInput = event.target instanceof HTMLInputElement && event.target.classList.contains('og-menu__filter-input')

      switch (event.key) {
        case 'Escape':
          event.preventDefault()
          event.stopPropagation()
          if (currentQuery.length > 0) {
            applyQueryAt(focusedLevel, '')
          } else {
            const anchor = menu.anchor
            closeMenu()
            if (anchor?.isConnected) anchor.focus()
          }
          break
        case 'Tab':
          if (menu.showFilter) {
            if (inFilterInput && menu.anchor?.isConnected) menu.anchor.focus()
            closeMenu()
          }
          break
        case 'Backspace':
          if (inFilterInput) return
          event.preventDefault()
          event.stopPropagation()
          if (currentQuery.length > 0) {
            applyQueryAt(focusedLevel, event.metaKey || event.ctrlKey ? '' : currentQuery.slice(0, -1))
          }
          break
        case 'ArrowDown':
        case 'ArrowUp': {
          event.preventDefault()
          event.stopPropagation()
          if (!entries.some((entry) => isEnabledMenuItem(entry.item))) return
          const delta = event.key === 'ArrowDown' ? 1 : -1
          let next: number
          if (activeIdx < 0 || activeIdx >= entries.length) {
            next = delta > 0 ? firstEnabledIndex(entries) : lastEnabledIndex(entries)
          } else {
            next = activeIdx
            do {
              next = (next + delta + entries.length) % entries.length
            } while (!isEnabledMenuItem(entries[next].item) && next !== activeIdx)
          }
          if (next >= 0) setActive([...curActive.slice(0, focusedLevel), next])
          break
        }
        case 'Home': {
          if (inFilterInput) return
          event.preventDefault()
          event.stopPropagation()
          const first = firstEnabledIndex(entries)
          if (first >= 0) setActive([...curActive.slice(0, focusedLevel), first])
          break
        }
        case 'End': {
          if (inFilterInput) return
          event.preventDefault()
          event.stopPropagation()
          const last = lastEnabledIndex(entries)
          if (last >= 0) setActive([...curActive.slice(0, focusedLevel), last])
          break
        }
        case 'ArrowRight':
          if (inFilterInput) return
          event.preventDefault()
          event.stopPropagation()
          if (activeEntry && isEnabledMenuItem(activeEntry.item) && activeEntry.item.submenu?.length) {
            const nextIdx = firstEnabledIndex(filterMenuItems(activeEntry.item.submenu, ''))
            setQueries(trimQueries(curQueries, focusedLevel + 1))
            setActive([...curActive.slice(0, focusedLevel), activeIdx, nextIdx])
          }
          break
        case 'ArrowLeft':
          if (inFilterInput) return
          event.preventDefault()
          event.stopPropagation()
          if (focusedLevel > 0) {
            setQueries(trimQueries(curQueries, focusedLevel))
            setActive(curActive.slice(0, focusedLevel))
          }
          break
        case 'Enter':
          event.preventDefault()
          event.stopPropagation()
          if (activeEntry && isEnabledMenuItem(activeEntry.item)) {
            choose(activeEntry.item)
          }
          break
        case ' ':
          if (inFilterInput) return
          event.preventDefault()
          event.stopPropagation()
          if (currentQuery.length === 0) {
            if (activeEntry && isEnabledMenuItem(activeEntry.item)) {
              choose(activeEntry.item)
            }
          } else {
            applyQueryAt(focusedLevel, currentQuery + ' ')
          }
          break
        default:
          if (inFilterInput) return
          if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
            event.preventDefault()
            event.stopPropagation()
            applyQueryAt(focusedLevel, currentQuery + event.key)
          }
          break
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [menu, choose, closeMenu, setActive, setQueries, applyQueryAt])

  if (!menu) return null

  return (
    <MenuList
      key={menuInstanceRef.current}
      items={menu.items}
      level={0}
      active={active}
      queries={queries}
      showFilter={menu.showFilter}
      filterPlaceholder={menu.filterPlaceholder}
      onHover={onHover}
      onQueryChange={applyQueryAt}
      onClearFilter={onClearFilter}
      choose={choose}
      placement={{ x: menu.x, y: menu.y, above: menu.above, minWidth: menu.minWidth, maxHeight: menu.maxHeight }}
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
      const origin = typeof Node !== 'undefined' && event.target instanceof Node ? event.target : null
      useUi.getState().openMenu({ items: typeof items === 'function' ? items() : items, x: event.clientX, y: event.clientY, origin })
    },
  }
}
