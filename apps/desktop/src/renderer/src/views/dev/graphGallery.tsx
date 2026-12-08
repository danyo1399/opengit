import { useMemo, useState } from 'react'
import { BRANCH_PALETTE, assignBranchColors, layoutGraph, type Commit, type Identity, type Sha } from '@opengit/core'
import { DEFAULT_GRAPH_LAYOUT, type GraphLayoutPreset } from '@shared/settings'
import { CommitGraph, graphHeaderMenuItems } from '@renderer/components/graph/CommitGraph'
import type { DragSource, DragTarget, RefBadge } from '@renderer/components/graph/graphTypes'
import { useUi } from '@renderer/state/uiStore'
import { Button } from '@renderer/ui/Button'
import './graphGallery.css'

const DAY = 86_400_000
/** Fixed so that the relative dates, and so the screenshots, never change. */
const NOW = Date.UTC(2026, 10, 26, 9)
const AUTHORS: Record<string, Identity> = {
  ada: { name: 'Ada Lovelace', email: 'ada@example.com' },
  grace: { name: 'Grace Hopper', email: 'grace@example.com' },
  linus: { name: 'Linus Torvalds', email: 'linus@example.com' },
  mary: { name: 'Mary Jackson', email: 'mary@example.com' },
}

function commit(
  sha: Sha,
  daysAgo: number,
  author: string,
  summary: string,
  parents: readonly Sha[] = [],
  body = '',
): Commit {
  const date = NOW - daysAgo * DAY
  const identity = AUTHORS[author]
  return {
    sha,
    parents: [...parents],
    author: identity,
    authorDate: date,
    committer: identity,
    commitDate: date,
    message: body ? `${summary}\n\n${body}` : summary,
    summary,
    body,
  }
}

/**
 * A made-up repository: main with three feature branches (merged, in progress
 * and abandoned), an octopus merge, tags, a stash and a detached HEAD.
 * Display order is newest first, which puts every child before its parents.
 */
const HISTORY: readonly Commit[] = [
  // main
  commit('m01', 70, 'ada', 'Initial commit'),
  commit('m02', 69, 'ada', 'Add README and .gitignore', ['m01']),
  commit('m03', 67, 'ada', 'Add project scaffold', ['m02']),
  commit('m04', 66, 'linus', 'Set up the CI workflow', ['m03']),
  commit('m05', 65, 'grace', 'Add license and contributing guide', ['m04']),
  commit('m06', 63, 'ada', 'Implement settings parsing', ['m05']),
  commit('m07', 62, 'linus', 'Handle missing config file', ['m06']),
  commit('m08', 60, 'ada', 'Add settings panel UI', ['m07']),
  commit('m09', 59.5, 'ada', 'Validate settings on load', ['m08']),
  commit('m10', 58, 'ada', 'Fix crash on empty config', ['m09']),
  commit('m11', 56, 'grace', 'Improve error messages', ['m10']),
  commit('m12', 54, 'linus', 'Log where each setting comes from', ['m11']),
  commit('m13', 52, 'ada', 'Refactor settings panel', ['m12']),
  commit('m14', 50, 'grace', 'Add settings export', ['m13']),
  commit('m15', 48.5, 'grace', 'Add settings import', ['m14']),
  commit('mm1', 46, 'ada', "Merge branch 'feature/merged'", ['m15', 'f04']),
  commit('m16', 44, 'grace', 'Polish release notes', ['mm1']),
  commit('oo1', 42, 'ada', "Merge branches 'docs' and 'chore/deps'", ['m16', 'd02', 'c01']),
  commit('m17', 40, 'ada', 'Prepare 1.0 release', ['oo1']),
  commit('m18', 39, 'grace', 'Fix typo in release notes', ['m17']),
  commit('m19', 38, 'ada', 'Clarify the upgrade instructions', ['m18']),
  commit('m20', 24, 'linus', 'Bump Electron to 45', ['m19']),

  // feature/merged, merged into main at mm1
  commit('f01', 57.5, 'mary', 'Add column sorting to the file list', ['m10']),
  commit('f02', 55.5, 'mary', 'Persist the chosen sort order', ['f01']),
  commit('f03', 53, 'mary', 'Sort the diff file tree the same way', ['f02']),
  commit('f04', 47.5, 'mary', 'Cover sorting with tests', ['f03']),

  // experiment/abandoned, never merged
  commit('x01', 51.5, 'linus', 'Scratch: try a layout engine that assigns lanes without walking the whole history', ['m13']),
  commit('x02', 49, 'linus', 'Sketch lane assignment', ['x01']),
  commit('x03', 36, 'linus', 'WIP: broken refactor', ['x02']),

  // a detached HEAD, checked out from the abandoned branch
  commit('h01', 34, 'linus', 'Debug a memory leak in the diff viewer', ['x03']),

  // docs and chore/deps, both merged by the octopus merge
  commit('d01', 47, 'grace', 'Document every configuration option', ['m14']),
  commit('d02', 44.5, 'grace', 'Add examples for each option', ['d01']),
  commit('c01', 43, 'linus', 'Bump dependencies', ['m16']),

  // feature/search, the current branch
  commit('s01', 23, 'mary', 'Add the search panel', ['m20']),
  commit('s02', 21, 'mary', 'Extract the filter pipeline', ['s01']),
  commit('s03', 19, 'mary', 'Add a search box to the toolbar', ['s02']),
  commit('s04', 16, 'mary', 'Add a search index builder', ['s03']),
  commit(
    's05',
    9,
    'mary',
    'Wire up fuzzy matching',
    ['s04'],
    'Matching is now forgiving about typos and word order.\n\nScores are computed per word and combined with a penalty for gaps, so "grph laout" finds "graph layout".',
  ),
  commit('s06', 0.5, 'mary', 'Highlight matches in the results', ['s05']),
  commit('s07', 0.2, 'mary', 'Add recent searches', ['s06']),
].sort((a, b) => b.authorDate - a.authorDate)

/** A long, regular history with a three-commit branch merged every 50 commits. */
function longHistory(size: number): Commit[] {
  const sha = (index: number) => `c${String(index).padStart(5, '0')}`
  const commits: Commit[] = []
  for (let i = 0; i < size; i++) {
    const author = Object.keys(AUTHORS)[i % 4]
    const age = 365 - i / 100
    if (i % 50 === 30) {
      const side = [0, 1, 2].map((k) => `b${String(i).padStart(5, '0')}-${k}`)
      commits.push(commit(sha(i), age, author, `Merge side branch into module ${i}`, [sha(i - 1), side[2]]))
      // Dated just below the merge, so that the three commits read as a block.
      for (const [k, entry] of side.entries()) {
        commits.push(
          commit(entry, age + (3 - k) * 0.002, 'mary', `Side change ${k + 1} for module ${i}`, k === 0 ? [sha(i - 15)] : [side[k - 1]]),
        )
      }
    } else {
      commits.push(
        commit(sha(i), age, author, `Update module ${String.fromCharCode(97 + (i % 26))}${(i % 97) + 1}`, i === 0 ? [] : [sha(i - 1)]),
      )
    }
  }
  return commits.sort((a, b) => b.authorDate - a.authorDate)
}

/** Every line that needs a colour of its own: the branches, and the detached HEAD. */
const COLORS = assignBranchColors(['main', 'feature/search', 'feature/merged', 'experiment/abandoned', 'docs', 'chore/deps', 'HEAD'])
/** Branch tips: the layout takes the colour of a line from its tip. */
const TIPS: Record<Sha, string> = {
  s07: 'feature/search',
  m20: 'main',
  x03: 'experiment/abandoned',
  f04: 'feature/merged',
  d02: 'docs',
  c01: 'chore/deps',
  h01: 'HEAD',
}
const PREFERRED = Object.fromEntries(Object.entries(TIPS).map(([sha, name]) => [sha, COLORS[name]]))

function label(name: string, kind: RefBadge['kind'], color = 0, current = false): RefBadge {
  return { name, kind, color, current }
}

const REFS = new Map<Sha, readonly RefBadge[]>([
  ['s07', [label('feature/search', 'local', COLORS['feature/search'], true)]],
  // Rebased locally but not pushed again: off its upstream both ways.
  ['x03', [{ ...label('experiment/abandoned', 'local', COLORS['experiment/abandoned']), tracking: { upstream: 'origin/experiment/abandoned', ahead: 3, behind: 1 } }]],
  ['m20', [{ ...label('main', 'local', COLORS.main), remotes: ['origin/main'] }, label('origin/HEAD', 'head'), label('release/1.1', 'remote'), label('v1.1.0-rc.1', 'tag')]],
  ['h01', [label('HEAD', 'head')]],
  ['s05', [label('stash@{0}', 'stash')]],
  ['m17', [label('v1.0.0', 'tag')]],
  ['m06', [label('v0.1.0', 'tag')]],
])

const LONG_SIZE = 5000
const LONG_HISTORY = longHistory(LONG_SIZE)
const LONG_TIP = LONG_HISTORY[0]
const LONG_REFS = new Map<Sha, readonly RefBadge[]>()
LONG_REFS.set(LONG_TIP.sha, [label('main', 'local', COLORS.main), label('origin/main', 'remote')])
for (let i = 500; i < LONG_SIZE; i += 500) {
  LONG_REFS.set(`c${String(i).padStart(5, '0')}`, [label(`v${i / 500}.0`, 'tag')])
}

function formatDate(commit: Commit): string {
  const hours = Math.round((NOW - commit.authorDate) / 3_600_000)
  if (hours < 1) return 'just now'
  if (hours < 48) return `${hours} hours ago`
  const days = Math.round(hours / 24)
  return days < 60 ? `${days} days ago` : `${Math.round(days / 7)} weeks ago`
}

function describe(drag: DragSource | DragTarget): string {
  return drag.kind === 'commit' ? `commit ${drag.sha}` : `branch ${drag.name} on ${drag.sha}`
}

/** The commit graph with fixture data, for eyeballing and screenshots. */
export function GraphGallery() {
  const [long, setLong] = useState(false)
  const [selected, setSelected] = useState<readonly Sha[]>(['m20'])
  const [columns, setColumns] = useState<GraphLayoutPreset>(DEFAULT_GRAPH_LAYOUT)
  const [event, setEvent] = useState('nothing yet')
  /** How many times the graph asked for more history, to show it asks once per gesture. */
  const [loads, setLoads] = useState(0)
  const commits = long ? LONG_HISTORY : HISTORY
  const layout = useMemo(() => layoutGraph(commits, long ? { [LONG_TIP.sha]: COLORS.main } : PREFERRED), [commits, long])
  const refsBySha = useMemo(() => {
    const base = long ? LONG_REFS : REFS
    const rowBySha = new Map(layout.rows.map((row) => [row.sha, row]))
    const mapped = new Map<Sha, readonly RefBadge[]>()
    for (const [sha, badges] of base) {
      const row = rowBySha.get(sha)
      mapped.set(
        sha,
        badges.map((badge) =>
          badge.kind === 'stash' || !row
            ? badge
            : { ...badge, color: row.lane % BRANCH_PALETTE.length, tip: row.tip },
        ),
      )
    }
    return mapped
  }, [layout, long])
  const primary = selected.length > 0 ? commits.find((entry) => entry.sha === selected[0]) : undefined

  return (
    <div data-testid="gallery-ready" className="og-graph-gallery">
      <header className="og-graph-gallery__bar">
        <span className="og-graph-gallery__title">Commit graph</span>
        <span className="og-graph-gallery__note">
          {commits.length.toLocaleString()} commits, {layout.laneCount} lanes
        </span>
        <span className="og-graph-gallery__spacer" />
        <Button
          size="sm"
          onClick={() => {
            setLong(!long)
            setSelected([long ? HISTORY[0].sha : LONG_TIP.sha])
          }}
        >
          {long ? 'Small history' : '5,000 commits'}
        </Button>
        <Button
          size="sm"
          className="og-graph-gallery__toggle"
          aria-pressed={columns.compactGraph}
          onClick={() => setColumns((current) => ({ ...current, compactGraph: !current.compactGraph }))}
        >
          Compact
        </Button>
        <Button
          size="sm"
          className="og-graph-gallery__toggle"
          aria-pressed={columns.showDate}
          onClick={() => setColumns((current) => ({ ...current, showDate: !current.showDate }))}
        >
          Date
        </Button>
      </header>
      <div className="og-graph-gallery__stage">
        <CommitGraph
          commits={commits}
          layout={layout}
          refsBySha={refsBySha}
          wip={{ label: 'feature/search', color: layout.rows[0].lane % BRANCH_PALETTE.length, lane: layout.rows[0].lane, changes: { modified: 2, added: 1, deleted: 1, conflicted: 0 } }}
          selected={selected}
          showRefs={columns.showRefs}
          showGraph={columns.showGraph}
          showMessage={columns.showMessage}
          showAuthor={columns.showAuthor}
          showDate={columns.showDate}
          showSha={columns.showSha}
          compact={columns.compactGraph}
          formatDate={formatDate}
          onSelect={(shas) => setSelected(shas)}
          onSelectWip={() => setEvent('wip selected')}
          onContextHeader={(at, { resetRefsWidth }) =>
            useUi.getState().openMenu({
              x: at.clientX,
              y: at.clientY,
              items: graphHeaderMenuItems(columns, {
                onChange: (patch) => setColumns((current) => ({ ...current, ...patch })),
                resetRefsWidth,
              }),
            })
          }
          onContext={(sha, at) => setEvent(`context ${sha ?? 'none'} at ${Math.round(at.clientX)}, ${Math.round(at.clientY)}`)}
          onContextBranch={(name, sha) => setEvent(`branch context ${name} on ${sha}`)}
          onDoubleClickBranch={(name, sha) => setEvent(`branch double-click ${name} on ${sha}`)}
          onDrop={(source, target) => setEvent(`drop ${describe(source)} onto ${describe(target)}`)}
          onLoadMore={() => {
            setEvent(`load more #${loads + 1}`)
            setLoads(loads + 1)
          }}
        />
      </div>
      <footer className="og-graph-gallery__status">
        <span data-testid="gallery-selection">{selected.join(', ') || 'nothing selected'}</span>
        {primary && <span className="og-graph-gallery__note">primary: {primary.summary}</span>}
        <span className="og-graph-gallery__spacer" />
        <span data-testid="gallery-event">{event}</span>
      </footer>
    </div>
  )
}
