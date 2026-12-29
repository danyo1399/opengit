import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { BotKnowledgeItem } from '../src/shared/bots'
import {
  findActiveSkill,
  initialKnowledgeViewMode,
  knowledgeModeAfterCancel,
  knowledgeModeAfterSave,
  openEditSkillEditor,
  openNewSkillEditor,
  openSkillDetail,
  reconcileKnowledgeViewMode,
} from '../src/renderer/src/components/bots/botKnowledgeState'

function makeItem(overrides: Partial<BotKnowledgeItem> & Pick<BotKnowledgeItem, 'id' | 'kind'>): BotKnowledgeItem {
  return {
    botId: 'bot-abc1234567',
    name: overrides.kind === 'skill' ? `skill-${overrides.id}` : null,
    description: overrides.kind === 'skill' ? `Description ${overrides.id}` : null,
    content: overrides.kind === 'skill' ? '# Heading\n\nInstructions' : `Rule ${overrides.id}`,
    sourceMessageId: null,
    createdAt: 1_000,
    updatedAt: 1_000,
    lastUsedAt: 1_000,
    ...overrides,
  }
}

describe('BotKnowledgeView navigation state', () => {
  const rule = makeItem({ id: 1, kind: 'rule' })
  const skill = makeItem({ id: 2, kind: 'skill', name: 'release-checklist' })
  const items: BotKnowledgeItem[] = [rule, skill]

  it('starts in list mode and opens skill detail / editor modes cleanly', () => {
    expect(initialKnowledgeViewMode()).toEqual({ view: 'list' })
    expect(openSkillDetail(2)).toEqual({ view: 'detail', skillId: 2 })
    expect(openNewSkillEditor()).toEqual({ view: 'edit', skillId: null, returnTo: 'list' })
    expect(openEditSkillEditor(2, 'list')).toEqual({ view: 'edit', skillId: 2, returnTo: 'list' })
    expect(openEditSkillEditor(2, 'detail')).toEqual({ view: 'edit', skillId: 2, returnTo: 'detail' })
  })

  it('returns to rendered detail after saving an edit, and to list after creating a new skill', () => {
    expect(knowledgeModeAfterSave(openEditSkillEditor(2, 'detail'), 2)).toEqual({ view: 'detail', skillId: 2 })
    expect(knowledgeModeAfterSave(openEditSkillEditor(2, 'list'), 2)).toEqual({ view: 'detail', skillId: 2 })
    expect(knowledgeModeAfterSave(openNewSkillEditor(), 99)).toEqual({ view: 'list' })
  })

  it('returns to the originating view when cancelling edits', () => {
    expect(knowledgeModeAfterCancel(openEditSkillEditor(2, 'detail'))).toEqual({ view: 'detail', skillId: 2 })
    expect(knowledgeModeAfterCancel(openEditSkillEditor(2, 'list'))).toEqual({ view: 'list' })
    expect(knowledgeModeAfterCancel(openNewSkillEditor())).toEqual({ view: 'list' })
  })

  it('resolves only skill items and never matches rules', () => {
    expect(findActiveSkill(openSkillDetail(2), items)).toEqual(skill)
    expect(findActiveSkill(openSkillDetail(1), items)).toBeNull()
    expect(findActiveSkill(openNewSkillEditor(), items)).toBeNull()
    expect(findActiveSkill(initialKnowledgeViewMode(), items)).toBeNull()
  })

  it('reconciles away stale detail or edit views after removal while preserving renamed skills and loading state', () => {
    // Still loading: do not prematurely eject.
    expect(reconcileKnowledgeViewMode(openSkillDetail(2), [], false)).toEqual({ view: 'detail', skillId: 2 })

    // Skill renamed in place (same ID): stay on detail view.
    const renamed = makeItem({ id: 2, kind: 'skill', name: 'release-checklist-v2' })
    expect(reconcileKnowledgeViewMode(openSkillDetail(2), [rule, renamed], true)).toEqual({
      view: 'detail',
      skillId: 2,
    })

    // Skill removed: return to list from both detail and edit.
    expect(reconcileKnowledgeViewMode(openSkillDetail(2), [rule], true)).toEqual({ view: 'list' })
    expect(reconcileKnowledgeViewMode(openEditSkillEditor(2, 'detail'), [rule], true)).toEqual({ view: 'list' })

    // New skill editor stays open even when other items change.
    expect(reconcileKnowledgeViewMode(openNewSkillEditor(), [rule], true)).toEqual(openNewSkillEditor())
  })
})

describe('Skill detail and full-height editor layout contracts', () => {
  const botsCss = readFileSync(
    join(import.meta.dirname, '..', 'src', 'renderer', 'src', 'styles', 'bots.css'),
    'utf8',
  )
  const remoteWebCss = readFileSync(
    join(import.meta.dirname, '..', 'src', 'remote-web', 'src', 'styles.css'),
    'utf8',
  )
  const knowledgeTsx = readFileSync(
    join(import.meta.dirname, '..', 'src', 'renderer', 'src', 'components', 'bots', 'BotKnowledgeView.tsx'),
    'utf8',
  )
  const remoteKnowledgeTsx = readFileSync(
    join(import.meta.dirname, '..', 'src', 'remote-web', 'src', 'components', 'KnowledgeSubView.tsx'),
    'utf8',
  )
  const skillLibraryTsx = readFileSync(
    join(import.meta.dirname, '..', 'src', 'renderer', 'src', 'components', 'bots', 'SkillLibraryView.tsx'),
    'utf8',
  )
  const remoteSkillLibraryTsx = readFileSync(
    join(import.meta.dirname, '..', 'src', 'remote-web', 'src', 'components', 'SkillLibrarySubView.tsx'),
    'utf8',
  )

  function cssBlock(selector: string): string {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const matches = [...botsCss.matchAll(new RegExp(`^${escaped} \\{[^}]*\\}`, 'gm'))]
    expect(matches.length, `missing CSS rule for ${selector}`).toBeGreaterThan(0)
    return matches.map((m) => m[0]).join('\n')
  }

  it('gives the skill editor full-height flex participation with pinned footer and growing textarea', () => {
    const editorBodyWrap = cssBlock('.og-bots__knowledge-body--editor')
    expect(editorBodyWrap).toContain('overflow: hidden;')

    const editor = cssBlock('.og-bots__skill-editor')
    expect(editor).toContain('display: flex;')
    expect(editor).toContain('flex: 1;')
    expect(editor).toContain('min-height: 0;')

    const editorBody = cssBlock('.og-bots__skill-editor-body')
    expect(editorBody).toContain('flex: 1;')
    expect(editorBody).toContain('min-height: 0;')
    expect(editorBody).toContain('overflow-y: auto;')

    const growField = cssBlock('.og-bots__skill-field--grow')
    expect(growField).toMatch(/flex:\s*1\b/)
    expect(growField).toContain('min-height:')

    const textarea = cssBlock('.og-bots__skill-textarea')
    expect(textarea).toMatch(/flex:\s*1\b/)
    expect(textarea).toContain('height: 100%;')
    expect(textarea).toContain('min-height:')

    const footer = cssBlock('.og-bots__skill-editor-footer')
    expect(footer).toContain('flex: none;')

    // Instructions textarea must not carry a fixed rows={8} cap.
    expect(knowledgeTsx).not.toMatch(/rows=\{8\}/)
  })

  it('gives skill rows interactive hover and focus-visible affordances', () => {
    const hover = cssBlock('.og-bots__knowledge-item--skill:hover')
    expect(hover).toContain('background: var(--bg-hover);')
    const triggerFocus = cssBlock('.og-bots__knowledge-item-trigger:focus-visible')
    expect(triggerFocus).toContain('outline: 2px solid var(--accent);')
  })

  it('overrides .og-bots__skill-att-list scroll cap cleanly in the skill detail view', () => {
    const baseIdx = botsCss.indexOf('.og-bots__skill-att-list {')
    const detailSelector = '.og-bots__skill-att-list.og-bots__skill-detail-att-list'
    const detailIdx = botsCss.indexOf(`${detailSelector} {`)
    expect(baseIdx).toBeGreaterThan(-1)
    expect(detailIdx).toBeGreaterThan(baseIdx)

    const detailList = cssBlock(detailSelector)
    expect(detailList).toContain('max-height: none;')
    expect(detailList).toContain('margin-top: 0;')
    expect(detailList).toContain('overflow-y: visible;')
  })

  it('uses shared 1,000-char description validation, live counter, and legacy over-limit warnings in all Desktop and Remote Web Knowledge and Skill Library editors without hardcoded 200 or silent maxLength clipping', () => {
    for (const [source, countTestId, warnTestId] of [
      [knowledgeTsx, 'bot-skill-description-count', 'bot-skill-description-warning'],
      [remoteKnowledgeTsx, 'bot-skill-description-count', 'bot-skill-description-warning'],
      [skillLibraryTsx, 'skill-library-description-count', 'skill-library-description-warning'],
      [remoteSkillLibraryTsx, 'skill-library-description-count', 'skill-library-description-warning'],
    ] as const) {
      expect(source).toContain('BOT_SKILL_DESCRIPTION_MAX_CHARS')
      expect(source).toContain('validateSkillDescription')
      expect(source).toContain('normalizeSkillDescription')
      expect(source).toContain(`data-testid="${countTestId}"`)
      expect(source).toContain(`data-testid="${warnTestId}"`)
      expect(source).not.toContain('maxLength={1024}')
      expect(source).not.toContain('maxLength={1000}')
      expect(source).not.toContain('maxLength={200}')
      expect(source).not.toMatch(/\/ 200\b|≤200|200-char|200 characters/)
    }

    // Invalid input border overrides must appear after base and focus rules in both stylesheets.
    const desktopFocusIdx = botsCss.indexOf('.og-bots__skill-input:focus')
    const desktopInvalidIdx = botsCss.indexOf('.og-bots__skill-input--invalid')
    expect(desktopFocusIdx).toBeGreaterThan(-1)
    expect(desktopInvalidIdx).toBeGreaterThan(desktopFocusIdx)

    const remoteBaseIdx = remoteWebCss.indexOf('.rw-input,\n')
    const remoteInvalidIdx = remoteWebCss.indexOf('.rw-input--invalid')
    expect(remoteBaseIdx).toBeGreaterThan(-1)
    expect(remoteInvalidIdx).toBeGreaterThan(remoteBaseIdx)
  })

  it('distinguishes script attachments with runtime badges and script hints in Desktop and Remote Web Knowledge views', () => {
    expect(knowledgeTsx).toContain('detectSkillScriptRuntime')
    expect(knowledgeTsx).toContain('data-testid="bot-skill-detail-script-badge"')
    expect(knowledgeTsx).toContain('data-testid="bot-skill-script-hint"')
    expect(knowledgeTsx).toContain('run_skill_script')
    expect(remoteKnowledgeTsx).toContain('detectSkillScriptRuntime')
    expect(remoteKnowledgeTsx).toContain('data-testid="bot-skill-script-hint"')
    expect(botsCss).toContain('.og-bots__skill-script-badge')
  })
})
