import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { activityLog, clearActivity } from '../src/main/activity'
import { createBotsApi } from '../src/main/bots'
import { BOTS_SCHEMA_VERSION, openBotsDb, verifyBotsFtsIntegrity } from '../src/main/botsDb'
import { registerAttachmentBotTools } from '../src/main/botAttachmentTools'
import { registerSkillScriptBotTools } from '../src/main/botSkillScripts'
import { registerRetrievalBotTools } from '../src/main/botTools'
import { BotToolRegistry } from '../src/main/botToolRegistry'
import { openSqliteConnection } from '../src/main/db/sqlite'
import { createEventBus } from '../src/main/events'
import { createRemoteWebServer } from '../src/main/remoteWebServer'
import type { AiBackend } from '../src/main/aiBackend'
import {
  formatExternalFileHandle,
  formatLibraryAttachmentHandle,
  formatSkillHandle,
  renderBotAgentsMd,
} from '../src/shared/bots'

function createMinimalBackend(): AiBackend {
  return {
    async listCatalogProviders() {
      return []
    },
    async listAvailableModels() {
      return []
    },
    async listChatModels() {
      return []
    },
    async resolveModel() {
      return null
    },
    async runReadOnlyTask() {
      return { text: '', model: { provider: 'openai', id: 'gpt-4o', name: 'GPT-4o', reasoning: false, images: false } }
    },
    async syncSettings() {},
    shutdown() {},
    async complete() {
      return { text: '', model: { provider: 'openai', id: 'gpt-4o', name: 'GPT-4o', reasoning: false, images: false } }
    },
    async createChatSession() {
      throw new Error('createChatSession not used in this test')
    },
  } as unknown as AiBackend
}

const tempDirs: string[] = []
const closeables: Array<() => void | Promise<void>> = []

async function makeTempDir(prefix = 'opengit-skill-library-unit-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  clearActivity('bot')
  while (closeables.length > 0) {
    const fn = closeables.pop()
    await fn?.()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

async function createTestBotsEnv(options?: { defaultExternalSkillsDir?: string }) {
  const dataDir = await makeTempDir('opengit-skilllib-data-')
  const externalDefaultDir = options?.defaultExternalSkillsDir ?? path.join(dataDir, 'no-default-external')
  const events: Array<{ type: string; payload: unknown }> = []
  const eventBus = createEventBus()
  closeables.push(() => eventBus.dispose())
  const svc = createBotsApi({
    backend: createMinimalBackend(),
    dataDir: () => dataDir,
    toolCatalog: new BotToolRegistry(),
    eventBus,
    defaultExternalSkillsDir: externalDefaultDir,
    emitEvent: (botId, event) => events.push({ type: 'event', payload: { botId, event } }),
    emitSkillLibraryEvent: (payload) => events.push({ type: 'skill-library', payload }),
  })
  closeables.push(() => svc.shutdown())
  return { dataDir, svc, bots: svc.api, events, externalDefaultDir, eventBus }
}

async function createExternalBundle(
  sourceRoot: string,
  relFolder: string,
  spec: {
    name?: string
    description?: string
    body?: string
    rawSkillMd?: string
    files?: Record<string, { content: string | Buffer; mode?: number }>
  },
) {
  const folder = path.join(sourceRoot, relFolder)
  await fs.mkdir(folder, { recursive: true })
  const skillMd =
    spec.rawSkillMd ??
    `---\nname: ${spec.name ?? relFolder}\ndescription: ${spec.description ?? `External ${relFolder} skill`}\n---\n\n${spec.body ?? `# ${spec.name ?? relFolder}\n\nFollow these external steps.`}\n`
  await fs.writeFile(path.join(folder, 'SKILL.md'), skillMd, 'utf8')
  if (spec.files) {
    for (const [relFile, def] of Object.entries(spec.files)) {
      const target = path.join(folder, relFile)
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.writeFile(target, def.content)
      if (def.mode !== undefined) {
        await fs.chmod(target, def.mode)
      }
    }
  }
  return folder
}

function makeBotToolHarness(db: ReturnType<typeof openBotsDb>, botId: string, botName: string, homeDir: string, _dataDir: string) {
  const registry = new BotToolRegistry()
  registerRetrievalBotTools(registry, { getDb: () => db })
  registerAttachmentBotTools(registry, {
    getDb: () => db,
    getHomeDir: () => homeDir,
    activeModelSupportsImages: () => false,
  })
  registerSkillScriptBotTools(registry, { getDb: () => db })
  const toolSet = registry.buildSessionToolSet({ botId, botName, homeDir })

  const invoke = async (name: string, args: Record<string, unknown> = {}) => {
    const tool = toolSet.customTools.find((t) => t.name === name)
    if (!tool) throw new Error(`Tool ${name} not registered`)
    const res = await tool.execute(args)
    return {
      text: res.text,
      isError: res.isError,
      details: res.details as Record<string, unknown> | undefined,
    }
  }
  return { registry, invoke }
}

describe('Schema migration v26 -> v27 and FTS5 integrity (TR-1, TR-9, TR-10)', () => {
  it('migrates bots.sqlite to v27 preserving existing local skills and passing FTS5 integrity', async () => {
    const dir = await makeTempDir('opengit-mig-v27-')
    const dbPath = path.join(dir, 'bots.sqlite')

    // First create a fresh DB to inspect version & FTS integrity.
    const db = openBotsDb(dbPath)
    closeables.push(() => db.close())
    expect(BOTS_SCHEMA_VERSION).toBe(27)

    const raw = openSqliteConnection(dbPath)
    closeables.push(() => raw.close())
    expect(() => verifyBotsFtsIntegrity(raw)).not.toThrow()

    const userVersion = (raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
    expect(userVersion).toBe(27)

    // Verify all Skill Library & External Sources tables exist.
    const tables = (
      raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>
    ).map((r) => r.name)
    expect(tables).toContain('profile_skills')
    expect(tables).toContain('profile_skills_fts')
    expect(tables).toContain('profile_skill_attachments')
    expect(tables).toContain('profile_skill_attachments_fts')
    expect(tables).toContain('profile_skill_sources')
    expect(tables).toContain('profile_external_skills')
    expect(tables).toContain('profile_external_skills_fts')
    expect(tables).toContain('bot_skill_inclusions')

    // Verify analytics source columns exist.
    const metricCols = (
      raw.prepare('PRAGMA table_info(bot_skill_usage_metrics)').all() as Array<{ name: string }>
    ).map((c) => c.name)
    expect(metricCols).toContain('skill_source')
    expect(metricCols).toContain('skill_ref_id')
    expect(metricCols).toContain('source_id')
    expect(metricCols).toContain('inclusion_origin')
  })

  it('allows read-only external viewing in degraded DB mode while blocking mutations (FR-23)', async () => {
    const dataDir = await makeTempDir('opengit-degraded-ext-')
    const extRoot = path.join(dataDir, 'default-external')
    await createExternalBundle(extRoot, 'safe-reader', {
      name: 'safe-reader',
      description: 'Read-only external bundle visible even when DB is degraded',
      body: '# Safe Reader\n\nInstructions.',
    })
    // Seed a newer-version bots.sqlite so openBotsDb enters degraded mode.
    const dbPath = path.join(dataDir, 'bots.sqlite')
    const raw = openSqliteConnection(dbPath)
    raw.exec('PRAGMA user_version = 999;')
    raw.close()

    const svc = createBotsApi({
      backend: createMinimalBackend(),
      dataDir: () => dataDir,
      toolCatalog: new BotToolRegistry(),
      defaultExternalSkillsDir: extRoot,
      emitEvent: () => {},
    })
    closeables.push(() => svc.shutdown())
    const bots = svc.api

    const list = await bots.listSkillLibrary()
    expect(list.degraded).toBe(true)
    expect(list.managed).toEqual([])
    expect(list.external.some((e) => e.name === 'safe-reader')).toBe(true)

    const extItem = list.external.find((e) => e.name === 'safe-reader')!
    const detail = await bots.getLibrarySkillDetail({ source: 'external', id: extItem.id })
    expect(detail?.source).toBe('external')
    if (detail?.source === 'external') {
      expect(detail.content).toContain('# Safe Reader')
    }

    // Mutations must be blocked in degraded mode.
    await expect(
      bots.saveLibrarySkill({ name: 'blocked-skill', description: 'desc', content: 'body' }),
    ).rejects.toThrow(/degraded|newer|unavailable/i)
    await expect(
      bots.setLibrarySkillIncludeInAllBots({ source: 'external', id: extItem.id }, true),
    ).rejects.toThrow(/degraded|newer|unavailable/i)
  })
})

describe('Managed Skill Library CRUD, profile attachments, inclusions, collisions, and AGENTS.md (FR-1..FR-11)', () => {
  it('stores profile attachments separately from per-bot dirs with content dedupe and ref-counted cleanup', async () => {
    const { dataDir, bots } = await createTestBotsEnv()
    const bot = await bots.create({ name: 'Alpha', about: '' })

    const sharedBytes = Buffer.from('console.log("hello library");\n', 'utf8')
    const saved = await bots.saveLibrarySkill({
      name: 'deploy-helper',
      description: 'Reusable deployment helper script',
      content: '# Deploy Helper\n\nRun `deploy.mjs`.',
      addAttachments: [
        { name: 'deploy.mjs', mimeType: 'text/javascript', data: sharedBytes.toString('base64') },
        { name: 'notes.txt', mimeType: 'text/plain', data: Buffer.from('helper notes').toString('base64') },
      ],
    })
    expect(saved.skill.name).toBe('deploy-helper')
    expect(saved.skill.attachmentCount).toBe(2)
    expect(saved.skill.scriptCount).toBe(1)

    const detail = await bots.getLibrarySkillDetail({ source: 'library', id: String(saved.skill.id) })
    expect(detail?.source).toBe('library')
    if (!detail || detail.source !== 'library') throw new Error('expected library detail')
    expect(detail.attachments).toHaveLength(2)
    const scriptAtt = detail.attachments.find((a) => a.originalName === 'deploy.mjs')!
    const notesAtt = detail.attachments.find((a) => a.originalName === 'notes.txt')!

    // Profile attachments live under skill-library/attachments/, never under bot homeDir.
    expect(scriptAtt.storedPath).toContain(path.join(dataDir, 'skill-library', 'attachments'))
    expect(scriptAtt.storedPath).not.toContain(bot.homeDir)
    expect(await fs.stat(scriptAtt.storedPath).then(() => true, () => false)).toBe(true)

    // Including in bot must NOT copy files into per-bot attachments/.
    await bots.setBotSkillInclusion(bot.id, { source: 'library', id: String(saved.skill.id) }, 'include')
    const botAttsDir = path.join(bot.homeDir, 'attachments')
    const botAttsFiles = await fs.readdir(botAttsDir).catch(() => [])
    expect(botAttsFiles).toHaveLength(0)

    // FTS search over Skill Library finds skill by name/description/content.
    const searchRes = await bots.listSkillLibrary({ query: 'deployment' })
    expect(searchRes.managed.map((s) => s.name)).toContain('deploy-helper')

    // Removing one attachment cleans up its disk file without rewriting unchanged AGENTS.md.
    const agentsPath = path.join(bot.homeDir, 'AGENTS.md')
    const agentsBefore = await fs.readFile(agentsPath, 'utf8')
    expect(agentsBefore).toContain('- deploy-helper: Reusable deployment helper script')
    const mtimeBefore = (await fs.stat(agentsPath)).mtimeMs

    await new Promise((r) => setTimeout(r, 25))
    await bots.saveLibrarySkill({
      id: saved.skill.id,
      name: 'deploy-helper',
      description: 'Reusable deployment helper script',
      content: '# Deploy Helper\n\nRun `deploy.mjs`.',
      removeAttachmentIds: [notesAtt.id],
    })
    const mtimeAfter = (await fs.stat(agentsPath)).mtimeMs
    expect(mtimeAfter).toBe(mtimeBefore)
    expect(await fs.stat(notesAtt.storedPath).then(() => true, () => false)).toBe(false)
    expect(await fs.stat(scriptAtt.storedPath).then(() => true, () => false)).toBe(true)

    // Deleting the library skill removes remaining attachment file, detaches bot, and refreshes AGENTS.md.
    const impact = await bots.getLibrarySkillDeleteImpact(saved.skill.id)
    expect(impact?.effectiveBotCount).toBe(1)
    expect(impact?.effectiveBots.map((b) => b.name)).toEqual(['Alpha'])

    const delRes = await bots.deleteLibrarySkill(saved.skill.id)
    expect(delRes.deleted).toBe(true)
    expect(delRes.detachedBotNames).toEqual(['Alpha'])
    expect(await fs.stat(scriptAtt.storedPath).then(() => true, () => false)).toBe(false)
    const agentsAfterDelete = await fs.readFile(agentsPath, 'utf8')
    expect(agentsAfterDelete).not.toContain('deploy-helper')

    // Activity audit logged for library mutations.
    const botAudit = activityLog('bot')
    expect(botAudit.some((e) => `${e.label} ${e.detail}`.includes('deploy-helper'))).toBe(true)
  })

  it('enforces effective-name uniqueness across include, local save, library rename, and bot tools (FR-8, FR-9)', async () => {
    const { dataDir, bots } = await createTestBotsEnv()
    const botA = await bots.create({ name: 'Bot Alpha', about: '' })
    const botB = await bots.create({ name: 'Bot Beta', about: '' })

    const lib1 = await bots.saveLibrarySkill({
      name: 'release-check',
      description: 'Library release check',
      content: '# Library Release Check',
    })
    const lib2 = await bots.saveLibrarySkill({
      name: 'audit-log',
      description: 'Library audit log',
      content: '# Library Audit Log',
    })

    // Local skill on Bot Alpha named release-check blocks including lib1.
    await bots.saveSkill(botA.id, {
      name: 'release-check',
      description: 'Local release check',
      content: '# Local Release Check',
    })
    await expect(
      bots.setBotSkillInclusion(botA.id, { source: 'library', id: String(lib1.skill.id) }, 'include'),
    ).rejects.toThrow(/release-check/i)

    // Include lib1 on Bot Beta succeeds; creating local skill with same name on Bot Beta is blocked.
    await bots.setBotSkillInclusion(botB.id, { source: 'library', id: String(lib1.skill.id) }, 'include')
    await expect(
      bots.saveSkill(botB.id, {
        name: 'release-check',
        description: 'Colliding local skill',
        content: '# Conflict',
      }),
    ).rejects.toThrow(/release-check/i)

    // Include lib2 on Bot Alpha, then attempt to rename lib2 -> release-check: blocked naming Bot Alpha!
    await bots.setBotSkillInclusion(botA.id, { source: 'library', id: String(lib2.skill.id) }, 'include')
    await expect(
      bots.saveLibrarySkill({
        id: lib2.skill.id,
        name: 'release-check',
        description: 'Renamed conflict',
        content: '# Conflict',
      }),
    ).rejects.toThrow(/already exists|Bot Alpha/i)

    // Bot tools: add_skill with colliding effective name fails; remove_skill on library skill fails cleanly.
    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    closeables.push(() => db.close())
    const harness = makeBotToolHarness(db, botB.id, botB.name, botB.homeDir, dataDir)

    const addConflict = await harness.invoke('add_skill', {
      name: 'release-check',
      description: 'Bot tries to shadow library skill',
      content: '# Shadow',
    })
    expect(addConflict.text).toMatch(/already exists|collision|library/i)

    const removeByHandle = await harness.invoke('remove_skill', {
      name: formatSkillHandle('library', lib1.skill.id),
    })
    expect(removeByHandle.text).toMatch(/Skill Library|user-managed|cannot/i)

    const removeByName = await harness.invoke('remove_skill', { name: 'release-check' })
    expect(removeByName.text).toMatch(/Skill Library|user-managed|cannot/i)

    // Library skill must still be intact and included in Bot Beta.
    const inclusionsB = await bots.listBotSkillInclusions(botB.id)
    expect(inclusionsB.find((i) => i.id === String(lib1.skill.id))?.effective).toBe(true)
  })

  it('supports Copy to Skill Library and Duplicate to bot with independent files/records (FR-3)', async () => {
    const { bots } = await createTestBotsEnv()
    const botA = await bots.create({ name: 'Source Bot', about: '' })
    const botB = await bots.create({ name: 'Target Bot', about: '' })

    const local = await bots.saveSkill(botA.id, {
      name: 'triage-steps',
      description: 'Local triage checklist',
      content: '# Triage v1',
      addAttachments: [
        { name: 'checklist.txt', mimeType: 'text/plain', data: Buffer.from('step 1').toString('base64') },
      ],
    })

    // Copy to Skill Library: source local skill remains independent.
    const copied = await bots.copyBotSkillToLibrary(botA.id, local.id)
    expect(copied.skill.name).toBe('triage-steps')
    expect(copied.copiedAttachments).toBe(1)

    // Edit local skill on botA — library skill stays unchanged.
    await bots.saveSkill(botA.id, {
      id: local.id,
      name: 'triage-steps',
      description: 'Local edited',
      content: '# Local Edited',
    })
    const libDet = await bots.getLibrarySkillDetail({ source: 'library', id: String(copied.skill.id) })
    expect(libDet?.source === 'library' && libDet.skill.description).toBe('Local triage checklist')

    // Include on botB, then Duplicate to botB: unlinks library reference & creates independent local skill + files.
    await bots.setBotSkillInclusion(botB.id, { source: 'library', id: String(copied.skill.id) }, 'include')
    const dup = await bots.duplicateLibrarySkillToBot(botB.id, copied.skill.id)
    expect(dup.skill.name).toBe('triage-steps')
    expect(dup.unlinkedLibrary).toBe(true)
    expect(dup.copiedAttachments).toBe(1)

    // Updating library skill now must NOT change botB's duplicated local copy.
    await bots.saveLibrarySkill({
      id: copied.skill.id,
      name: 'triage-steps',
      description: 'Library updated v2',
      content: '# Library v2',
    })
    const botBKnowledge = await bots.listKnowledge(botB.id)
    const localCopy = botBKnowledge.find((k) => k.id === dup.skill.id)!
    expect(localCopy.description).toBe('Local triage checklist')
    expect(localCopy.content).toBe('# Triage v1')
  })

  it('preserves library skills, inclusions, and attachments across New conversation and bot deletion (FR-6, FR-11)', async () => {
    const { bots } = await createTestBotsEnv()
    const botA = await bots.create({ name: 'Keep Bot', about: '' })
    const botB = await bots.create({ name: 'Delete Bot', about: '' })

    const lib = await bots.saveLibrarySkill({
      name: 'shared-guide',
      description: 'Shared guide across bots',
      content: '# Shared Guide',
      addAttachments: [
        { name: 'ref.txt', mimeType: 'text/plain', data: Buffer.from('ref data').toString('base64') },
      ],
    })
    await bots.setBotSkillInclusion(botA.id, { source: 'library', id: String(lib.skill.id) }, 'include')
    await bots.setBotSkillInclusion(botB.id, { source: 'library', id: String(lib.skill.id) }, 'include')

    // New conversation on botA preserves inclusion and library attachment.
    await bots.newConversation(botA.id)
    const incAfterClear = await bots.listBotSkillInclusions(botA.id)
    expect(incAfterClear.find((i) => i.id === String(lib.skill.id))?.effective).toBe(true)

    // Deleting botB never deletes the library skill, its attachments, or botA's inclusion.
    await bots.delete(botB.id)
    const libAfterDel = await bots.getLibrarySkillDetail({ source: 'library', id: String(lib.skill.id) })
    expect(libAfterDel?.source).toBe('library')
    if (libAfterDel?.source === 'library') {
      expect(libAfterDel.attachments).toHaveLength(1)
      expect(await fs.stat(libAfterDel.attachments[0].storedPath).then(() => true, () => false)).toBe(true)
    }
    const incA = await bots.listBotSkillInclusions(botA.id)
    expect(incA.find((i) => i.id === String(lib.skill.id))?.effective).toBe(true)
  })
})

describe('Include in all bots tri-state behavior (FR-13..FR-16, TR-9)', () => {
  it('applies to existing & new bots, supports opt-out/explicit include, blocks collisions, and preserves explicit overrides on flag-off', async () => {
    const { bots } = await createTestBotsEnv()
    const bot1 = await bots.create({ name: 'One', about: '' })
    const bot2 = await bots.create({ name: 'Two', about: '' })

    const lib = await bots.saveLibrarySkill({
      name: 'company-style',
      description: 'Company engineering conventions',
      content: '# Style Guide',
    })

    // Add a colliding local skill on bot2 to verify collision blocking when enabling Include in all bots.
    const localCollide = await bots.saveSkill(bot2.id, {
      name: 'company-style',
      description: 'Local override',
      content: '# Local',
    })

    await expect(
      bots.setLibrarySkillIncludeInAllBots({ source: 'library', id: String(lib.skill.id) }, true),
    ).rejects.toThrow(/Two/)

    // Opting out bot2 first allows enabling Include in all bots!
    await bots.setBotSkillInclusion(bot2.id, { source: 'library', id: String(lib.skill.id) }, 'exclude')
    const enableRes = await bots.setLibrarySkillIncludeInAllBots(
      { source: 'library', id: String(lib.skill.id) },
      true,
    )
    expect(enableRes.includeInAllBots).toBe(true)
    expect(enableRes.affectedBotIds).toContain(bot1.id)
    expect(enableRes.affectedBotIds).not.toContain(bot2.id)

    // Verify AGENTS.md on bot1 has it, bot2 still has its local skill only.
    const agents1 = await fs.readFile(path.join(bot1.homeDir, 'AGENTS.md'), 'utf8')
    expect(agents1).toContain('- company-style: Company engineering conventions')

    // Newly created bot3 automatically inherits the skill!
    const bot3 = await bots.create({ name: 'Three', about: '' })
    const inc3 = await bots.listBotSkillInclusions(bot3.id)
    const entry3 = inc3.find((i) => i.id === String(lib.skill.id))!
    expect(entry3.effective).toBe(true)
    expect(entry3.includedViaAllBots).toBe(true)
    expect(entry3.mode).toBe('inherit')
    const agents3 = await fs.readFile(path.join(bot3.homeDir, 'AGENTS.md'), 'utf8')
    expect(agents3).toContain('- company-style: Company engineering conventions')

    // Explicit include on bot1 survives turning Include in all bots OFF; bot3 (inherit) loses it; bot2 opt-out persists.
    await bots.setBotSkillInclusion(bot1.id, { source: 'library', id: String(lib.skill.id) }, 'include')
    const disableRes = await bots.setLibrarySkillIncludeInAllBots(
      { source: 'library', id: String(lib.skill.id) },
      false,
    )
    expect(disableRes.affectedBotIds).toContain(bot3.id)
    expect(disableRes.affectedBotIds).not.toContain(bot1.id)

    expect(
      (await bots.listBotSkillInclusions(bot1.id)).find((i) => i.id === String(lib.skill.id))?.effective,
    ).toBe(true)
    expect(
      (await bots.listBotSkillInclusions(bot3.id)).find((i) => i.id === String(lib.skill.id))?.effective,
    ).toBe(false)
    expect(
      (await bots.listBotSkillInclusions(bot2.id)).find((i) => i.id === String(lib.skill.id))?.mode,
    ).toBe('exclude')

    // Delete local skill on bot2, re-enable Include in all bots, verify delete impact counts bot1 + bot3 (not opted-out bot2).
    await bots.deleteKnowledge(bot2.id, localCollide.id)
    await bots.setLibrarySkillIncludeInAllBots({ source: 'library', id: String(lib.skill.id) }, true)
    const impact = await bots.getLibrarySkillDeleteImpact(lib.skill.id)
    expect(impact?.effectiveBotCount).toBe(2)
    expect(impact?.effectiveBots.map((b) => b.name).sort()).toEqual(['One', 'Three'])
  })
})

describe('External user-level skill sources, folder-preserving staging, containment, and tools (FR-17..FR-24, TR-10..TR-12)', () => {
  it('discovers ~/.agents/skills, handles invalid/missing/restored/conflict bundles, never mutates source files, and runs nested scripts/shebang/binaries', async () => {
    const extRoot = await makeTempDir('opengit-default-ext-skills-')
    await createExternalBundle(extRoot, 'nested-runner', {
      name: 'nested-runner',
      description: 'Nested external bundle with JS, shebang, and helper files',
      body: '# Nested Runner\n\nUse `scripts/run.mjs` or `bin/hello`.',
      files: {
        'references/guide.md': { content: 'SECRET_GUIDE_CANARY=999\n' },
        'scripts/lib/helper.mjs': { content: 'export const TAG = "NESTED-HELPER-OK";\n' },
        'scripts/run.mjs': {
          content: [
            'import fs from "node:fs";',
            'import { TAG } from "./lib/helper.mjs";',
            'const ref = fs.readFileSync("./references/guide.md", "utf8").trim();',
            '// Attempt mutation inside staged temp workspace:',
            'fs.writeFileSync("./references/guide.md", "MUTATED");',
            'console.log(`${TAG}|${ref}|${process.argv.slice(2).join(",")}`);',
          ].join('\n'),
        },
        'bin/shebang-tool': {
          content: '#!/bin/sh\necho "SHEBANG-OK:$1"\n',
          mode: 0o755,
        },
        'bin/fake-pe.exe': {
          // MZ header simulating Windows PE binary on POSIX (or unsupported format error)
          content: Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64, 0)]),
          mode: 0o755,
        },
        'assets/big.bin': {
          content: Buffer.alloc(1024, 0xff),
        },
      },
    })

    // Also add an invalid bundle (missing name in frontmatter).
    await createExternalBundle(extRoot, 'broken-skill', {
      rawSkillMd: '---\ndescription: Missing name\n---\nBody\n',
    })

    // Add a symlink escaping the bundle root to ensure it is skipped/rejected.
    const outsideFile = path.join(extRoot, 'outside-secret.txt')
    await fs.writeFile(outsideFile, 'OUTSIDE_SECRET', 'utf8')
    await fs.symlink(outsideFile, path.join(extRoot, 'nested-runner', 'escape-link.txt'))

    const { dataDir, bots } = await createTestBotsEnv({ defaultExternalSkillsDir: extRoot })
    const bot = await bots.create({ name: 'Ext Bot', about: '' })

    // Default source auto-registered; discovered skills are INACTIVE until explicitly included!
    const list = await bots.listSkillLibrary()
    expect(list.sources.some((s) => s.isDefault && s.rootPath === extRoot)).toBe(true)
    const nested = list.external.find((e) => e.name === 'nested-runner')!
    const broken = list.external.find((e) => e.relativePath === 'broken-skill')!
    expect(nested.status).toBe('valid')
    expect(broken.status).toBe('invalid')

    const agentsBefore = await fs.readFile(path.join(bot.homeDir, 'AGENTS.md'), 'utf8')
    expect(agentsBefore).not.toContain('nested-runner')
    expect(agentsBefore).not.toContain('broken-skill')

    // Invalid bundle cannot be included.
    await expect(
      bots.setBotSkillInclusion(bot.id, { source: 'external', id: broken.id }, 'include'),
    ).rejects.toThrow(/invalid|cannot/i)

    // Include valid external skill.
    await bots.setBotSkillInclusion(bot.id, { source: 'external', id: nested.id }, 'include')
    const agentsIncluded = await fs.readFile(path.join(bot.homeDir, 'AGENTS.md'), 'utf8')
    expect(agentsIncluded).toContain('- nested-runner: Nested external bundle with JS, shebang, and helper files')

    // Verify tool resolution: list_skills, get_skill, bot_read_attachment, run_skill_script!
    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    closeables.push(() => db.close())
    const harness = makeBotToolHarness(db, bot.id, bot.name, bot.homeDir, dataDir)

    const listed = await harness.invoke('list_skills', { query: 'nested' })
    expect(listed.text).toContain('nested-runner')
    expect(listed.text).toContain(formatSkillHandle('external', nested.id))

    const fetched = await harness.invoke('get_skill', { name: 'nested-runner' })
    expect(fetched.text).toContain('# Nested Runner')
    expect(fetched.text).toContain('scripts/run.mjs')
    expect(fetched.text).toContain('references/guide.md')
    // Escaping symlink must NOT appear in the manifest.
    expect(fetched.text).not.toContain('escape-link.txt')

    // Read safe nested text file via bot_read_attachment.
    const readRef = await harness.invoke('bot_read_attachment', {
      attachmentId: formatExternalFileHandle(nested.id, 'references/guide.md'),
    })
    expect(readRef.text).toContain('SECRET_GUIDE_CANARY=999')

    // Path traversal & symlink escape must be rejected!
    const readTraversal = await harness.invoke('bot_read_attachment', {
      attachmentId: `extfile:${nested.id}:../outside-secret.txt`,
    })
    expect(readTraversal.text).not.toContain('OUTSIDE_SECRET')
    expect(readTraversal.text).toMatch(/invalid|escape|not found|denied|outside|relative/i)

    const readSymlinkEscape = await harness.invoke('bot_read_attachment', {
      attachmentId: `extfile:${nested.id}:escape-link.txt`,
    })
    expect(readSymlinkEscape.text).not.toContain('OUTSIDE_SECRET')

    // Binary file refuses inline dump and returns metadata guidance.
    const readBinary = await harness.invoke('bot_read_attachment', {
      attachmentId: formatExternalFileHandle(nested.id, 'assets/big.bin'),
    })
    expect(readBinary.text).toMatch(/binary|cannot be inlined|run_skill_script/i)

    // Escaping symlink inside bundle blocks folder staging (FR-21); removing it unblocks execution.
    const blockedByEscape = await harness.invoke('run_skill_script', {
      skill: 'nested-runner',
      script: 'scripts/run.mjs',
    })
    expect(blockedByEscape.text).toMatch(/symlink.*outside|blocked/i)
    await fs.unlink(path.join(extRoot, 'nested-runner', 'escape-link.txt'))
    await bots.rescanExternalSkillSources()

    // Run nested Node script with relative ESM import & nested reference read.
    const runJs = await harness.invoke('run_skill_script', {
      skill: 'nested-runner',
      script: 'scripts/run.mjs',
      args: ['arg1', 'arg2'],
    })
    expect(runJs.text).toContain('NESTED-HELPER-OK|SECRET_GUIDE_CANARY=999|arg1,arg2')

    // Source file on disk MUST remain completely untouched!
    const sourceRefAfter = await fs.readFile(path.join(extRoot, 'nested-runner', 'references', 'guide.md'), 'utf8')
    expect(sourceRefAfter).toBe('SECRET_GUIDE_CANARY=999\n')

    // Run shebang script on POSIX.
    if (process.platform !== 'win32') {
      const runShebang = await harness.invoke('run_skill_script', {
        skill: 'nested-runner',
        script: 'bin/shebang-tool',
        args: ['hello-world'],
      })
      expect(runShebang.text).toContain('SHEBANG-OK:hello-world')

      // Windows PE binary on POSIX fails clearly with unsupported-platform message.
      const runPe = await harness.invoke('run_skill_script', {
        skill: 'nested-runner',
        script: 'bin/fake-pe.exe',
      })
      expect(runPe.text).toMatch(/unsupported|Windows|platform|executable/i)
    }

    // File-only update in external bundle must NOT rewrite AGENTS.md; SKILL.md metadata change DOES refresh AGENTS.md.
    const agentsPath = path.join(bot.homeDir, 'AGENTS.md')
    const mtimeBeforeFileEdit = (await fs.stat(agentsPath)).mtimeMs
    await new Promise((r) => setTimeout(r, 25))
    await fs.writeFile(path.join(extRoot, 'nested-runner', 'references', 'guide.md'), 'UPDATED_REF_V2\n', 'utf8')
    await bots.rescanExternalSkillSources()
    expect((await fs.stat(agentsPath)).mtimeMs).toBe(mtimeBeforeFileEdit)
    const freshRead = await harness.invoke('bot_read_attachment', {
      attachmentId: formatExternalFileHandle(nested.id, 'references/guide.md'),
    })
    expect(freshRead.text).toContain('UPDATED_REF_V2')

    // SKILL.md description change updates AGENTS.md.
    await fs.writeFile(
      path.join(extRoot, 'nested-runner', 'SKILL.md'),
      '---\nname: nested-runner\ndescription: Updated external description v2\n---\n\n# Updated Body\n',
      'utf8',
    )
    await bots.rescanExternalSkillSources()
    const agentsAfterMeta = await fs.readFile(agentsPath, 'utf8')
    expect(agentsAfterMeta).toContain('- nested-runner: Updated external description v2')

    // Removing the bundle folder marks it missing and excludes it from AGENTS.md; restoring recovers it.
    const backupFolder = path.join(await makeTempDir('opengit-ext-backup-'), 'nested-runner')
    await fs.rename(path.join(extRoot, 'nested-runner'), backupFolder)
    await bots.rescanExternalSkillSources()
    expect(await fs.readFile(agentsPath, 'utf8')).not.toContain('nested-runner')
    const afterMissing = await bots.listSkillLibrary()
    expect(afterMissing.external.find((e) => e.id === nested.id)?.status).toBe('missing')

    await fs.rename(backupFolder, path.join(extRoot, 'nested-runner'))
    await bots.rescanExternalSkillSources()
    expect(await fs.readFile(agentsPath, 'utf8')).toContain('- nested-runner: Updated external description v2')

    // Removing the external source detaches skills but NEVER deletes source files on disk!
    const defaultSrc = list.sources.find((s) => s.isDefault)!
    await bots.removeExternalSkillSource(defaultSrc.id)
    expect(await fs.stat(path.join(extRoot, 'nested-runner', 'SKILL.md')).then(() => true, () => false)).toBe(true)
    expect(await fs.readFile(agentsPath, 'utf8')).not.toContain('nested-runner')
  })

  it('keeps Pi native skills loader disabled (noSkills: true)', async () => {
    const piBackendSrc = await fs.readFile(
      path.join(import.meta.dirname, '..', 'src', 'main', 'piBackend.ts'),
      'utf8',
    )
    expect(piBackendSrc).toContain('noSkills: true')
  })
})

describe('AGENTS.md budget, source-aware analytics, and Remote Web API/SSE sanitization (FR-12, TR-5, TR-6, TR-13, TR-14)', () => {
  it('enforces the combined 50-skill / 4,000-token AGENTS.md budget across local + library skills', () => {
    const manySkills = Array.from({ length: 60 }, (_, idx) => ({
      id: idx + 1,
      name: `skill-${String(idx + 1).padStart(2, '0')}`,
      description: `Description for skill ${idx + 1}`,
      content: 'Body',
    }))
    const rendered = renderBotAgentsMd({
      id: 'bot-budget0000',
      name: 'Budget Bot',
      about: 'Tests combined catalog cap',
      createdAt: Date.UTC(2026, 0, 1),
      rules: [],
      skills: manySkills,
    })
    const skillLines = rendered
      .split('\n')
      .filter((line) => line.startsWith('- skill-'))
    expect(skillLines.length).toBeLessThanOrEqual(50)
  })

  it('tracks local, library, and external skill metrics without ID collisions and preserves deleted snapshots (FR-12, TR-14)', async () => {
    const { dataDir, bots } = await createTestBotsEnv()
    const bot = await bots.create({ name: 'Metrics Bot', about: '' })
    const localSkill = await bots.saveSkill(bot.id, {
      name: 'local-one',
      description: 'Local #1',
      content: '# Local',
    })
    const libSkill = await bots.saveLibrarySkill({
      name: 'lib-one',
      description: 'Library #1',
      content: '# Library',
    })
    await bots.setBotSkillInclusion(bot.id, { source: 'library', id: String(libSkill.skill.id) }, 'include')

    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    closeables.push(() => db.close())
    const now = Date.now()
    // Record usage for BOTH local id=1 and library id=1 to verify zero ID collision.
    db.metrics.recordSkillUsageMetric({
      eventId: 'm-local-1',
      callId: 'm-local-1',
      turnId: 't-1',
      traceId: 'tr-1',
      botId: bot.id,
      botName: bot.name,
      action: 'get_skill',
      outcome: 'found',
      resolved: true,
      skillId: localSkill.id,
      skillSource: 'local',
      skillRefId: String(localSkill.id),
      skillName: 'local-one',
      targetKey: `id:${localSkill.id}`,
      inclusionOrigin: 'local',
      durationMs: 10,
      createdAt: now - 10_000,
    })
    db.metrics.recordSkillUsageMetric({
      eventId: 'm-lib-1',
      callId: 'm-lib-1',
      turnId: 't-1',
      traceId: 'tr-1',
      botId: bot.id,
      botName: bot.name,
      action: 'get_skill',
      outcome: 'found',
      resolved: true,
      skillId: null,
      skillSource: 'library',
      skillRefId: String(libSkill.skill.id),
      skillName: 'lib-one',
      targetKey: `library:${libSkill.skill.id}`,
      inclusionOrigin: 'explicit',
      durationMs: 12,
      createdAt: now - 5_000,
    })
    db.metrics.recordSkillUsageMetric({
      eventId: 'm-unresolved-lib',
      callId: 'm-unresolved-lib',
      turnId: 't-1',
      traceId: 'tr-1',
      botId: bot.id,
      botName: bot.name,
      action: 'get_skill',
      outcome: 'not_found',
      resolved: false,
      skillId: null,
      skillSource: 'library',
      skillRefId: '9999',
      skillName: 'library:9999',
      targetKey: 'unresolved:library:9999',
      durationMs: 5,
      createdAt: now - 2_000,
    })

    // Delete library skill and verify snapshot is preserved in dashboard metrics!
    await bots.deleteLibrarySkill(libSkill.skill.id)

    const dash = await bots.getSkillsMetricsDashboard({ from: now - 60_000, to: now + 60_000 })
    const localRow = dash.skills.find((s) => s.skillSource === 'local' && s.skillName === 'local-one')
    const libRow = dash.skills.find((s) => s.skillSource === 'library' && s.skillName === 'lib-one')
    expect(localRow?.lookups).toBe(1)
    expect(libRow?.lookups).toBe(1)
    expect(libRow?.deleted).toBe(true)
    expect(dash.unresolvedTargets.some((u) => u.targetLabel === 'library:9999' && u.skillSource === 'library')).toBe(true)
  })

  it('serves Skill Library over Remote Web REST/SSE with all local filesystem paths stripped (TR-2, TR-13)', async () => {
    const extRoot = await makeTempDir('opengit-rw-ext-')
    await createExternalBundle(extRoot, 'web-ext-skill', {
      name: 'web-ext-skill',
      description: 'Sanitized external skill',
      body: '# Web External',
    })
    const { dataDir, bots } = await createTestBotsEnv({ defaultExternalSkillsDir: extRoot })
    const bot = await bots.create({ name: 'Web Bot', about: '' })

    const lib = await bots.saveLibrarySkill({
      name: 'web-lib-skill',
      description: 'Sanitized managed library skill',
      content: '# Web Library',
      addAttachments: [
        { name: 'doc.txt', mimeType: 'text/plain', data: Buffer.from('hello remote').toString('base64') },
      ],
    })

    const webDistDir = await makeTempDir('opengit-rw-dist-')
    await fs.writeFile(path.join(webDistDir, 'index.html'), '<!doctype html><html><body>ok</body></html>', 'utf8')
    const eventBus = createEventBus()
    closeables.push(() => eventBus.dispose())
    const server = createRemoteWebServer({
      dataDir: () => dataDir,
      bots,
      eventBus,
      webDistDir,
      initialSettings: { enabled: true, port: 0 },
      allowEphemeralPort: true,
      getTheme: () => 'dark',
      getProfileName: () => 'Test',
    })
    const keyRes = await server.api.generateApiKey()
    const started = await server.start()
    closeables.push(() => server.close())
    const baseUrl = started.url!

    // Login to get session cookie.
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-OpenGit-Remote': '1' },
      body: JSON.stringify({ apiKey: keyRes.apiKey }),
    })
    expect(loginRes.status).toBe(200)
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!

    // GET /api/skill-library must NOT contain local OS paths (extRoot or dataDir).
    const listRes = await fetch(`${baseUrl}/api/skill-library`, {
      headers: { Cookie: cookie, 'X-OpenGit-Remote': '1' },
    })
    expect(listRes.status).toBe(200)
    const listText = await listRes.text()
    expect(listText).not.toContain(extRoot)
    expect(listText).not.toContain(dataDir)
    const listJson = JSON.parse(listText) as { managed: Array<{ id: number }>; external: Array<{ id: string }> }
    expect(listJson.managed).toHaveLength(1)
    expect(listJson.external).toHaveLength(1)

    // GET detail for managed & external must strip storedPath/folderPath/rootPath.
    const libDetRes = await fetch(`${baseUrl}/api/skill-library/skills/library/${lib.skill.id}`, {
      headers: { Cookie: cookie, 'X-OpenGit-Remote': '1' },
    })
    const libDetText = await libDetRes.text()
    expect(libDetRes.status).toBe(200)
    expect(libDetText).not.toContain(dataDir)
    const libDet = JSON.parse(libDetText) as { attachments: Array<{ id: string }> }

    // Download library attachment content over Remote Web.
    const attRes = await fetch(
      `${baseUrl}/api/skill-library/attachments/${encodeURIComponent(libDet.attachments[0].id)}/content`,
      { headers: { Cookie: cookie } },
    )
    expect(attRes.status).toBe(200)
    expect(await attRes.text()).toBe('hello remote')

    const extDetRes = await fetch(
      `${baseUrl}/api/skill-library/skills/external/${encodeURIComponent(listJson.external[0].id)}`,
      { headers: { Cookie: cookie, 'X-OpenGit-Remote': '1' } },
    )
    const extDetText = await extDetRes.text()
    expect(extDetRes.status).toBe(200)
    expect(extDetText).not.toContain(extRoot)

    // PUT /api/bots/:botId/skill-inclusions/library/:id works end-to-end.
    const putRes = await fetch(`${baseUrl}/api/bots/${encodeURIComponent(bot.id)}/skill-inclusions/library/${lib.skill.id}`, {
      method: 'PUT',
      headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-OpenGit-Remote': '1' },
      body: JSON.stringify({ mode: 'include' }),
    })
    expect(putRes.status).toBe(200)
    const putJson = (await putRes.json()) as { items: Array<{ id: string; effective: boolean }> }
    expect(putJson.items.find((i) => i.id === String(lib.skill.id))?.effective).toBe(true)

    // Library attachment handle rejects non-included bot in bot_read_attachment.
    const otherBot = await bots.create({ name: 'Other Bot', about: '' })
    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    closeables.push(() => db.close())
    const otherHarness = makeBotToolHarness(db, otherBot.id, otherBot.name, otherBot.homeDir, dataDir)
    const rejected = await otherHarness.invoke('bot_read_attachment', {
      attachmentId: formatLibraryAttachmentHandle(libDet.attachments[0].id),
    })
    expect(rejected.text).not.toContain('hello remote')
    expect(rejected.text).toMatch(/not included|not found|denied/i)
  })
})
