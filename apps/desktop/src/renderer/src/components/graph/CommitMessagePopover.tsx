import { useLayoutEffect, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react'
import type { Commit } from '@opengit/core'
import { cx } from '@renderer/util/cx'
import {
  POPOVER_GAP,
  POPOVER_MAX_HEIGHT,
  positionCommitMessagePopover,
  type PopoverAnchor,
  type PopoverPlacement,
} from './graphMessagePopover'

export interface CommitMessagePopoverProps {
  commit: Commit
  anchor: PopoverAnchor
  pointerX: number
  popoverRef: RefObject<HTMLDivElement | null>
  onPointerEnter: () => void
  onPointerLeave: (event: ReactPointerEvent<HTMLDivElement>) => void
}

/** Floating popover showing a commit's full summary and body after hovering still over its message. */
export function CommitMessagePopover({
  commit,
  anchor,
  pointerX,
  popoverRef,
  onPointerEnter,
  onPointerLeave,
}: CommitMessagePopoverProps) {
  const [placement, setPlacement] = useState<PopoverPlacement>(() => ({
    left: anchor.left,
    top: anchor.bottom + POPOVER_GAP,
    maxHeight: POPOVER_MAX_HEIGHT,
    placement: 'below',
  }))

  useLayoutEffect(() => {
    const element = popoverRef.current
    if (!element) return
    const rect = element.getBoundingClientRect()
    const next = positionCommitMessagePopover(
      anchor,
      pointerX,
      { width: rect.width, height: rect.height },
      { width: window.innerWidth, height: window.innerHeight },
    )
    setPlacement((current) =>
      current.left === next.left &&
      current.top === next.top &&
      current.maxHeight === next.maxHeight &&
      current.placement === next.placement
        ? current
        : next,
    )
  }, [commit.sha, anchor.left, anchor.top, anchor.bottom, pointerX, popoverRef])

  return (
    <div
      ref={popoverRef}
      className={cx(
        'og-commit-popover selectable',
        placement.placement === 'above' ? 'og-commit-popover--above' : 'og-commit-popover--below',
      )}
      data-testid="commit-message-popover"
      data-sha={commit.sha}
      aria-label="Commit message"
      style={{ left: placement.left, top: placement.top }}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
    >
      <div className="og-commit-popover__content" style={{ maxHeight: placement.maxHeight }}>
        <div className="og-commit-popover__summary">{commit.summary || '(no commit message)'}</div>
        {commit.body && <pre className="og-commit-popover__body">{commit.body}</pre>}
      </div>
    </div>
  )
}
