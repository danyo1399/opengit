import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { BRANCH_PALETTE, BRANCH_PALETTE_DARK } from '@opengit/core'
import { describe, expect, it } from 'vitest'
import { colourOf } from '@renderer/components/graph/graphDraw'
import { RefCell, RefLabel } from '@renderer/components/graph/graphRefLabel'
import type { RefBadge } from '@renderer/components/graph/graphTypes'
import { DEFAULT_SETTINGS, mergeSettings } from '../src/shared/settings'

function renderBadge(badge: RefBadge): string {
  return renderToStaticMarkup(createElement(RefLabel, { badge }))
}

describe('RefLabel lane shades', () => {
  it('sets primary and dark branch custom properties for local, remote, tag, and head badges', () => {
    for (const kind of ['local', 'remote', 'tag', 'head'] as const) {
      const html = renderBadge({ name: `ref-${kind}`, color: 3, kind, tip: true })
      expect(html).toContain('--og-ref-color:var(--branch-3)')
      expect(html).toContain('--og-ref-color-dark:var(--branch-3-dark)')
      expect(html).not.toContain('og-graph-ref--follower')
    }
  })

  it('adds og-graph-ref--follower only when tip is false', () => {
    const tipTrue = renderBadge({ name: 'feat', color: 1, kind: 'local', tip: true })
    const tipUndefined = renderBadge({ name: 'feat', color: 1, kind: 'local' })
    const follower = renderBadge({ name: 'main', color: 1, kind: 'local', tip: false })

    expect(tipTrue).not.toContain('og-graph-ref--follower')
    expect(tipUndefined).not.toContain('og-graph-ref--follower')
    expect(follower).toContain('og-graph-ref--follower')
    expect(follower).toContain('--og-ref-color:var(--branch-1)')
    expect(follower).toContain('--og-ref-color-dark:var(--branch-1-dark)')
  })

  it('never marks the checked-out current branch as a follower', () => {
    const html = renderBadge({ name: 'main', color: 0, kind: 'local', current: true, tip: false })
    expect(html).toContain('og-graph-ref--current')
    expect(html).not.toContain('og-graph-ref--follower')
  })

  it('styles tags with the lane branch colour rather than --warning, and follows tip/follower shade', () => {
    const tipTag = renderBadge({ name: 'v2.0.0', color: 2, kind: 'tag', tip: true })
    const followerTag = renderBadge({ name: 'v1.0.0', color: 2, kind: 'tag', tip: false })

    expect(tipTag).toContain('og-graph-ref--tag')
    expect(tipTag).toContain('--og-ref-color:var(--branch-2)')
    expect(tipTag).toContain('--og-ref-color-dark:var(--branch-2-dark)')
    expect(tipTag).not.toContain('--warning')
    expect(tipTag).not.toContain('og-graph-ref--follower')

    expect(followerTag).toContain('og-graph-ref--tag')
    expect(followerTag).toContain('og-graph-ref--follower')
    expect(followerTag).toContain('--og-ref-color:var(--branch-2)')
  })

  it('keeps stashes free of inline lane colours and follower shading', () => {
    const html = renderBadge({ name: 'stash@{0}', color: 8, kind: 'stash', tip: false })
    expect(html).toContain('og-graph-ref--stash')
    expect(html).not.toContain('--og-ref-color')
    expect(html).not.toContain('og-graph-ref--follower')
  })
})

describe('colourOf', () => {
  it('returns the primary palette colour for tips and the darker variant for followers', () => {
    for (let i = 0; i < BRANCH_PALETTE.length; i++) {
      expect(colourOf(i)).toBe(BRANCH_PALETTE[i])
      expect(colourOf(i, true)).toBe(BRANCH_PALETTE[i])
      expect(colourOf(i, false)).toBe(BRANCH_PALETTE_DARK[i])
    }
  })
})

describe('colorByLane setting', () => {
  it('defaults to true and can be toggled off', () => {
    expect(DEFAULT_SETTINGS.graph.colorByLane).toBe(true)
    const updated = mergeSettings(DEFAULT_SETTINGS, { graph: { colorByLane: false } })
    expect(updated.graph.colorByLane).toBe(false)
    expect(updated.graph.showTags).toBe(DEFAULT_SETTINGS.graph.showTags)
  })
})

describe('CommitGraph.css ref shade rules', () => {
  const css = readFileSync(join(import.meta.dirname, '..', 'src', 'renderer', 'src', 'components', 'graph', 'CommitGraph.css'), 'utf8')

  it('drops the tag --warning override, keeps stash --accent, and orders current after follower', () => {
    expect(css).not.toMatch(/\.og-graph-ref--tag\s*\{[^}]*--warning/)
    expect(css).toMatch(/\.og-graph-ref--stash\s*\{[^}]*--og-ref-color:\s*var\(--accent\)/)
    expect(css).toContain('var(--og-ref-color-dark)')

    const darkFollower = css.indexOf('.og-graph-ref--local.og-graph-ref--follower')
    const darkCurrent = css.indexOf('.og-graph-ref.og-graph-ref--current')
    expect(darkFollower).toBeGreaterThan(-1)
    expect(darkCurrent).toBeGreaterThan(darkFollower)

    const lightFollower = css.indexOf("[data-theme='light'] .og-graph-ref--local.og-graph-ref--follower")
    const lightCurrent = css.indexOf("[data-theme='light'] .og-graph-ref.og-graph-ref--current")
    expect(lightFollower).toBeGreaterThan(-1)
    expect(lightCurrent).toBeGreaterThan(lightFollower)
  })

  it('mirrors :hover rules on .og-graph-row__more--open for drag-over expansion', () => {
    expect(css).toContain('.og-graph-row__more--open > .og-graph-ref--more')
    expect(css).toContain('.og-graph-row__more--open > .og-graph-row__overflow')
  })
})

describe('RefCell overflowOpen', () => {
  const badges: RefBadge[] = [
    { name: 'main', color: 0, kind: 'local' },
    { name: 'release/1.1', color: 0, kind: 'remote' },
    { name: 'v1.1.0-rc.1', color: 0, kind: 'tag' },
  ]

  it('adds og-graph-row__more--open only when overflowOpen is true', () => {
    const closedDefault = renderToStaticMarkup(createElement(RefCell, { badges, available: 80, width: 120, color: 0 }))
    const closedExplicit = renderToStaticMarkup(createElement(RefCell, { badges, available: 80, width: 120, color: 0, overflowOpen: false }))
    const open = renderToStaticMarkup(createElement(RefCell, { badges, available: 80, width: 120, color: 0, overflowOpen: true }))

    expect(closedDefault).toContain('og-graph-row__more')
    expect(closedDefault).not.toContain('og-graph-row__more--open')
    expect(closedExplicit).not.toContain('og-graph-row__more--open')
    expect(open).toContain('og-graph-row__more og-graph-row__more--open')
  })
})
