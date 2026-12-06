/** Fixture data for the merge tool in the development gallery. */
import { useEffect, useState } from 'react'
import type { AiConflictProposal } from '@shared/types'
import { setHighlightTheme } from '@renderer/components/diff/highlight'
import { MergeTool } from '@renderer/components/merge/MergeTool'
import type { MergeToolProps } from '@renderer/components/merge/mergeTypes'

const PATH = 'src/app/merge/mergeService.ts'
const LABELS = { ours: 'main', theirs: 'feature/merge-tool' }

/**
 * The same function merged two ways. `main` and `feature/merge-tool` each
 * changed the conflict check, added a line after the write, and changed the
 * label line; `result` is what git leaves in the working tree.
 */
const BASE = `import { describeConflicts } from './conflictParser'
import { writeResolved } from './writer'

export async function resolveFile(path: string, merged: string): Promise<void> {
  const conflicts = describeConflicts(merged).length
  if (conflicts > 0) {
    throw new Error(path + ' still has conflicts: ' + conflicts)
  }
  await writeResolved(path, merged)
}

function sideLabel(side: 'ours' | 'theirs'): string {
  return side === 'ours' ? 'Current' : 'Incoming'
}
`

const OURS = `import { ConflictError } from './errors'
import { describeConflicts } from './conflictParser'
import { writeResolved } from './writer'

export async function resolveFile(path: string, merged: string): Promise<void> {
  const conflicts = describeConflicts(merged).length
  if (conflicts > 0) {
    throw new ConflictError(path, conflicts)
  }
  await writeResolved(path, merged)
  log.debug('resolved', path)
}

function sideLabel(side: 'ours' | 'theirs'): string {
  return side === 'ours' ? 'Current change' : 'Incoming change'
}
`

const THEIRS = `import { describeConflicts } from './conflictParser'
import { writeResolved } from './writer'

export async function resolveFile(path: string, merged: string): Promise<void> {
  const conflicts = describeConflicts(merged).length
  if (conflicts !== 0) {
    throw new Error('Unresolved conflicts in ' + path)
  }
  await writeResolved(path, merged)
  stats.increment('files.resolved')
  stats.record(path)
}

function sideLabel(side: 'ours' | 'theirs'): string {
  return side === 'ours' ? 'HEAD' : 'Merged'
}
`

const RESULT = `import { ConflictError } from './errors'
import { describeConflicts } from './conflictParser'
import { writeResolved } from './writer'

export async function resolveFile(path: string, merged: string): Promise<void> {
  const conflicts = describeConflicts(merged).length
<<<<<<< main
  if (conflicts > 0) {
    throw new ConflictError(path, conflicts)
||||||| merged common ancestors
  if (conflicts > 0) {
    throw new Error(path + ' still has conflicts: ' + conflicts)
=======
  if (conflicts !== 0) {
    throw new Error('Unresolved conflicts in ' + path)
>>>>>>> feature/merge-tool
  }
  await writeResolved(path, merged)
<<<<<<< main
  log.debug('resolved', path)
=======
  stats.increment('files.resolved')
  stats.record(path)
>>>>>>> feature/merge-tool
}

function sideLabel(side: 'ours' | 'theirs'): string {
<<<<<<< main
  return side === 'ours' ? 'Current change' : 'Incoming change'
=======
  return side === 'ours' ? 'HEAD' : 'Merged'
>>>>>>> feature/merge-tool
}
`

const RESOLVER = 'export async function resolveFile(path: string, merged: string): Promise<void> {'

/** The same file with some 1500 lines of helpers above the conflicts. */
function withHelpers(content: string): string {
  const helpers = Array.from({ length: 375 }, (_, i) =>
    ['// Borrowed from the layout engine.', `function scale${i}(value: number): number {`, `  return value * ${i} + 1`, '}', ''].join('\n'),
  ).join('\n')
  return content.replace(RESOLVER, `${helpers}${RESOLVER}`)
}

/** A stand-in for an image blob: a coloured card naming the version. */
function swatch(color: string, label: string): string {
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200" viewBox="0 0 320 200">' +
    `<rect width="320" height="200" fill="${color}"/>` +
    '<circle cx="160" cy="86" r="40" fill="rgba(255,255,255,0.25)"/>' +
    '<text x="160" y="166" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="16" fill="#ffffff">' +
    `${label}</text></svg>`
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`
}

const IMAGE_BASE = 'a1b2c3d'
const IMAGE_OURS = 'b2c3d4e'
const IMAGE_THEIRS = 'c3d4e5f'
const SWATCHES: Record<string, string> = {
  [IMAGE_BASE]: swatch('#57ab5a', 'Base'),
  [IMAGE_OURS]: swatch('#3d9bf5', 'Ours'),
  [IMAGE_THEIRS]: swatch('#e8b64c', 'Theirs'),
}

function lopsidedFixture(): { base: string; ours: string; theirs: string; result: string } {
  const prefix = Array.from({ length: 40 }, (_, i) => `const shared${i} = ${i}`).join('\n')
  const longOurs =
    "import { addTerminal, checkout, createBranch, openInEditor, openInTerminal, pull, push, startAgentSession, stashApply, stashDrop, stashSave, openProposal } from '@renderer/state/actions/github'"
  const longTheirs =
    "import { addTerminal, checkout, createBranch, openInEditor, openInTerminal, pull, push, startAgentSession, stashApply, stashDrop, stashSave, terminalCommand } from '@renderer/state/actions'"
  const oursBlock = [longOurs, ...Array.from({ length: 299 }, (_, i) => `const oursOnly${i} = ${i}`)].join('\n')
  const theirsBlock = [longTheirs, 'const theirsOnly1 = 1'].join('\n')
  return {
    base: `${prefix}\n`,
    ours: `${prefix}\n${oursBlock}\n`,
    theirs: `${prefix}\n${theirsBlock}\n`,
    result: `${prefix}\n<<<<<<< ${LABELS.ours}\n${oursBlock}\n=======\n${theirsBlock}\n>>>>>>> ${LABELS.theirs}\n`,
  }
}

const AI_OURS = `import { renderCard } from './renderCard'

export function AgentSection({
  attentionCollapsed,
  attentionUnpinned,
  settledCollapsed,
  settledUnpinned,
  setSettledCollapsed,
  orderedUnpinned,
}: Props) {
  return (
    <section>
      {!attentionCollapsed && attentionUnpinned.map(renderCard)}
      {settledUnpinned.length > 0 && (
        <>
          <button
            type="button"
            className="og-agents__group-header og-agents__group-header--settled"
            aria-expanded={!settledCollapsed}
            data-testid="agents-settled-group"
            onClick={() => setSettledCollapsed(!settledCollapsed)}
          >
            <span>Settled ({settledUnpinned.length})</span>
          </button>
          {!settledCollapsed && settledUnpinned.map(renderCard)}
        </>
      )}
      {orderedUnpinned.map(renderCard)}
    </section>
  )
}
`

const AI_THEIRS = `export function AgentSection({
  attentionCollapsed,
  attentionUnpinned,
  shown,
  store,
  worktrees,
  branches,
}: Props) {
  return (
    <section>
      {!attentionCollapsed && attentionUnpinned.map((checkout) => (
        <WorktreeCard
          key={checkout.path}
          canFindInGraph={resolveWorktreeSha({ worktrees, branches }, checkout) !== ''}
          onFindInGraph={() => void findWorktreeInCommitGraph(store, checkout)}
          onOpen={() => void useApp.getState().openRepo(checkout.path)}
          onOpenTerminal={() => openInTerminal(targetPathOf(checkout))}
        />
      ))}
    </section>
  )
}
`

const AI_RESULT = `import { renderCard } from './renderCard'

export function AgentSection({
<<<<<<< main
  attentionCollapsed,
  attentionUnpinned,
  settledCollapsed,
  settledUnpinned,
  setSettledCollapsed,
  orderedUnpinned,
=======
  attentionCollapsed,
  attentionUnpinned,
  shown,
  store,
  worktrees,
  branches,
>>>>>>> feature/find-commit-graph
}: Props) {
  return (
    <section>
<<<<<<< main
      {!attentionCollapsed && attentionUnpinned.map(renderCard)}
      {settledUnpinned.length > 0 && (
        <>
          <button
            type="button"
            className="og-agents__group-header og-agents__group-header--settled"
            aria-expanded={!settledCollapsed}
            data-testid="agents-settled-group"
            onClick={() => setSettledCollapsed(!settledCollapsed)}
          >
            <span>Settled ({settledUnpinned.length})</span>
          </button>
          {!settledCollapsed && settledUnpinned.map(renderCard)}
        </>
      )}
      {orderedUnpinned.map(renderCard)}
=======
      {!attentionCollapsed && attentionUnpinned.map((checkout) => (
        <WorktreeCard
          key={checkout.path}
          canFindInGraph={resolveWorktreeSha({ worktrees, branches }, checkout) !== ''}
          onFindInGraph={() => void findWorktreeInCommitGraph(store, checkout)}
          onOpen={() => void useApp.getState().openRepo(checkout.path)}
          onOpenTerminal={() => openInTerminal(targetPathOf(checkout))}
        />
      ))}
>>>>>>> feature/find-commit-graph
    </section>
  )
}
`

const AI_PROPOSAL: AiConflictProposal = {
  summary: "Kept HEAD's pinned/smart-group card rendering, since the incoming 'Find in commit graph' props belong in renderCard.",
  resolvedText: AI_OURS,
  hunks: [
    {
      index: 0,
      confidence: 'high',
      explanation: 'Keep the refactored smart-group props needed by renderCard and drop the obsolete inline list props.',
      lines: [
        '  attentionCollapsed,',
        '  attentionUnpinned,',
        '  settledCollapsed,',
        '  settledUnpinned,',
        '  setSettledCollapsed,',
        '  orderedUnpinned,',
      ],
    },
    {
      index: 1,
      confidence: 'medium',
      explanation:
        'Both sides rewrite the same card-list region: HEAD refactored the inline map into renderCard with collapsible attention/settled groups, while incoming added graph navigation props handled by renderCard.',
      lines: [
        '      {!attentionCollapsed && attentionUnpinned.map(renderCard)}',
        '      {settledUnpinned.length > 0 && (',
        '        <>',
        '          <button',
        '            type="button"',
        '            className="og-agents__group-header og-agents__group-header--settled"',
        '            aria-expanded={!settledCollapsed}',
        '            data-testid="agents-settled-group"',
        '            onClick={() => setSettledCollapsed(!settledCollapsed)}',
        '          >',
        '            <span>Settled ({settledUnpinned.length})</span>',
        '          </button>',
        '          {!settledCollapsed && settledUnpinned.map(renderCard)}',
        '        </>',
        '      )}',
        '      {orderedUnpinned.map(renderCard)}',
      ],
    },
  ],
}

type Fixture = 'text' | 'long' | 'lopsided' | 'deletions' | 'ai' | 'image' | 'binary'
const FIXTURES: Fixture[] = ['text', 'long', 'lopsided', 'deletions', 'ai', 'image', 'binary']

const DELETIONS_BASE = `export function MergeCodePane({ label, onScroll }: Props) {
  return (
    <div
      aria-label={label}
      onScroll={onScroll}
      onClick={onPick ? onPickLine : undefined}
    >
      <span>{label}</span>
      <span>ready</span>
    </div>
  )
}
`

const DELETIONS_OURS = `export function MergeCodePane({ label, onScroll }: Props) {
  return (
    <div
      aria-label={label}
      onScroll={onScroll}
      onClick={onPick ? onPickLine : undefined}
      onContextMenu={onContextMenu}
    >
    </div>
  )
}
`

const DELETIONS_THEIRS = `export function MergeCodePane({ label, onScroll }: Props) {
  return (
    <div
      aria-label={label}
      onScroll={onScroll}
    >
      <span>{label}</span>
      <span>done</span>
    </div>
  )
}
`

const DELETIONS_RESULT = `export function MergeCodePane({ label, onScroll }: Props) {
  return (
    <div
      aria-label={label}
      onScroll={onScroll}
<<<<<<< ${LABELS.ours}
      onClick={onPick ? onPickLine : undefined}
      onContextMenu={onContextMenu}
=======
>>>>>>> ${LABELS.theirs}
    >
<<<<<<< ${LABELS.ours}
=======
      <span>{label}</span>
      <span>done</span>
>>>>>>> ${LABELS.theirs}
    </div>
  )
}
`

function fixture(kind: Fixture): MergeToolProps {
  if (kind === 'image' || kind === 'binary') {
    const image = kind === 'image'
    return {
      path: image ? 'docs/screenshot.png' : 'assets/ui/font.bin',
      stages: { base: image ? 'base' : null, ours: 'ours', theirs: 'theirs', result: '', binary: true },
      labels: LABELS,
      images: {
        base: image ? IMAGE_BASE : null,
        ours: image ? IMAGE_OURS : 'ours',
        theirs: image ? IMAGE_THEIRS : 'theirs',
        load: async (blob) => SWATCHES[blob] ?? null,
      },
      onCancel: () => undefined,
      onSave: async () => undefined,
      onTakeSide: async () => undefined,
    }
  }
  if (kind === 'lopsided') {
    const data = lopsidedFixture()
    return {
      path: PATH,
      stages: { ...data, binary: false },
      labels: LABELS,
      images: { base: null, ours: null, theirs: null, load: async () => null },
      onCancel: () => undefined,
      onSave: async () => undefined,
    }
  }
  if (kind === 'deletions') {
    return {
      path: 'apps/desktop/src/renderer/src/components/merge/CodePane.tsx',
      stages: { base: DELETIONS_BASE, ours: DELETIONS_OURS, theirs: DELETIONS_THEIRS, result: DELETIONS_RESULT, binary: false },
      labels: LABELS,
      images: { base: null, ours: null, theirs: null, load: async () => null },
      onCancel: () => undefined,
      onSave: async () => undefined,
    }
  }
  if (kind === 'ai') {
    return {
      path: 'apps/desktop/src/renderer/src/panels/AgentSection.tsx',
      stages: { base: null, ours: AI_OURS, theirs: AI_THEIRS, result: AI_RESULT, binary: false },
      labels: { ours: 'main', theirs: 'feature/find-commit-graph' },
      images: { base: null, ours: null, theirs: null, load: async () => null },
      onCancel: () => undefined,
      onSave: async () => undefined,
    }
  }
  const pad = kind === 'long' ? withHelpers : (content: string) => content
  return {
    path: PATH,
    stages: { base: pad(BASE), ours: pad(OURS), theirs: pad(THEIRS), result: pad(RESULT), binary: false },
    labels: LABELS,
    images: { base: null, ours: null, theirs: null, load: async () => null },
    onCancel: () => undefined,
    onSave: async () => undefined,
  }
}

export function MergeGallery() {
  const [kind, setKind] = useState<Fixture>('text')
  const [aiProposal, setAiProposal] = useState<AiConflictProposal | null>(AI_PROPOSAL)

  const selectFixture = (name: Fixture) => {
    setKind(name)
    if (name === 'ai') setAiProposal(AI_PROPOSAL)
  }

  // The gallery has no settings store: follow the theme attribute by hand.
  useEffect(() => {
    const root = document.documentElement
    const follow = () => void setHighlightTheme(root.dataset.theme === 'light' ? 'light' : 'dark')
    follow()
    const observer = new MutationObserver(follow)
    observer.observe(root, { attributes: true, attributeFilter: ['data-theme'] })
    return () => observer.disconnect()
  }, [])

  const aiProps: Partial<MergeToolProps> =
    kind === 'ai'
      ? {
          aiProposal,
          onApplyAiHunk: (hunk) =>
            setAiProposal((prev) => {
              if (!prev) return null
              const remaining = prev.hunks.filter((h) => h.index !== hunk.index)
              return remaining.length > 0 ? { ...prev, hunks: remaining } : null
            }),
          onApplyAllAi: () => setAiProposal(null),
          onDismissAi: (slot) =>
            setAiProposal((prev) => {
              if (!prev || slot === undefined) return null
              const remaining = prev.hunks.filter((h) => h.index !== slot)
              return remaining.length > 0 ? { ...prev, hunks: remaining } : null
            }),
        }
      : {}

  return (
    <div data-testid="gallery-ready" style={{ display: 'flex', flex: 1, minHeight: 0, flexDirection: 'column' }}>
      <div style={{ display: 'flex', flex: 'none', justifyContent: 'flex-end', gap: 2, padding: '2px 8px' }} aria-label="Fixture">
        <span className="og-faint" style={{ fontSize: 10, marginRight: 6, alignSelf: 'center' }}>
          Fixture
        </span>
        {FIXTURES.map((name) => (
          <button
            key={name}
            type="button"
            className={`og-btn og-btn--sm ${name === kind ? 'og-btn--primary' : 'og-btn--ghost'}`}
            style={{ height: 20, fontSize: 10 }}
            onClick={() => selectFixture(name)}
          >
            {name}
          </button>
        ))}
      </div>
      <MergeTool key={kind} {...fixture(kind)} {...aiProps} />
    </div>
  )
}
