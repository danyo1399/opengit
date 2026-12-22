import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { panelSideToTooltipSide, positionSidePreview, sidePreviewMaxWidth } from '../src/renderer/src/ui/SidePreview'
import { parseTooltipPills, positionTooltip, serializeTooltipPills, shouldHandleTooltipScroll, sideTooltipMaxWidth, TooltipContent } from '../src/renderer/src/ui/Tooltip'
import { resolveDiffHeaderPath } from '../src/renderer/src/util/diff'
import { remoteUrlTooltip } from '../src/renderer/src/util/refs'
import { workflowRunTooltip } from '../src/renderer/src/util/workflowRuns'
import type { WorkflowRun } from '../src/shared/types'

describe('serializeTooltipPills and parseTooltipPills', () => {
  it('returns undefined for empty or whitespace-only pill arrays', () => {
    expect(serializeTooltipPills([])).toBeUndefined()
    expect(serializeTooltipPills(['', '   ', '\t\n'])).toBeUndefined()
  })

  it('trims values, omits blank entries, and round-trips special characters', () => {
    const raw = serializeTooltipPills(['  bug  ', '', 'a, b', 'needs "triage"', 'area/ui', 'line1\nline2', '   '])
    expect(raw).toBeDefined()
    expect(parseTooltipPills(raw ?? null)).toEqual(['bug', 'a, b', 'needs "triage"', 'area/ui', 'line1\nline2'])
  })

  it('returns an empty list for missing, malformed, or non-array inputs', () => {
    expect(parseTooltipPills(null)).toEqual([])
    expect(parseTooltipPills('')).toEqual([])
    expect(parseTooltipPills('{not valid json')).toEqual([])
    expect(parseTooltipPills('{}')).toEqual([])
    expect(parseTooltipPills('123')).toEqual([])
    expect(parseTooltipPills(JSON.stringify(['bug', 42, null, '  ', 'docs']))).toEqual(['bug', 'docs'])
  })
})

describe('TooltipContent', () => {
  it('renders text only without pill markup when pills are omitted or empty', () => {
    const html = renderToStaticMarkup(createElement(TooltipContent, { text: 'Issue title' }))
    expect(html).toContain('<div class="og-tooltip__text">Issue title</div>')
    expect(html).not.toContain('og-tooltip__pills')
    expect(html).not.toContain('og-tooltip__pill')

    const emptyPillsHtml = renderToStaticMarkup(createElement(TooltipContent, { text: 'Issue title', pills: [] }))
    expect(emptyPillsHtml).toContain('<div class="og-tooltip__text">Issue title</div>')
    expect(emptyPillsHtml).not.toContain('og-tooltip__pills')
  })

  it('renders text and one pill element per label when both are provided', () => {
    const html = renderToStaticMarkup(createElement(TooltipContent, { text: 'Issue title', pills: ['bug', 'enhancement'] }))
    expect(html).toContain('<div class="og-tooltip__text">Issue title</div>')
    expect(html).toContain('class="og-tooltip__pills"')
    expect(html).toContain('<span class="og-badge og-tooltip__pill">bug</span>')
    expect(html).toContain('<span class="og-badge og-tooltip__pill">enhancement</span>')
  })

  it('renders pills only without text markup when text is empty', () => {
    const html = renderToStaticMarkup(createElement(TooltipContent, { text: '', pills: ['priority', 'ux'] }))
    expect(html).not.toContain('og-tooltip__text')
    expect(html).toContain('class="og-tooltip__pills"')
    expect(html).toContain('<span class="og-badge og-tooltip__pill">priority</span>')
    expect(html).toContain('<span class="og-badge og-tooltip__pill">ux</span>')
  })
})

describe('positionTooltip', () => {
  it('centers above the anchor when there is room on all sides', () => {
    expect(
      positionTooltip(
        { x: 500, top: 200, bottom: 224 },
        { width: 100, height: 26 },
        { width: 1000, height: 800 },
      ),
    ).toEqual({
      left: 450,
      top: 166,
      above: true,
    })
  })

  it('clamps inside the right viewport edge with an 8px margin for right-edge anchors', () => {
    expect(
      positionTooltip(
        { x: 980, top: 100, bottom: 124 },
        { width: 80, height: 26 },
        { width: 1000, height: 800 },
      ),
    ).toEqual({
      left: 912,
      top: 66,
      above: true,
    })
  })

  it('clamps inside the left viewport edge with an 8px margin for left-edge anchors', () => {
    expect(
      positionTooltip(
        { x: 16, top: 100, bottom: 124 },
        { width: 80, height: 26 },
        { width: 1000, height: 800 },
      ),
    ).toEqual({
      left: 8,
      top: 66,
      above: true,
    })
  })

  it('flips below the anchor when there is not enough space above', () => {
    expect(
      positionTooltip(
        { x: 500, top: 20, bottom: 44 },
        { width: 100, height: 26 },
        { width: 1000, height: 800 },
      ),
    ).toEqual({
      left: 450,
      top: 52,
      above: false,
    })
  })

  it('clamps vertically within the viewport when neither above nor below fits completely', () => {
    expect(
      positionTooltip(
        { x: 500, top: 20, bottom: 790 },
        { width: 100, height: 40 },
        { width: 1000, height: 800 },
      ),
    ).toEqual({
      left: 450,
      top: 752,
      above: false,
    })
  })

  it('never produces a negative left when tooltip width exceeds viewport width minus margins', () => {
    expect(
      positionTooltip(
        { x: 200, top: 200, bottom: 224 },
        { width: 420, height: 26 },
        { width: 400, height: 800 },
      ),
    ).toEqual({
      left: 8,
      top: 166,
      above: true,
    })
  })

  it('places side="left" tooltips to the left of the anchor and vertically centered', () => {
    expect(
      positionTooltip(
        { x: 800, left: 700, right: 980, top: 200, bottom: 228, side: 'left' },
        { width: 220, height: 26 },
        { width: 1000, height: 800 },
      ),
    ).toEqual({
      left: 472,
      top: 201,
      above: false,
      side: 'left',
      arrowTop: 13,
    })
  })

  it('clamps tall side tooltips vertically within the viewport while keeping arrowTop aimed at the anchor center', () => {
    expect(
      positionTooltip(
        { x: 800, left: 700, right: 980, top: 6, bottom: 34, side: 'left' },
        { width: 220, height: 60 },
        { width: 1000, height: 800 },
      ),
    ).toEqual({
      left: 472,
      top: 8,
      above: false,
      side: 'left',
      arrowTop: 12,
    })

    expect(
      positionTooltip(
        { x: 800, left: 700, right: 980, top: 766, bottom: 794, side: 'left' },
        { width: 220, height: 60 },
        { width: 1000, height: 800 },
      ),
    ).toEqual({
      left: 472,
      top: 732,
      above: false,
      side: 'left',
      arrowTop: 48,
    })
  })

  it('flips side="left" to the right when left lacks space and right fits', () => {
    expect(
      positionTooltip(
        { x: 140, left: 40, right: 240, top: 200, bottom: 228, side: 'left' },
        { width: 200, height: 26 },
        { width: 1000, height: 800 },
      ),
    ).toEqual({
      left: 248,
      top: 201,
      above: false,
      side: 'right',
      arrowTop: 13,
    })
  })

  it('places side="right" tooltips to the right and flips left when right lacks space', () => {
    expect(
      positionTooltip(
        { x: 140, left: 40, right: 240, top: 200, bottom: 228, side: 'right' },
        { width: 200, height: 26 },
        { width: 1000, height: 800 },
      ),
    ).toEqual({
      left: 248,
      top: 201,
      above: false,
      side: 'right',
      arrowTop: 13,
    })

    expect(
      positionTooltip(
        { x: 880, left: 780, right: 980, top: 200, bottom: 228, side: 'right' },
        { width: 200, height: 26 },
        { width: 1000, height: 800 },
      ),
    ).toEqual({
      left: 572,
      top: 201,
      above: false,
      side: 'left',
      arrowTop: 13,
    })
  })

  it('falls back to above/below placement when neither left nor right fits', () => {
    expect(
      positionTooltip(
        { x: 500, left: 100, right: 900, top: 200, bottom: 228, side: 'left' },
        { width: 200, height: 26 },
        { width: 1000, height: 800 },
      ),
    ).toEqual({
      left: 400,
      top: 166,
      above: true,
    })
  })

  it('aligns top edge with anchor.top when verticalAlign="start" is set on side tooltips', () => {
    expect(
      positionTooltip(
        { x: 140, left: 20, right: 260, top: 200, bottom: 228, side: 'right', verticalAlign: 'start' },
        { width: 200, height: 80 },
        { width: 1000, height: 800 },
      ),
    ).toEqual({
      left: 268,
      top: 200,
      above: false,
      side: 'right',
      arrowTop: 14,
    })

    expect(
      positionTooltip(
        { x: 860, left: 740, right: 980, top: 200, bottom: 228, side: 'left', verticalAlign: 'start' },
        { width: 200, height: 80 },
        { width: 1000, height: 800 },
      ),
    ).toEqual({
      left: 532,
      top: 200,
      above: false,
      side: 'left',
      arrowTop: 14,
    })
  })

  it('clamps verticalAlign="start" side tooltips near viewport edges while keeping arrowTop aimed at anchor center', () => {
    expect(
      positionTooltip(
        { x: 140, left: 20, right: 260, top: 750, bottom: 778, side: 'right', verticalAlign: 'start' },
        { width: 200, height: 80 },
        { width: 1000, height: 800 },
      ),
    ).toEqual({
      left: 268,
      top: 712,
      above: false,
      side: 'right',
      arrowTop: 52,
    })

    expect(
      positionTooltip(
        { x: 140, left: 20, right: 260, top: 2, bottom: 30, side: 'right', verticalAlign: 'start' },
        { width: 200, height: 80 },
        { width: 1000, height: 800 },
      ),
    ).toEqual({
      left: 268,
      top: 8,
      above: false,
      side: 'right',
      arrowTop: 8,
    })
  })
})

describe('SidePreview placement', () => {
  it('maps panel side to the opposite opening direction', () => {
    expect(panelSideToTooltipSide('left')).toBe('right')
    expect(panelSideToTooltipSide('right')).toBe('left')
  })

  it('places side="left" previews at anchorRect.right + gap with right-start vertical alignment', () => {
    expect(
      positionSidePreview(
        'left',
        { left: 16, right: 260, top: 210, bottom: 236 },
        { width: 220, height: 64 },
        { width: 1200, height: 800 },
      ),
    ).toEqual({
      left: 268,
      top: 210,
      above: false,
      side: 'right',
      arrowTop: 13,
    })
  })

  it('places side="right" previews at anchorRect.left - width - gap with left-start vertical alignment', () => {
    expect(
      positionSidePreview(
        'right',
        { left: 940, right: 1184, top: 210, bottom: 236 },
        { width: 220, height: 64 },
        { width: 1200, height: 800 },
      ),
    ).toEqual({
      left: 712,
      top: 210,
      above: false,
      side: 'left',
      arrowTop: 13,
    })
  })

  it('wraps wide left-panel previews within available right-side width in narrow windows', () => {
    const anchor = { left: 16, right: 260, top: 210, bottom: 236 }
    // Viewport width 500 -> available right is 500 - 8 - (260 + 8) = 224 (>= 160), available left is 0.
    expect(sidePreviewMaxWidth('left', anchor, 400, 500)).toBe(224)
    expect(
      positionSidePreview('left', anchor, { width: 224, height: 90 }, { width: 500, height: 800 }),
    ).toEqual({
      left: 268,
      top: 210,
      above: false,
      side: 'right',
      arrowTop: 13,
    })
  })

  it('flips to the opposite side when the preferred side lacks room and the opposite side fits', () => {
    expect(
      positionSidePreview(
        'left',
        { left: 300, right: 540, top: 210, bottom: 236 },
        { width: 200, height: 64 },
        { width: 700, height: 800 },
      ),
    ).toEqual({
      left: 92,
      top: 210,
      above: false,
      side: 'left',
      arrowTop: 13,
    })
  })

  it('falls back to above/below clamped within the viewport when neither side fits', () => {
    expect(
      positionSidePreview(
        'left',
        { left: 80, right: 320, top: 210, bottom: 236 },
        { width: 200, height: 64 },
        { width: 400, height: 800 },
      ),
    ).toEqual({
      left: 100,
      top: 138,
      above: true,
    })
  })

  it('respects a custom gap in both max-width calculation and positioning', () => {
    const anchor = { left: 16, right: 260, top: 210, bottom: 236 }
    expect(sidePreviewMaxWidth('left', anchor, 400, 500, 12)).toBe(220)
    expect(
      positionSidePreview('left', anchor, { width: 200, height: 64 }, { width: 1200, height: 800 }, 12),
    ).toEqual({
      left: 272,
      top: 210,
      above: false,
      side: 'right',
      arrowTop: 13,
    })
  })
})

describe('sideTooltipMaxWidth', () => {
  it('returns undefined when no side preference is given', () => {
    expect(sideTooltipMaxWidth({ x: 800, left: 700, right: 980, top: 200, bottom: 228 }, 400, 1000)).toBeUndefined()
  })

  it('returns undefined when the natural width already fits on at least one side', () => {
    expect(
      sideTooltipMaxWidth({ x: 800, left: 700, right: 980, top: 200, bottom: 228, side: 'left' }, 400, 1000),
    ).toBeUndefined()
  })

  it('returns the wider available side width when natural width exceeds both sides and >= 160px', () => {
    expect(
      sideTooltipMaxWidth({ x: 550, left: 300, right: 800, top: 200, bottom: 228, side: 'left' }, 420, 1000),
    ).toBe(284)
  })

  it('returns undefined when neither side has at least 160px available', () => {
    expect(
      sideTooltipMaxWidth({ x: 500, left: 100, right: 900, top: 200, bottom: 228, side: 'left' }, 200, 1000),
    ).toBeUndefined()
  })
})

describe('resolveDiffHeaderPath', () => {
  it('returns no path or tooltip when no file path is shown in the header', () => {
    expect(resolveDiffHeaderPath({})).toEqual({})
    expect(resolveDiffHeaderPath({ file: { path: 'src/a.ts', oldPath: 'src/a.ts' } })).toEqual({})
  })

  it('uses the requested path before the diff finishes loading', () => {
    expect(resolveDiffHeaderPath({ path: 'packages/app/src/index.ts' })).toEqual({
      displayPath: 'packages/app/src/index.ts',
      renamedFrom: undefined,
      tip: 'packages/app/src/index.ts',
    })
  })

  it('uses the loaded file path when not renamed', () => {
    expect(
      resolveDiffHeaderPath({
        path: 'packages/app/src/index.ts',
        file: { path: 'packages/app/src/index.ts', oldPath: 'packages/app/src/index.ts' },
      }),
    ).toEqual({
      displayPath: 'packages/app/src/index.ts',
      renamedFrom: undefined,
      tip: 'packages/app/src/index.ts',
    })
  })

  it('formats renamed paths as old → new before and after the diff loads', () => {
    expect(
      resolveDiffHeaderPath({
        path: 'notes/guide.md',
        oldPath: 'docs/features.md',
      }),
    ).toEqual({
      displayPath: 'notes/guide.md',
      renamedFrom: 'docs/features.md',
      tip: 'docs/features.md → notes/guide.md',
    })

    expect(
      resolveDiffHeaderPath({
        path: 'notes/guide.md',
        oldPath: 'docs/old.md',
        file: { path: 'notes/guide.md', oldPath: 'docs/features.md' },
      }),
    ).toEqual({
      displayPath: 'notes/guide.md',
      renamedFrom: 'docs/features.md',
      tip: 'docs/features.md → notes/guide.md',
    })
  })

  it('omits renamedFrom when oldPath equals path', () => {
    expect(
      resolveDiffHeaderPath({
        path: 'src/index.ts',
        oldPath: 'src/index.ts',
      }),
    ).toEqual({
      displayPath: 'src/index.ts',
      renamedFrom: undefined,
      tip: 'src/index.ts',
    })
  })
})

describe('shouldHandleTooltipScroll', () => {
  it('ignores scrolls on containers that do not enclose a connected tooltip anchor', () => {
    const anchor = { isConnected: true }
    const unrelatedScroller = { contains: () => false }
    expect(shouldHandleTooltipScroll(unrelatedScroller, anchor)).toBe(false)
  })

  it('handles scrolls on enclosing containers or when anchor is absent or disconnected', () => {
    const anchor = { isConnected: true }
    const enclosingScroller = { contains: (node: unknown) => node === anchor }
    expect(shouldHandleTooltipScroll(enclosingScroller, anchor)).toBe(true)
    expect(shouldHandleTooltipScroll({ contains: () => false }, null)).toBe(true)
    expect(shouldHandleTooltipScroll({ contains: () => false }, { isConnected: false })).toBe(true)
  })
})

describe('workflowRunTooltip', () => {
  const now = Date.parse('2026-12-20T18:00:00Z')
  const baseRun: WorkflowRun = {
    id: 218,
    runNumber: 218,
    attempt: 1,
    name: 'CI',
    title: 'feat(commit): add smart amend hint, commit message checks, and diff TODO scan',
    status: 'completed',
    conclusion: 'success',
    event: 'push',
    branch: 'develop',
    sha: 'e353be21234567890abcdef1234567890abcdef1',
    actor: 'danyo1399',
    actorAvatarUrl: '',
    startedAt: now - (4 * 60 + 3 * 60 + 13) * 1000,
    createdAt: now - 8 * 60 * 1000,
    updatedAt: now - 4 * 60 * 1000,
    url: 'https://github.com/octocat/demo/actions/runs/218',
  }

  it('formats title, summary with duration and relative time, and git details on three lines', () => {
    expect(workflowRunTooltip(baseRun, now)).toBe(
      [
        'feat(commit): add smart amend hint, commit message checks, and diff TODO scan',
        'CI #218 · Succeeded (3m 13s) · 4 minutes ago',
        'develop · e353be2 · Push · by danyo1399',
      ].join('\n'),
    )
  })

  it('falls back to workflow name and computes live duration for in-progress runs', () => {
    expect(
      workflowRunTooltip(
        {
          ...baseRun,
          title: '',
          status: 'in_progress',
          conclusion: null,
          actor: '',
          startedAt: now - 95 * 1000,
          updatedAt: now - 60 * 1000,
        },
        now,
      ),
    ).toBe(['CI', 'CI #218 · In progress (1m 35s) · 1 minute ago', 'develop · e353be2 · Push'].join('\n'))
  })

  it('omits missing optional metadata cleanly for queued runs', () => {
    expect(
      workflowRunTooltip(
        {
          ...baseRun,
          runNumber: 0,
          status: 'queued',
          conclusion: null,
          event: 'workflow_dispatch',
          branch: '',
          sha: '',
          actor: '',
          startedAt: 0,
          createdAt: now - 2 * 60 * 1000,
          updatedAt: 0,
        },
        now,
      ),
    ).toBe(
      [
        'feat(commit): add smart amend hint, commit message checks, and diff TODO scan',
        'CI · Queued · 2 minutes ago',
        'Manual',
      ].join('\n'),
    )
  })
})

describe('remoteUrlTooltip', () => {
  it('returns the trimmed fetch URL for HTTPS, SSH, and local remotes', () => {
    expect(remoteUrlTooltip({ fetchUrl: 'https://github.com/octocat/demo.git' })).toBe('https://github.com/octocat/demo.git')
    expect(remoteUrlTooltip({ fetchUrl: '  git@github.com:octocat/demo.git  ' })).toBe('git@github.com:octocat/demo.git')
    expect(remoteUrlTooltip({ fetchUrl: '/tmp/local-bare.git' })).toBe('/tmp/local-bare.git')
  })

  it('returns a single URL without duplication when fetch and push URLs match', () => {
    expect(
      remoteUrlTooltip({
        fetchUrl: 'https://github.com/octocat/demo.git',
        pushUrl: '  https://github.com/octocat/demo.git  ',
      }),
    ).toBe('https://github.com/octocat/demo.git')
  })

  it('labels both fetch and push URLs on separate lines when they differ', () => {
    expect(
      remoteUrlTooltip({
        fetchUrl: 'https://github.com/upstream/demo.git',
        pushUrl: 'git@github.com:octocat/demo.git',
      }),
    ).toBe('Fetch: https://github.com/upstream/demo.git\nPush: git@github.com:octocat/demo.git')
  })

  it('falls back to pushUrl when fetchUrl is absent or blank', () => {
    expect(remoteUrlTooltip({ pushUrl: '  git@github.com:octocat/demo.git ' })).toBe('git@github.com:octocat/demo.git')
    expect(remoteUrlTooltip({ fetchUrl: '   ', pushUrl: 'git@github.com:octocat/demo.git' })).toBe('git@github.com:octocat/demo.git')
  })

  it('returns undefined when neither URL is configured or both are blank', () => {
    expect(remoteUrlTooltip({})).toBeUndefined()
    expect(remoteUrlTooltip({ fetchUrl: '', pushUrl: '   ' })).toBeUndefined()
  })
})
