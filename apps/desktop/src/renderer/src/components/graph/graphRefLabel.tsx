import type { CSSProperties } from 'react'
import { Check, Cloud, FolderTree, GitMerge, GitPullRequest, GitPullRequestDraft, Laptop, Pin, Tag } from 'lucide-react'
import { cx } from '@renderer/util/cx'
import { aheadBehind } from '@renderer/util/format'
import { pullRequestTip, pullRequestTone } from '@renderer/util/pullRequests'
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
    const context = typeof document !== 'undefined' ? document.createElement('canvas').getContext('2d') : null
    if (context) context.font = `600 ${FONT_SIZE}px ${getComputedStyle(document.documentElement).getPropertyValue('--font-ui')}`
    measurer = context
  }
  return measurer ? measurer.measureText(text).width : text.length * FONT_SIZE * 0.6
}

/** The "↑3 ↓1" a local branch shows when it is off its upstream, or '' when it is not. */
function trackText(badge: RefBadge): string {
  return badge.tracking ? aheadBehind(badge.tracking.ahead, badge.tracking.behind) : ''
}

/** A label's width as CSS lays it out, capped like the CSS caps it. */
function labelWidth(badge: RefBadge): number {
  const icons =
    (badge.kind === 'tag' ? 1 : 0) +
    (badge.current ? 1 : 0) +
    (badge.pinned ? 1 : 0) +
    (badge.kind === 'local' ? 1 : 0) +
    (badge.kind === 'remote' || badge.remotes?.length ? 1 : 0) +
    (badge.pullRequest ? 1 : 0)
  const track = trackText(badge)
  const width = textWidth(badge.name) + PADDING * 2 + BORDER * 2 + icons * (ICON + ICON_GAP) + (track ? textWidth(track) + ICON_GAP : 0)
  return Math.min(Math.ceil(width), MAX_WIDTH)
}

/** "3 ahead, 1 behind origin/main", for a label's tooltip. */
function trackTip({ upstream, ahead, behind }: NonNullable<RefBadge['tracking']>): string {
  const counts = [ahead > 0 ? `${ahead} ahead` : '', behind > 0 ? `${behind} behind` : ''].filter(Boolean).join(', ')
  return `${counts} ${upstream}`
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
  const track = trackText(badge)
  const notes = [
    badge.pinned ? 'Pinned to left' : '',
    badge.worktree ? `Checked out in worktree ${badge.worktree}` : '',
    remotes.length > 0 ? `Also ${remotes.join(', ')}` : '',
    badge.tracking ? trackTip(badge.tracking) : '',
  ].filter(Boolean)
  const tip = notes.length > 0 ? [badge.name, ...notes].join('\n') : cut || labelWidth(badge) === MAX_WIDTH ? badge.name : undefined
  const follower = badge.kind !== 'stash' && badge.tip === false && !badge.current
  return (
    <span
      className={cx(
        'og-graph-ref',
        `og-graph-ref--${badge.kind}`,
        follower && 'og-graph-ref--follower',
        badge.current && 'og-graph-ref--current',
        dropped && 'og-graph-ref--drop',
      )}
      style={
        badge.kind !== 'stash'
          ? ({
              '--og-ref-color': `var(--branch-${badge.color})`,
              '--og-ref-color-dark': `var(--branch-${badge.color}-dark)`,
            } as CSSProperties)
          : undefined
      }
      data-ref-kind={badge.kind}
      data-ref-name={badge.name}
      data-ref-remotes={remotes.length > 0 ? remotes.join(' ') : undefined}
      data-ref-pinned={badge.pinned ? 'true' : undefined}
      data-tip={tip}
    >
      {badge.current && <Check className="og-graph-ref__icon" aria-label="Checked out" />}
      {badge.pinned && <Pin className="og-graph-ref__icon og-graph-ref__where" aria-label="Pinned to left" />}
      {badge.kind === 'tag' && <Tag className="og-graph-ref__icon" aria-hidden />}
      <span className="og-graph-ref__text">{badge.name}</span>
      {/* Commits the branch has that its upstream lacks, and the other way round. */}
      {badge.tracking && track && (
        <span className="og-graph-ref__track" data-testid="ref-track" aria-label={trackTip(badge.tracking)}>
          {track}
        </span>
      )}
      {/* Where the branch is: in a linked worktree, on this computer, on a remote, or both. */}
      {badge.kind === 'local' &&
        (badge.worktree ? (
          <FolderTree className="og-graph-ref__icon og-graph-ref__where" aria-label={`Worktree: ${badge.worktree}`} />
        ) : (
          <Laptop className="og-graph-ref__icon og-graph-ref__where" aria-label="Local" />
        ))}
      {remotes.length > 0 && <Cloud className="og-graph-ref__icon og-graph-ref__where" aria-label={`Also ${remotes.join(', ')}`} data-testid="ref-remote" />}
      {badge.kind === 'remote' && <Cloud className="og-graph-ref__icon og-graph-ref__where" aria-label="Remote" />}
      {badge.pullRequest && (() => {
        const pr = badge.pullRequest
        const tone = pullRequestTone({ state: pr.state ?? 'open', draft: Boolean(pr.draft) })
        const Icon = tone === 'merged' ? GitMerge : tone === 'draft' ? GitPullRequestDraft : GitPullRequest
        const checkTone =
          (pr.state ?? 'open') === 'open'
            ? pr.checks === 'SUCCESS'
              ? 'success'
              : pr.checks === 'FAILURE'
                ? 'failure'
                : pr.checks === 'PENDING'
                  ? 'pending'
                  : null
            : null
        return (
          <span
            className={cx('og-graph-ref__pr', `og-graph-ref__pr--${tone}`)}
            role="button"
            aria-label={`Pull request #${pr.number}`}
            data-pull-request={pr.number}
            data-pr-state={tone}
            data-tip={pullRequestTip(pr)}
            onDoubleClick={(event) => event.stopPropagation()}
          >
            <Icon className="og-graph-ref__icon" aria-hidden />
            {checkTone && <span className={cx('og-graph-ref__pr-dot', `og-graph-ref__pr-dot--${checkTone}`)} aria-hidden />}
          </span>
        )
      })()}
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
  /** Whether to draw the line connecting the labels to the commit node. */
  showConnector?: boolean
  /** The label under a drag, when the drag is over this row. */
  dropBranch?: string | null
  /** Keeps the "+N" overflow list expanded during drag-over when pointer capture suppresses :hover. */
  overflowOpen?: boolean
}

/**
 * A row's labels in the branch and tag column, joined to the commit's node by a line in its colour.
 * Labels that do not fit are folded into a "+N", which lists them when hovered. Listed there, they
 * work like any other label: they can be dragged, dropped on and right-clicked.
 */
export function RefCell({ badges, available, width, color, showConnector = true, dropBranch = null, overflowOpen = false }: RefCellProps) {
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
          <span className={cx('og-graph-row__more', overflowOpen && 'og-graph-row__more--open')}>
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
      {showConnector && <span className="og-graph-row__connector" aria-hidden />}
    </span>
  )
}
