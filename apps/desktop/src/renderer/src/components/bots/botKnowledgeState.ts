/**
 * Pure navigation and reconciliation helpers for the Bots Knowledge panel
 * (list, rendered skill detail view, and full-height skill editor).
 */
import type { BotKnowledgeItem } from '@shared/bots'

export type KnowledgeViewMode =
  | { view: 'list' }
  | { view: 'detail'; skillId: number }
  | { view: 'edit'; skillId: number | null; returnTo: 'list' | 'detail' }

export function initialKnowledgeViewMode(): KnowledgeViewMode {
  return { view: 'list' }
}

export function openSkillDetail(skillId: number): KnowledgeViewMode {
  return { view: 'detail', skillId }
}

export function openNewSkillEditor(): KnowledgeViewMode {
  return { view: 'edit', skillId: null, returnTo: 'list' }
}

export function openEditSkillEditor(skillId: number, from: 'list' | 'detail'): KnowledgeViewMode {
  return { view: 'edit', skillId, returnTo: from }
}

export function knowledgeModeAfterCancel(mode: KnowledgeViewMode): KnowledgeViewMode {
  if (mode.view === 'edit' && mode.returnTo === 'detail' && mode.skillId !== null) {
    return { view: 'detail', skillId: mode.skillId }
  }
  return { view: 'list' }
}

export function knowledgeModeAfterSave(mode: KnowledgeViewMode, savedSkillId: number): KnowledgeViewMode {
  if (mode.view === 'edit' && mode.skillId !== null) {
    return { view: 'detail', skillId: savedSkillId }
  }
  return { view: 'list' }
}

export function findActiveSkill(
  mode: KnowledgeViewMode,
  items: readonly BotKnowledgeItem[],
): BotKnowledgeItem | null {
  if (mode.view === 'list' || mode.skillId === null) return null
  return items.find((item) => item.id === mode.skillId && item.kind === 'skill') ?? null
}

/**
 * Prevents stale detail or edit views when a skill is removed externally or after
 * a confirmed deletion. While knowledge is still loading, leaves the mode intact.
 */
export function reconcileKnowledgeViewMode(
  mode: KnowledgeViewMode,
  items: readonly BotKnowledgeItem[],
  loaded: boolean,
): KnowledgeViewMode {
  if (!loaded || mode.view === 'list') return mode
  if (mode.view === 'edit' && mode.skillId === null) return mode
  const exists = items.some((item) => item.id === mode.skillId && item.kind === 'skill')
  return exists ? mode : { view: 'list' }
}
