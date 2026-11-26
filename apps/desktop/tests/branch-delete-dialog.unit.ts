import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { branchDeleteBody } from '../src/renderer/src/ui/BranchCard'

describe('branchDeleteBody', () => {
  const sha = 'abcdef1234567890abcdef1234567890abcdef12'

  it('renders a success note for a merged local branch', () => {
    const html = renderToStaticMarkup(
      branchDeleteBody({
        kind: 'local',
        name: 'feature/done',
        sha,
        merged: true,
        unmergedCount: 0,
        currentName: 'main',
      }),
    )
    expect(html).toContain('og-dialog__note--success')
    expect(html).toContain('Fully merged into')
    expect(html).toContain('main')
    expect(html).toContain('Nothing will be lost.')
    expect(html).toContain('feature/done')
    expect(html).toContain('tip abcdef1')
    expect(html).toContain('>local<')
  })

  it('renders a danger note with the unmerged commit count', () => {
    const html = renderToStaticMarkup(
      branchDeleteBody({
        kind: 'local',
        name: 'feature/wip',
        sha,
        merged: false,
        unmergedCount: 3,
        currentName: 'main',
      }),
    )
    expect(html).toContain('og-dialog__note--danger')
    expect(html).not.toContain('og-dialog__note--success')
    expect(html).toContain('3 commits')
    expect(html).toContain('not merged into')
    expect(html).toContain('main')
  })

  it('keeps the danger warning when merged is false even if unmergedCount is undefined or 0', () => {
    for (const unmergedCount of [undefined, 0]) {
      const html = renderToStaticMarkup(
        branchDeleteBody({
          kind: 'local',
          name: 'feature/unknown',
          sha,
          merged: false,
          unmergedCount,
          currentName: 'main',
        }),
      )
      expect(html).toContain('og-dialog__note--danger')
      expect(html).not.toContain('og-dialog__note--success')
      expect(html).toContain('Commits of this branch are not merged')
    }
  })

  it('renders a danger note for a remote branch', () => {
    const html = renderToStaticMarkup(
      branchDeleteBody({
        kind: 'remote',
        name: 'feature/old',
        sha,
        remote: 'origin',
      }),
    )
    expect(html).toContain('og-dialog__note--danger')
    expect(html).toContain('>remote<')
    expect(html).toContain('on origin')
    expect(html).toContain('tip abcdef1')
    expect(html).toContain('This cannot be undone.')
  })
})
