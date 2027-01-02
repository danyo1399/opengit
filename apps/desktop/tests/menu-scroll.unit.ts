import { afterEach, describe, expect, it } from 'vitest'
import {
  isInsideMenu,
  isUserScrollForTarget,
  MENU_USER_SCROLL_WINDOW_MS,
  shouldCloseMenuOnScroll,
  type ScrollNodeLike,
} from '../src/renderer/src/ui/Menu'
import { openContextMenu, openDropdown, openMenuAt, useUi } from '../src/renderer/src/state/uiStore'

interface FakeNode extends ScrollNodeLike {
  children: FakeNode[]
  inMenu?: boolean
}

function makeNode(options: { tagName?: string; isConnected?: boolean; inMenu?: boolean; children?: FakeNode[] } = {}): FakeNode {
  const node: FakeNode = {
    tagName: options.tagName ?? 'DIV',
    isConnected: options.isConnected ?? true,
    inMenu: options.inMenu ?? false,
    children: options.children ?? [],
    parentElement: null,
    closest(selector: string) {
      if (selector === '.og-menu') {
        let cur: FakeNode | null = node
        while (cur) {
          if (cur.inMenu) return cur
          cur = (cur.parentElement as FakeNode | null) ?? null
        }
      }
      return null
    },
    contains(other: unknown): boolean {
      if (!other || typeof other !== 'object') return false
      if (other === node) return true
      return node.children.some((child) => child.contains?.(other))
    },
  }
  for (const child of node.children) {
    child.parentElement = node
  }
  return node
}

afterEach(() => {
  useUi.getState().closeMenu()
})

describe('isInsideMenu', () => {
  it('detects elements and nested text-like nodes inside .og-menu', () => {
    const item = makeNode()
    const menu = makeNode({ inMenu: true, children: [item] })
    const textNode: ScrollNodeLike = { parentElement: item }
    const outside = makeNode()

    expect(isInsideMenu(menu)).toBe(true)
    expect(isInsideMenu(item)).toBe(true)
    expect(isInsideMenu(textNode)).toBe(true)
    expect(isInsideMenu(outside)).toBe(false)
    expect(isInsideMenu(null)).toBe(false)
  })
})

describe('isUserScrollForTarget', () => {
  it('returns false when there is no recent user scroll gesture', () => {
    const container = makeNode()
    expect(isUserScrollForTarget(container, null, 1000)).toBe(false)
  })

  it('returns false once the scroll gesture window has elapsed', () => {
    const child = makeNode()
    const container = makeNode({ children: [child] })
    expect(
      isUserScrollForTarget(container, { target: child, at: 1000 }, 1000 + MENU_USER_SCROLL_WINDOW_MS + 1),
    ).toBe(false)
    expect(
      isUserScrollForTarget(container, { target: child, at: 1000 }, 1000 + MENU_USER_SCROLL_WINDOW_MS),
    ).toBe(true)
  })

  it('requires the gesture target to reside inside the scrolling container', () => {
    const childA = makeNode()
    const containerA = makeNode({ children: [childA] })
    const containerB = makeNode()

    expect(isUserScrollForTarget(containerA, { target: childA, at: 1000 }, 1050)).toBe(true)
    expect(isUserScrollForTarget(containerB, { target: childA, at: 1000 }, 1050)).toBe(false)
  })
})

describe('shouldCloseMenuOnScroll', () => {
  it('never closes on programmatic scrolls without a gesture, even when the scroller contains the owner', () => {
    const message = makeNode()
    const transcript = makeNode({ children: [message] })
    const sidebarBranch = makeNode()

    expect(shouldCloseMenuOnScroll({ target: transcript, owner: message, gesture: null, now: 1000 })).toBe(false)
    expect(shouldCloseMenuOnScroll({ target: transcript, owner: sidebarBranch, gesture: null, now: 1000 })).toBe(false)
    expect(shouldCloseMenuOnScroll({ target: transcript, owner: null, gesture: null, now: 1000 })).toBe(false)
  })

  it('ignores expired gestures and gestures from a different scroll container', () => {
    const transcriptChild = makeNode()
    const transcript = makeNode({ children: [transcriptChild] })
    const sidebarItem = makeNode()
    const sidebar = makeNode({ children: [sidebarItem] })

    expect(
      shouldCloseMenuOnScroll({
        target: transcript,
        owner: transcriptChild,
        gesture: { target: transcriptChild, at: 500 },
        now: 500 + MENU_USER_SCROLL_WINDOW_MS + 10,
      }),
    ).toBe(false)

    expect(
      shouldCloseMenuOnScroll({
        target: sidebar,
        owner: sidebarItem,
        gesture: { target: transcriptChild, at: 1000 },
        now: 1020,
      }),
    ).toBe(false)
  })

  it('ignores scrolls inside .og-menu and inside input or textarea elements', () => {
    const menuChild = makeNode()
    const menu = makeNode({ inMenu: true, children: [menuChild] })
    const input = makeNode({ tagName: 'input' })
    const textarea = makeNode({ tagName: 'TEXTAREA' })

    expect(
      shouldCloseMenuOnScroll({
        target: menuChild,
        owner: null,
        gesture: { target: menuChild, at: 1000 },
        now: 1010,
      }),
    ).toBe(false)

    expect(
      shouldCloseMenuOnScroll({
        target: input,
        owner: null,
        gesture: { target: input, at: 1000 },
        now: 1010,
      }),
    ).toBe(false)

    expect(
      shouldCloseMenuOnScroll({
        target: textarea,
        owner: null,
        gesture: { target: textarea, at: 1000 },
        now: 1010,
      }),
    ).toBe(false)

    expect(menu.contains?.(menuChild)).toBe(true)
  })

  it('keeps the menu open when a user scrolls an unrelated container that does not enclose the connected owner', () => {
    const transcriptChild = makeNode()
    const transcript = makeNode({ children: [transcriptChild] })
    const sidebarBranch = makeNode()

    expect(
      shouldCloseMenuOnScroll({
        target: transcript,
        owner: sidebarBranch,
        gesture: { target: transcriptChild, at: 1000 },
        now: 1020,
      }),
    ).toBe(false)
  })

  it('closes the menu on a user scroll of an enclosing container, or when owner is missing or disconnected', () => {
    const owner = makeNode()
    const container = makeNode({ children: [owner] })
    const disconnectedOwner = makeNode({ isConnected: false })
    const otherChild = makeNode()
    const otherContainer = makeNode({ children: [otherChild] })

    expect(
      shouldCloseMenuOnScroll({
        target: container,
        owner,
        gesture: { target: owner, at: 1000 },
        now: 1030,
      }),
    ).toBe(true)

    expect(
      shouldCloseMenuOnScroll({
        target: otherContainer,
        owner: null,
        gesture: { target: otherChild, at: 1000 },
        now: 1030,
      }),
    ).toBe(true)

    expect(
      shouldCloseMenuOnScroll({
        target: otherContainer,
        owner: disconnectedOwner,
        gesture: { target: otherChild, at: 1000 },
        now: 1030,
      }),
    ).toBe(true)
  })
})

describe('uiStore menu origin tracking', () => {
  it('stores explicit origin on openMenuAt and clears on closeMenu', () => {
    const fakeOrigin = { nodeType: 1 } as unknown as Node
    openMenuAt(120, 240, [{ label: 'Copy' }], fakeOrigin)
    expect(useUi.getState().menu?.origin).toBe(fakeOrigin)
    useUi.getState().closeMenu()
    expect(useUi.getState().menu).toBeNull()
  })

  it('prevents default and opens menu via openContextMenu', () => {
    let prevented = false
    openContextMenu(
      {
        clientX: 40,
        clientY: 60,
        target: null,
        preventDefault: () => {
          prevented = true
        },
      },
      [{ label: 'Action' }],
    )
    expect(prevented).toBe(true)
    expect(useUi.getState().menu).toMatchObject({ x: 40, y: 60, origin: null })
  })

  it('preserves MenuItem.testId and invokes openDropdown onClose callback on closeMenu', () => {
    let closed = 0
    const fakeAnchor = {
      getBoundingClientRect: () => ({ left: 10, bottom: 20, top: 0, right: 40, width: 30, height: 20 }),
    } as unknown as HTMLElement
    openDropdown(
      fakeAnchor,
      [
        { label: 'Move left', testId: 'column-menu-move-left', disabled: true },
        { label: 'Move right', testId: 'column-menu-move-right' },
      ],
      { onClose: () => { closed += 1 } },
    )
    const menu = useUi.getState().menu
    expect(menu?.anchor).toBe(fakeAnchor)
    expect(menu?.items.map((i) => i.testId)).toEqual(['column-menu-move-left', 'column-menu-move-right'])
    useUi.getState().closeMenu()
    expect(closed).toBe(1)
    expect(useUi.getState().menu).toBeNull()
  })
})
