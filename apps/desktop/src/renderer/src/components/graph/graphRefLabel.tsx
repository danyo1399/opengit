import type { CSSProperties } from 'react'
import { Check, Cloud, GitPullRequest, Laptop, Tag } from 'lucide-react'
import { cx } from '@renderer/util/cx'
import type { RefBadge } from './graphTypes'

// These mirror `.og-graph-ref` in CommitGraph.css, so that measured widths match what is drawn.
const FONT_SIZE = 11
const PADDING = 6
const BORDER = 0
const ICON = 12
const ICON_GAP = 4
const GAP = 4
/** Labels longer than this are cut short; their tooltip shows the full name. */
const MAX_WIDTH = 240

let measurer: CanvasRenderingContext2D | null | undefined

function textWidth(text: string): number {
  if (measurer === undefined) {
    const context = document.createElement('canvas').getContext('2d')
    if (context) context.font = `600 ${FONT_SIZE}px ${getComputedStyle(document.documentElement).getPropertyValue('--font-ui')}`
    measurer = context
  }
  return measurer ? measurer.measureText(text).width : text.length * FONT_SIZE * 0.6
}

/** A label's width as CSS lays it out, capped like the CSS caps it. */
function labelWidth(badge: RefBadge): number {
  const icons = (badge.kind === 'tag' ? 1 : 0) + (badge.current ? 1 : 0) + (badge.kind === 'local' ? 1 : 0) + (badge.kind === 'remote' || badge.remotes?.length ? 1 : 0) + (badge.pullRequest ? 1 : 0)
  const width = textWidth(badge.name) + PADDING * 2 + BORDER * 2 + icons * (ICON + ICON_GAP)
  return Math.min(Math.ceil(width), MAX_WIDTH)
}

function moreWidth(hidden: number): number {
  return Math.ceil(textWidth(`+${hidden}`) + PADDING * 2 + BORDER * 2)
}

/**
 * How many of a row's labels fit in `available` pixels, leaving room for the "+N" that stands
 * for the rest. The first label is always shown: it is cut short when even it does not fit.
 */
export function fitLabels(badges: readonly RefBadge[], available: number): number {
  const widths = badges.map(labelWidth)
  const total = widths.reduce((sum, width) => sum + width + GAP, -GAP)
  if (total <= available) return badges.length
  let used = widths[0]
  let shown = 1
  while (shown < badges.length && used + GAP + widths[shown] + GAP + moreWidth(badges.length - shown - 1) <= available) {
    used += GAP + widths[shown]
    shown++
  }
  return shown
}

interface RefLabelProps {
  badge: RefBadge
  dropped?: boolean
  /** The label is drawn narrower than its name needs, so its tooltip gives the name in full. */
  cut?: boolean
}

/** One ref label, a small pill in the branch and tag column. */
export function RefLabel({ badge, dropped = false, cut = false }: RefLabelProps) {
  const remotes = badge.remotes ?? []
  const tip = remotes.length > 0 ? `${badge.name}\nAlso ${remotes.join(', ')}` : cut || labelWidth(badge) === MAX_WIDTH ? badge.name : undefined
  return (
    <span
      className={cx(
        'og-graph-ref',
        `og-graph-ref--${badge.kind}`,
        badge.current && 'og-graph-ref--current',
        dropped && 'og-graph-ref--drop',
      )}
      style={badge.kind === 'local' || badge.kind === 'remote' ? ({ '--og-ref-color': `var(--branch-${badge.color})` } as CSSProperties) : undefined}
      data-ref-kind={badge.kind}
      data-ref-name={badge.name}
      data-ref-remotes={remotes.length > 0 ? remotes.join(' ') : undefined}
      data-tip={tip}
    >
      {badge.current && <Check className="og-graph-ref__icon" aria-label="Checked out" />}
      {badge.kind === 'tag' && <Tag className="og-graph-ref__icon" aria-hidden />}
      <span className="og-graph-ref__text">{badge.name}</span>
      {/* Where the branch is: on this computer, on a remote, or both. */}
      {badge.kind === 'local' && <Laptop className="og-graph-ref__icon og-graph-ref__where" aria-label="Local" />}
      {remotes.length > 0 && <Cloud className="og-graph-ref__icon og-graph-ref__where" aria-label={`Also ${remotes.join(', ')}`} data-testid="ref-remote" />}
      {badge.kind === 'remote' && <Cloud className="og-graph-ref__icon og-graph-ref__where" aria-label="Remote" />}
      {badge.pullRequest && (
        <span
          className="og-graph-ref__pr"
          role="button"
          aria-label={`Pull request #${badge.pullRequest.number}`}
          data-pull-request={badge.pullRequest.number}
          data-tip={`#${badge.pullRequest.number} ${badge.pullRequest.title}`}
        >
          <GitPullRequest className="og-graph-ref__icon" aria-hidden />
        </span>
      )}
    </span>
  )
}

interface RefCellProps {
  badges: readonly RefBadge[]
  /** Room for labels in the branch and tag column. */
  available: number
  /** Length of the line from the column to the commit's node. */
  width: number
  /** Palette index of the commit's node, which the line takes. */
  color: number
  /** The label under a drag, when the drag is over this row. */
  dropBranch?: string | null
}

/**
 * A row's labels in the branch and tag column, joined to the commit's node by a line in its colour.
 * Labels that do not fit are folded into a "+N", which lists them when hovered. Listed there, they
 * work like any other label: they can be dragged, dropped on and right-clicked.
 */
export function RefCell({ badges, available, width, color, dropBranch = null }: RefCellProps) {
  const shown = fitLabels(badges, available)
  const hidden = badges.slice(shown)
  // The first label takes what room is left; less than it needs, and it is cut short.
  const firstRoom = available - (hidden.length > 0 ? GAP + moreWidth(hidden.length) : 0)
  const key = (badge: RefBadge) => `${badge.kind}:${badge.name}`
  return (
    <span className="og-graph-row__refs" style={{ width, '--og-ref-line': `var(--branch-${color})` } as CSSProperties}>
      <span className="og-graph-row__labels" style={{ maxWidth: available }}>
        {badges.slice(0, shown).map((badge, index) => (
          <RefLabel key={key(badge)} badge={badge} dropped={dropBranch === badge.name} cut={index === 0 && labelWidth(badge) > firstRoom} />
        ))}
        {hidden.length > 0 && (
          <span className="og-graph-row__more">
            <span className="og-graph-ref og-graph-ref--more" data-testid="ref-more" aria-label={`${hidden.length} more: ${hidden.map((badge) => badge.name).join(', ')}`}>
              +{hidden.length}
            </span>
            <span className="og-graph-row__overflow" data-testid="ref-overflow">
              {hidden.map((badge) => (
                <RefLabel key={key(badge)} badge={badge} dropped={dropBranch === badge.name} />
              ))}
            </span>
          </span>
        )}
      </span>
      <span className="og-graph-row__connector" aria-hidden />
    </span>
  )
}
