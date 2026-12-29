/**
 * Pure navigation and reconciliation helpers for the Bots Knowledge panel
 * (list, rendered skill/memory detail views, and full-height skill/memory editors).
 */
import type { BotKnowledgeItem } from '@shared/bots'

export type KnowledgeViewMode =
  | { view: 'list' }
  | { view: 'detail'; skillId: number }
  | { view: 'edit'; skillId: number | null; returnTo: 'list' | 'detail' }
  | { view: 'memory-detail'; memoryId: number }
  | { view: 'memory-edit'; memoryId: number | null; returnTo: 'list' | 'memory-detail' }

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

export function openMemoryDetail(memoryId: number): KnowledgeViewMode {
  return { view: 'memory-detail', memoryId }
}

export function openNewMemoryEditor(): KnowledgeViewMode {
  return { view: 'memory-edit', memoryId: null, returnTo: 'list' }
}

export function openEditMemoryEditor(memoryId: number, from: 'list' | 'memory-detail'): KnowledgeViewMode {
  return { view: 'memory-edit', memoryId, returnTo: from }
}

export function knowledgeModeAfterCancel(mode: KnowledgeViewMode): KnowledgeViewMode {
  if (mode.view === 'edit' && mode.returnTo === 'detail' && mode.skillId !== null) {
    return { view: 'detail', skillId: mode.skillId }
  }
  if (mode.view === 'memory-edit' && mode.returnTo === 'memory-detail' && mode.memoryId !== null) {
    return { view: 'memory-detail', memoryId: mode.memoryId }
  }
  return { view: 'list' }
}

export function knowledgeModeAfterSave(mode: KnowledgeViewMode, savedId: number): KnowledgeViewMode {
  if (mode.view === 'edit' && mode.skillId !== null) {
    return { view: 'detail', skillId: savedId }
  }
  if (mode.view === 'memory-edit') {
    return { view: 'memory-detail', memoryId: savedId }
  }
  return { view: 'list' }
}

export function findActiveSkill(
  mode: KnowledgeViewMode,
  items: readonly BotKnowledgeItem[],
): BotKnowledgeItem | null {
  if ((mode.view !== 'detail' && mode.view !== 'edit') || mode.skillId === null) return null
  return items.find((item) => item.id === mode.skillId && item.kind === 'skill') ?? null
}

export function findActiveMemory(
  mode: KnowledgeViewMode,
  items: readonly BotKnowledgeItem[],
): BotKnowledgeItem | null {
  if ((mode.view !== 'memory-detail' && mode.view !== 'memory-edit') || mode.memoryId === null) return null
  return items.find((item) => item.id === mode.memoryId && item.kind === 'memory') ?? null
}

/**
 * Prevents stale detail or edit views when a skill or memory is removed externally
 * or after a confirmed deletion. While knowledge is still loading, leaves the mode intact.
 */
export function reconcileKnowledgeViewMode(
  mode: KnowledgeViewMode,
  items: readonly BotKnowledgeItem[],
  loaded: boolean,
): KnowledgeViewMode {
  if (!loaded || mode.view === 'list') return mode
  if (mode.view === 'edit' && mode.skillId === null) return mode
  if (mode.view === 'memory-edit' && mode.memoryId === null) return mode
  if (mode.view === 'detail' || mode.view === 'edit') {
    const exists = items.some((item) => item.id === mode.skillId && item.kind === 'skill')
    return exists ? mode : { view: 'list' }
  }
  const exists = items.some((item) => item.id === mode.memoryId && item.kind === 'memory')
  return exists ? mode : { view: 'list' }
}
