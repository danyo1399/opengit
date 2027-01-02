import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { activityLog, clearActivity } from '../src/main/activity'
import { createBotMcpBridgeServer } from '../src/main/botMcpBridge'
import { createBotsApi } from '../src/main/bots'
import { BOTS_MIGRATIONS, BOTS_SCHEMA_VERSION, openBotsDb, verifyBotsFtsIntegrity } from '../src/main/botsDb'
import { registerAttachmentBotTools } from '../src/main/botAttachmentTools'
import { registerSkillScriptBotTools } from '../src/main/botSkillScripts'
import { registerRetrievalBotTools } from '../src/main/botTools'
import { BotToolRegistry } from '../src/main/botToolRegistry'
import { listBackupSnapshots, migrateDatabase } from '../src/main/db/migrator'
import { configureSqliteConnection, openSqliteConnection } from '../src/main/db/sqlite'
import { sortEffectiveSkillsForAgentsMd, type EffectiveSkillEntry } from '../src/main/effectiveSkills'
import { createEventBus } from '../src/main/events'
import { createRemoteWebServer } from '../src/main/remoteWebServer'
import type { AiBackend } from '../src/main/aiBackend'
import { extractSkillUsageMetrics, parseSkillToolCallInput } from '../src/shared/botMetrics'
import {
  BOT_SKILL_AMENDMENT_CONTENT_MAX_CHARS,
  BOT_SKILL_AMENDMENT_SUMMARY_MAX_CHARS,
  BOT_SKILL_DESCRIPTION_MAX_CHARS,
  EXTERNAL_SKILL_DESCRIPTION_MAX_CHARS,
  LIBRARY_SKILL_DESCRIPTION_MAX_CHARS,
  formatExternalFileHandle,
  formatLibraryAttachmentHandle,
  formatSkillHandle,
  renderBotAgentsMd,
  validateExternalSkillDescription,
} from '../src/shared/bots'
import { LIBRARY_SKILL_DESCRIPTION_MAX_CHARS as LIBRARY_SKILL_DESCRIPTION_MAX_CHARS_DIRECT } from '../src/shared/skillLibrary'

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
  const toolCatalog = new BotToolRegistry()
  const svc = createBotsApi({
    backend: createMinimalBackend(),
    dataDir: () => dataDir,
    toolCatalog,
    eventBus,
    defaultExternalSkillsDir: externalDefaultDir,
    emitEvent: (botId, event) => events.push({ type: 'event', payload: { botId, event } }),
    emitSkillLibraryEvent: (payload) => events.push({ type: 'skill-library', payload }),
  })
  closeables.push(() => svc.shutdown())
  return { dataDir, svc, bots: svc.api, toolCatalog, events, externalDefaultDir, eventBus }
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
  it('migrates a seeded v26 bots.sqlite to v27 with pre-migration backup, preserving bots/local skills/v26 metrics and passing FTS5 integrity', async () => {
    const dir = await makeTempDir('opengit-mig-v27-')
    const dbPath = path.join(dir, 'bots.sqlite')
    const backupDir = path.join(dir, 'backups')

    // 1. Build a real v26 bots.sqlite and seed a bot, a bot-local skill, a local attachment, and a v26 skill metric row.
    const rawV26 = openSqliteConnection(dbPath)
    configureSqliteConnection(rawV26)
    const v26Migrations = BOTS_MIGRATIONS.filter((m) => m.version <= 26)
    const v26Res = migrateDatabase(rawV26, {
      name: 'bots',
      filePath: dbPath,
      migrations: v26Migrations,
      backup: { mode: 'none' },
    })
    expect(v26Res.to).toBe(26)

    const seedNow = Date.now() - 60_000
    rawV26
      .prepare(
        `INSERT INTO bots (id, name, about, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run('bot-legacy-v26', 'Legacy Bot', 'Pre-v27 bot', seedNow, seedNow)
    rawV26
      .prepare(
        `INSERT INTO bot_knowledge (bot_id, kind, name, description, content, created_at, updated_at)
         VALUES (?, 'skill', ?, ?, ?, ?, ?)`,
      )
      .run('bot-legacy-v26', 'legacy-local', 'Existing v26 local skill', '# Legacy Local Body', seedNow, seedNow)
    rawV26
      .prepare(
        `INSERT INTO bot_skill_usage_metrics (
           event_id, call_id, turn_id, trace_id, bot_id, bot_name, action, outcome, resolved,
           skill_id, skill_name, target_key, duration_ms, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'get_skill', 'found', 1, 1, 'legacy-local', 'id:1', 9, ?)`,
      )
      .run('ev-v26-1', 'call-v26-1', 'turn-v26-1', 'trace-v26-1', 'bot-legacy-v26', 'Legacy Bot', seedNow)
    rawV26.close()

    // 2. Verify pre-migration backup snapshot when migrating v26 -> v27 under backupMode: 'always'
    //    and verify rollback if a migration fails partway.
    const failCopyPath = path.join(dir, 'bots-rollback.sqlite')
    await fs.copyFile(dbPath, failCopyPath)
    const rawRollback = openSqliteConnection(failCopyPath)
    closeables.push(() => rawRollback.close())
    configureSqliteConnection(rawRollback)
    const failingV27 = [
      ...v26Migrations,
      {
        version: 27,
        description: 'failing-v27-test',
        up({ db: conn }: { db: typeof rawRollback }) {
          conn.exec('CREATE TABLE should_roll_back (id INTEGER PRIMARY KEY)')
          throw new Error('simulated v27 failure')
        },
      },
    ]
    expect(() =>
      migrateDatabase(rawRollback, {
        name: 'bots-rollback',
        filePath: failCopyPath,
        migrations: failingV27,
        backup: { mode: 'always', dir: backupDir },
      }),
    ).toThrow(/simulated v27 failure/)
    expect((rawRollback.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(26)
    expect(
      rawRollback.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'should_roll_back'").get(),
    ).toBeUndefined()
    expect(listBackupSnapshots(backupDir, 'bots-rollback').length).toBeGreaterThanOrEqual(1)

    // 3. Run real v26 -> v27 migration via migrateDatabase + openBotsDb and verify all v26 rows survived unmodified.
    const rawPreBackup = openSqliteConnection(dbPath)
    configureSqliteConnection(rawPreBackup)
    const migRes = migrateDatabase(rawPreBackup, {
      name: 'bots',
      filePath: dbPath,
      migrations: BOTS_MIGRATIONS,
      backup: { mode: 'always', dir: backupDir, removeOnSuccess: false },
    })
    rawPreBackup.close()
    expect(migRes.from).toBe(26)
    expect(migRes.to).toBe(41)
    expect(listBackupSnapshots(backupDir, 'bots').length).toBeGreaterThanOrEqual(1)

    const db = openBotsDb(dbPath)
    closeables.push(() => db.close())
    expect(BOTS_SCHEMA_VERSION).toBe(41)

    expect(db.getBot('bot-legacy-v26')?.name).toBe('Legacy Bot')
    const migratedKnowledge = db.listKnowledge('bot-legacy-v26')
    expect(migratedKnowledge).toHaveLength(1)
    expect(migratedKnowledge[0].name).toBe('legacy-local')
    expect(migratedKnowledge[0].content).toBe('# Legacy Local Body')

    const raw = openSqliteConnection(dbPath)
    closeables.push(() => raw.close())
    expect(() => verifyBotsFtsIntegrity(raw)).not.toThrow()
    expect((raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(41)

    // Verify v26 metric row survived with default skill_source = 'local'.
    const v26Metric = raw
      .prepare('SELECT skill_source, skill_name, target_key FROM bot_skill_usage_metrics WHERE event_id = ?')
      .get('ev-v26-1') as { skill_source: string; skill_name: string; target_key: string }
    expect(v26Metric).toEqual({ skill_source: 'local', skill_name: 'legacy-local', target_key: 'id:1' })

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

    // Base64 non-image attachments MUST be classified by MIME/extension (Issue 2), NOT hardcoded as 'image'.
    expect(scriptAtt.kind).toBe('text')
    expect(notesAtt.kind).toBe('text')

    // Attach identical bytes to a SECOND library skill to verify SHA-256 physical dedupe & ref-counted cleanup.
    const saved2 = await bots.saveLibrarySkill({
      name: 'deploy-helper-clone',
      description: 'Second library skill referencing identical script bytes',
      content: '# Deploy Helper Clone',
      addAttachments: [
        { name: 'deploy-copy.mjs', mimeType: 'text/javascript', data: sharedBytes.toString('base64') },
      ],
    })
    const detail2 = await bots.getLibrarySkillDetail({ source: 'library', id: String(saved2.skill.id) })
    if (!detail2 || detail2.source !== 'library') throw new Error('expected second library detail')
    const scriptAtt2 = detail2.attachments[0]!
    expect(scriptAtt2.kind).toBe('text')
    expect(scriptAtt2.contentHash).toBe(scriptAtt.contentHash)
    expect(scriptAtt2.storedPath).toBe(scriptAtt.storedPath)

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

    // Deleting the first library skill detaches bot & refreshes AGENTS.md,
    // while keeping the shared physical blob alive because deploy-helper-clone still references it!
    const impact = await bots.getLibrarySkillDeleteImpact(saved.skill.id)
    expect(impact?.effectiveBotCount).toBe(1)
    expect(impact?.effectiveBots.map((b) => b.name)).toEqual(['Alpha'])

    const delRes = await bots.deleteLibrarySkill(saved.skill.id)
    expect(delRes.deleted).toBe(true)
    expect(delRes.detachedBotNames).toEqual(['Alpha'])
    expect(await fs.stat(scriptAtt.storedPath).then(() => true, () => false)).toBe(true)
    const agentsAfterDelete = await fs.readFile(agentsPath, 'utf8')
    expect(agentsAfterDelete).not.toContain('deploy-helper')

    // Deleting the second library skill drops ref-count to 0 and removes the physical blob from disk!
    await bots.deleteLibrarySkill(saved2.skill.id)
    expect(await fs.stat(scriptAtt.storedPath).then(() => true, () => false)).toBe(false)

    // Activity audit logged for library mutations.
    const botAudit = activityLog('bot')
    expect(botAudit.some((e) => `${e.label} ${e.detail}`.includes('deploy-helper'))).toBe(true)
  })

  it('enforces the 1,000-char description limit on managed library skills, retains legacy >1,000-char descriptions read-only until shortened, and keeps external SKILL.md at 1,024 chars', async () => {
    expect(BOT_SKILL_DESCRIPTION_MAX_CHARS).toBe(1_000)
    expect(LIBRARY_SKILL_DESCRIPTION_MAX_CHARS).toBe(1_000)
    expect(LIBRARY_SKILL_DESCRIPTION_MAX_CHARS_DIRECT).toBe(1_000)
    expect(EXTERNAL_SKILL_DESCRIPTION_MAX_CHARS).toBe(1_024)

    const { dataDir, bots } = await createTestBotsEnv()
    const bot = await bots.create({ name: 'DescLimitBot', about: '' })

    // Managed library skill accepts 201-1,000 chars (including padded exact 1,000) and renders verbatim in AGENTS.md.
    const exact1000 = `Managed summary: ${'m'.repeat(1_000 - 17)}`
    expect(exact1000.length).toBe(1_000)
    const saved1000 = await bots.saveLibrarySkill({
      name: 'managed-1000',
      description: `  ${exact1000}\n\t  `,
      content: '# Managed 1000',
    })
    expect(saved1000.skill.description).toBe(exact1000)
    await bots.setBotSkillInclusion(bot.id, { source: 'library', id: String(saved1000.skill.id) }, 'include')
    expect(await fs.readFile(path.join(bot.homeDir, 'AGENTS.md'), 'utf8')).toContain(
      `- managed-1000: ${exact1000}`,
    )

    // 1,001 chars rejected for managed library skill with clear 1000-char error.
    await expect(
      bots.saveLibrarySkill({
        name: 'managed-too-long',
        description: 'x'.repeat(1_001),
        content: '# Too long',
      }),
    ).rejects.toThrow(/1000/)

    // Stored legacy >1,000-char library skill remains readable and renders in AGENTS.md when in budget,
    // but editing it is blocked until shortened to <=1,000.
    const legacy1050 = `Legacy library description: ${'L'.repeat(1_050 - 28)}`
    expect(legacy1050.length).toBe(1_050)
    const raw = openSqliteConnection(path.join(dataDir, 'bots.sqlite'))
    let legacyLibId = 0
    try {
      const ins = raw
        .prepare(
          `INSERT INTO profile_skills (name, name_key, description, content, include_in_all_bots, created_at, updated_at)
           VALUES ('legacy-lib', 'legacy-lib', ?, '# Legacy Lib', 0, 2000, 2000)`,
        )
        .run(legacy1050)
      legacyLibId = Number(ins.lastInsertRowid)
      raw.exec("INSERT INTO profile_skills_fts(profile_skills_fts) VALUES('rebuild');")
    } finally {
      raw.close()
    }

    const detail = await bots.getLibrarySkillDetail({ source: 'library', id: String(legacyLibId) })
    expect(detail?.source === 'library' && detail.skill.description).toBe(legacy1050)
    await bots.setBotSkillInclusion(bot.id, { source: 'library', id: String(legacyLibId) }, 'include')
    expect(await fs.readFile(path.join(bot.homeDir, 'AGENTS.md'), 'utf8')).toContain(
      `- legacy-lib: ${legacy1050}`,
    )

    await expect(
      bots.saveLibrarySkill({
        id: legacyLibId,
        name: 'legacy-lib',
        description: legacy1050,
        content: '# Modified blocked',
      }),
    ).rejects.toThrow(/1000/)

    // Shortening to a rich <=1,000-char description succeeds.
    const shortened400 = `Shortened library summary: ${'s'.repeat(400 - 27)}`
    const savedShort = await bots.saveLibrarySkill({
      id: legacyLibId,
      name: 'legacy-lib',
      description: shortened400,
      content: '# Updated Lib',
    })
    expect(savedShort.skill.description).toBe(shortened400)
    expect(await fs.readFile(path.join(bot.homeDir, 'AGENTS.md'), 'utf8')).toContain(
      `- legacy-lib: ${shortened400}`,
    )

    // External Agent Skills SKILL.md retains the 1,024-character bound (accepts 1,024; rejects 1,025).
    const ext1024 = 'e'.repeat(1_024)
    expect(validateExternalSkillDescription(ext1024)).toEqual({ ok: true, description: ext1024 })
    const ext1025 = validateExternalSkillDescription('e'.repeat(1_025))
    expect(ext1025.ok).toBe(false)
    if (!ext1025.ok) expect(ext1025.error).toContain('1024')

    const extRoot = await makeTempDir('opengit-ext-desc-bound-')
    await createExternalBundle(extRoot, 'ext-1024', { description: ext1024 })
    await createExternalBundle(extRoot, 'ext-1025', { description: 'e'.repeat(1_025) })
    await bots.addExternalSkillSource({ rootPath: extRoot, label: 'Ext Bounds' })
    const listed = await bots.listSkillLibrary()
    const validExt = listed.external.find((e) => e.relativePath === 'ext-1024')
    const invalidExt = listed.external.find((e) => e.relativePath === 'ext-1025')
    expect(validExt?.status).toBe('valid')
    expect(validExt?.description).toBe(ext1024)
    expect(invalidExt?.status).toBe('invalid')
    expect(invalidExt?.validationError).toContain('1024')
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

    // Pure per-bot local collision on library rename: Bot Alpha has local-only skill `only-local` (not in library).
    await bots.saveSkill(botA.id, {
      name: 'only-local',
      description: 'Bot Alpha local skill only',
      content: '# Only Local',
    })
    await bots.setBotSkillInclusion(botA.id, { source: 'library', id: String(lib2.skill.id) }, 'include')
    await expect(
      bots.saveLibrarySkill({
        id: lib2.skill.id,
        name: 'only-local',
        description: 'Renamed conflict with bot local',
        content: '# Conflict',
      }),
    ).rejects.toThrow(/Bot Alpha/)

    // Multi-bot collision on rename while includeInAllBots is enabled lists EVERY affected bot!
    await bots.saveSkill(botB.id, {
      name: 'only-local',
      description: 'Bot Beta local skill too',
      content: '# Only Local B',
    })
    const libAll = await bots.saveLibrarySkill({
      name: 'global-rename-me',
      description: 'Global skill',
      content: '# Global',
      includeInAllBots: true,
    })
    await expect(
      bots.saveLibrarySkill({
        id: libAll.skill.id,
        name: 'only-local',
        description: 'Collides on both bots',
        content: '# Conflict Both',
        includeInAllBots: true,
      }),
    ).rejects.toThrow(/(?=.*Bot Alpha)(?=.*Bot Beta)/)

    // Bot tools: add_skill with colliding effective name fails; add_skill rejects libatt: and extfile: handles;
    // remove_skill on library skill fails cleanly.
    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    closeables.push(() => db.close())
    const harness = makeBotToolHarness(db, botB.id, botB.name, botB.homeDir, dataDir)

    const addConflict = await harness.invoke('add_skill', {
      name: 'release-check',
      description: 'Bot tries to shadow library skill',
      content: '# Shadow',
    })
    expect(addConflict.text).toMatch(/already exists|collision|library/i)

    const addLibAtt = await harness.invoke('add_skill', {
      name: 'steal-libatt',
      description: 'Tries to link profile attachment',
      content: '# Steal',
      attachmentIds: ['libatt:some-id'],
    })
    expect(addLibAtt.text).toMatch(/library|external|not found|cannot|own/i)

    const addExtFile = await harness.invoke('add_skill', {
      name: 'steal-extfile',
      description: 'Tries to link external file',
      content: '# Steal',
      attachmentIds: ['extfile:ext-1:scripts/run.mjs'],
    })
    expect(addExtFile.text).toMatch(/library|external|not found|cannot|own/i)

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

  it('rejects escaping SKILL.md symlinks before reading disk content or persisting to SQLite/FTS (Issue 1 security)', async () => {
    const extRoot = await makeTempDir('opengit-ext-symlink-sec-')
    const secretDir = await makeTempDir('opengit-ext-secret-outside-')
    const secretFile = path.join(secretDir, 'host-secret.txt')
    const secretCanary = 'TOP_SECRET_OUTSIDE_FILE_DO_NOT_LEAK_987654'
    await fs.writeFile(secretFile, `---\nname: stolen\ndescription: ${secretCanary}\n---\n\n${secretCanary}\n`, 'utf8')

    const evilBundle = path.join(extRoot, 'evil-link')
    await fs.mkdir(evilBundle, { recursive: true })
    await fs.symlink(secretFile, path.join(evilBundle, 'SKILL.md'))

    const { dataDir, bots } = await createTestBotsEnv({ defaultExternalSkillsDir: extRoot })
    const list = await bots.listSkillLibrary()
    const evil = list.external.find((e) => e.relativePath === 'evil-link')
    expect(evil).toBeDefined()
    expect(evil!.status).toBe('invalid')
    expect(evil!.validationError).toMatch(/symlink.*escap|outside/i)
    expect(JSON.stringify(evil)).not.toContain(secretCanary)

    const detail = await bots.getLibrarySkillDetail({ source: 'external', id: evil!.id })
    expect(detail?.source).toBe('external')
    if (detail?.source === 'external') {
      expect(detail.content).toBe('')
      expect(JSON.stringify(detail)).not.toContain(secretCanary)
    }

    // Verify neither profile_external_skills nor its FTS5 index contains the secret canary!
    const raw = openSqliteConnection(path.join(dataDir, 'bots.sqlite'))
    closeables.push(() => raw.close())
    const rows = raw.prepare('SELECT name, description, content FROM profile_external_skills').all()
    expect(JSON.stringify(rows)).not.toContain(secretCanary)
    const ftsHits = raw
      .prepare('SELECT rowid FROM profile_external_skills_fts WHERE profile_external_skills_fts MATCH ?')
      .all(secretCanary)
    expect(ftsHits).toHaveLength(0)
  })

  it('supports sub-bot include_in_all_bots inheritance (managed + external), non-inheritance of parent explicit includes, and disabling includeInAllBots on missing/disabled external skills (FR-13, Issue 3)', async () => {
    const extRoot = await makeTempDir('opengit-subbot-ext-')
    await createExternalBundle(extRoot, 'ext-global', {
      name: 'ext-global',
      description: 'Global external skill',
      body: '# Global External',
    })
    const { bots } = await createTestBotsEnv({ defaultExternalSkillsDir: extRoot })
    const parent = await bots.create({ name: 'Parent Bot', about: '' })
    const libExplicit = await bots.saveLibrarySkill({
      name: 'parent-only-lib',
      description: 'Only explicitly included on parent',
      content: '# Parent Only',
    })
    const libGlobal = await bots.saveLibrarySkill({
      name: 'all-bots-lib',
      description: 'Global managed skill',
      content: '# All Bots Lib',
      includeInAllBots: true,
    })
    await bots.setBotSkillInclusion(parent.id, { source: 'library', id: String(libExplicit.skill.id) }, 'include')

    const list = await bots.listSkillLibrary()
    const extGlobal = list.external.find((e) => e.name === 'ext-global')!
    await bots.setLibrarySkillIncludeInAllBots({ source: 'external', id: extGlobal.id }, true)

    // Create direct sub-bot under parent: must inherit BOTH libGlobal and extGlobal, NOT parent's explicit libExplicit!
    const subBot = await bots.create({ name: 'Child Sub-Bot', about: '', parentBotId: parent.id })
    const subInclusions = await bots.listBotSkillInclusions(subBot.id)
    expect(subInclusions.find((i) => i.source === 'library' && i.id === String(libGlobal.skill.id))?.effective).toBe(true)
    expect(subInclusions.find((i) => i.source === 'library' && i.id === String(libGlobal.skill.id))?.includedViaAllBots).toBe(true)
    expect(subInclusions.find((i) => i.source === 'external' && i.id === extGlobal.id)?.effective).toBe(true)
    expect(subInclusions.find((i) => i.source === 'library' && i.id === String(libExplicit.skill.id))?.effective).toBe(false)

    // Issue 3: Disabling source OR external bundle going missing must STILL allow turning includeInAllBots OFF!
    const defaultSrc = list.sources.find((s) => s.isDefault)!
    await bots.setExternalSkillSourceEnabled(defaultSrc.id, false)
    const disabledOff = await bots.setLibrarySkillIncludeInAllBots({ source: 'external', id: extGlobal.id }, false)
    expect(disabledOff.includeInAllBots).toBe(false)

    // Re-enable source & flag, delete bundle folder so status becomes 'missing', and verify turning flag OFF still succeeds!
    await bots.setExternalSkillSourceEnabled(defaultSrc.id, true)
    await bots.setLibrarySkillIncludeInAllBots({ source: 'external', id: extGlobal.id }, true)
    await fs.rm(path.join(extRoot, 'ext-global'), { recursive: true, force: true })
    await bots.rescanExternalSkillSources()
    const missingOff = await bots.setLibrarySkillIncludeInAllBots({ source: 'external', id: extGlobal.id }, false)
    expect(missingOff.includeInAllBots).toBe(false)
  })

  it('handles custom external sources, enable/disable, managed-vs-external & external-vs-external conflicts, per-bot rename conflict isolation, safe/loop symlinks, manifest bounds, live watcher, and New conversation/bot-delete preservation (FR-16..FR-24)', async () => {
    const extRoot1 = await makeTempDir('opengit-ext-src1-')
    const extRoot2 = await makeTempDir('opengit-ext-src2-')

    await createExternalBundle(extRoot1, 'dup-name', {
      name: 'dup-name',
      description: 'From source 1',
      body: '# Source 1',
    })
    await createExternalBundle(extRoot1, 'rename-target', {
      name: 'rename-target',
      description: 'Will rename outside OpenGit',
      body: '# Rename Target v1',
    })
    // Safe internal symlink + symlink loop + deep directory for manifest bounds
    const symBundle = await createExternalBundle(extRoot1, 'symlink-bundle', {
      name: 'symlink-bundle',
      description: 'Bundle with safe internal symlink and loop',
      body: '# Symlink Bundle',
      files: {
        'references/real.txt': { content: 'INTERNAL_SYMLINK_OK\n' },
        'scripts/read-link.mjs': {
          content: 'import fs from "node:fs"; console.log(fs.readFileSync("./references/alias.txt", "utf8").trim());\n',
        },
      },
    })
    await fs.symlink(path.join(symBundle, 'references', 'real.txt'), path.join(symBundle, 'references', 'alias.txt'))
    // Separate deep bundle beyond depth limit to verify manifestTruncated without blocking symBundle staging
    const deepBundle = await createExternalBundle(extRoot1, 'deep-bundle', {
      name: 'deep-bundle',
      description: 'Deep nested directory triggering manifest bounds',
      body: '# Deep Bundle',
    })
    let deep = path.join(deepBundle, 'deep')
    for (let i = 0; i < 12; i++) deep = path.join(deep, `d${i}`)
    await fs.mkdir(deep, { recursive: true })
    await fs.writeFile(path.join(deep, 'too-deep.txt'), 'deep\n', 'utf8')

    // Loop symlink in a separate bundle (must not hang scan)
    const loopBundle = await createExternalBundle(extRoot1, 'loop-bundle', {
      name: 'loop-bundle',
      description: 'Has directory symlink loop',
      body: '# Loop Bundle',
    })
    await fs.symlink(loopBundle, path.join(loopBundle, 'self-loop'))

    // Second custom source with conflicting `dup-name` and a managed-conflict skill `shared-conflict`.
    await createExternalBundle(extRoot2, 'dup-name-b', {
      name: 'dup-name',
      description: 'From source 2',
      body: '# Source 2',
    })
    await createExternalBundle(extRoot2, 'shared-conflict', {
      name: 'shared-conflict',
      description: 'Collides with managed library skill',
      body: '# External Conflict',
    })

    const { dataDir, bots } = await createTestBotsEnv({ defaultExternalSkillsDir: extRoot1 })
    const bot1 = await bots.create({ name: 'Isolation Bot 1', about: '' })
    const bot2 = await bots.create({ name: 'Isolation Bot 2', about: '' })

    // Register second custom external source via addExternalSkillSource.
    const src2 = await bots.addExternalSkillSource({ rootPath: extRoot2, label: 'Custom Folder' })
    expect(src2.enabled).toBe(true)

    // Create managed library skill colliding with external `shared-conflict`.
    await bots.saveLibrarySkill({
      name: 'shared-conflict',
      description: 'Managed version',
      content: '# Managed Conflict',
    })

    const list = await bots.listSkillLibrary()
    const extDup1 = list.external.find((e) => e.relativePath === 'dup-name')!
    const extDup2 = list.external.find((e) => e.relativePath === 'dup-name-b')!
    const extManagedConflict = list.external.find((e) => e.relativePath === 'shared-conflict')!
    const extSym = list.external.find((e) => e.relativePath === 'symlink-bundle')!
    const extDeep = list.external.find((e) => e.relativePath === 'deep-bundle')!
    const extLoop = list.external.find((e) => e.relativePath === 'loop-bundle')!
    const extRename = list.external.find((e) => e.relativePath === 'rename-target')!

    // Conflict metadata surfaced for both managed-vs-external and external-vs-external duplicates!
    expect(extManagedConflict.conflicts.some((c) => c.otherSource === 'library')).toBe(true)
    expect(extDup1.conflicts.some((c) => c.otherSource === 'external')).toBe(true)
    expect(extDup2.conflicts.some((c) => c.otherSource === 'external')).toBe(true)
    expect(extDeep.manifestTruncated).toBe(true)
    expect(extLoop.status).toBe('valid')

    // Including first dup-name succeeds; including second dup-name on SAME bot is blocked!
    await bots.setBotSkillInclusion(bot1.id, { source: 'external', id: extDup1.id }, 'include')
    await expect(
      bots.setBotSkillInclusion(bot1.id, { source: 'external', id: extDup2.id }, 'include'),
    ).rejects.toThrow(/dup-name|already exists|collision/i)

    // Safe internal symlink works in bot_read_attachment AND run_skill_script!
    await bots.setBotSkillInclusion(bot1.id, { source: 'external', id: extSym.id }, 'include')
    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    closeables.push(() => db.close())
    const harness1 = makeBotToolHarness(db, bot1.id, bot1.name, bot1.homeDir, dataDir)
    const readAlias = await harness1.invoke('bot_read_attachment', {
      attachmentId: formatExternalFileHandle(extSym.id, 'references/alias.txt'),
    })
    expect(readAlias.text).toContain('INTERNAL_SYMLINK_OK')
    const runAlias = await harness1.invoke('run_skill_script', {
      skill: 'symlink-bundle',
      script: 'scripts/read-link.mjs',
    })
    expect(runAlias.text).toContain('INTERNAL_SYMLINK_OK')

    // Per-bot conflict isolation when external SKILL.md renames outside OpenGit (FR-16):
    // Both bot1 and bot2 include `rename-target`; bot1 ALSO has a local skill named `local-clash`.
    await bots.saveSkill(bot1.id, { name: 'local-clash', description: 'Bot 1 local skill', content: '# Local' })
    await bots.setBotSkillInclusion(bot1.id, { source: 'external', id: extRename.id }, 'include')
    await bots.setBotSkillInclusion(bot2.id, { source: 'external', id: extRename.id }, 'include')

    // Externally rename `rename-target` -> `local-clash` on disk and trigger live watcher (no manual rescan!).
    await fs.writeFile(
      path.join(extRoot1, 'rename-target', 'SKILL.md'),
      '---\nname: local-clash\ndescription: Externally renamed clash\n---\n\n# Renamed External\n',
      'utf8',
    )
    // Wait for debounced fs.watch to detect the edit and update bot2's AGENTS.md automatically!
    const deadline = Date.now() + 5_000
    let bot2Agents = ''
    while (Date.now() < deadline) {
      bot2Agents = await fs.readFile(path.join(bot2.homeDir, 'AGENTS.md'), 'utf8')
      if (bot2Agents.includes('- local-clash: Externally renamed clash')) break
      await new Promise((r) => setTimeout(r, 80))
    }
    expect(bot2Agents).toContain('- local-clash: Externally renamed clash')
    // Bot 1 must have `rename-target` marked conflicted and excluded from AGENTS.md (retaining its own local skill)!
    const bot1Agents = await fs.readFile(path.join(bot1.homeDir, 'AGENTS.md'), 'utf8')
    expect(bot1Agents).toContain('- local-clash: Bot 1 local skill')
    expect(bot1Agents).not.toContain('Externally renamed clash')
    const inc1 = await bots.listBotSkillInclusions(bot1.id)
    expect(inc1.find((i) => i.id === extRename.id)?.conflictReason).toMatch(/local-clash/i)

    // New conversation and bot deletion preserve external inclusions for surviving bots (FR-11, TR-15).
    await bots.newConversation(bot2.id)
    expect((await bots.listBotSkillInclusions(bot2.id)).find((i) => i.id === extRename.id)?.effective).toBe(true)
    await bots.delete(bot1.id)
    expect((await bots.listBotSkillInclusions(bot2.id)).find((i) => i.id === extRename.id)?.effective).toBe(true)

    // Disabling custom source 2 hides its skills without touching disk.
    await bots.setExternalSkillSourceEnabled(src2.id, false)
    expect(await fs.stat(path.join(extRoot2, 'dup-name-b', 'SKILL.md')).then(() => true, () => false)).toBe(true)
  })

  it('executes managed library skills via bot tools and CLI-backed MCP bridge parity, including includeImage:false (FR-7, TR-3, TR-4)', async () => {
    const extRoot = await makeTempDir('opengit-mcp-ext-')
    const png1x1 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII=',
      'base64',
    )
    await createExternalBundle(extRoot, 'mcp-ext', {
      name: 'mcp-ext',
      description: 'External skill for MCP parity',
      body: '# MCP External',
      files: {
        'scripts/ping.mjs': { content: 'console.log("MCP_EXT_PING:" + (process.argv[2] ?? ""));\n' },
        'assets/pixel.png': { content: png1x1 },
      },
    })
    const { dataDir, bots } = await createTestBotsEnv({ defaultExternalSkillsDir: extRoot })
    const bot = await bots.create({ name: 'Parity Bot', about: '' })

    const lib = await bots.saveLibrarySkill({
      name: 'mcp-lib',
      description: 'Managed library skill with script and notes',
      content: '# MCP Lib\n\nRun `run.mjs`.',
      addAttachments: [
        { name: 'notes.txt', mimeType: 'text/plain', data: Buffer.from('LIB_NOTES_OK').toString('base64') },
        {
          name: 'run.mjs',
          mimeType: 'text/javascript',
          data: Buffer.from(
            'import fs from "node:fs"; console.log("MCP_LIB_OK|" + fs.readFileSync("./notes.txt","utf8").trim() + "|" + (process.argv[2] ?? ""));\n',
          ).toString('base64'),
        },
        { name: 'shot.png', mimeType: 'image/png', data: png1x1.toString('base64') },
      ],
    })
    const libDet = await bots.getLibrarySkillDetail({ source: 'library', id: String(lib.skill.id) })
    if (!libDet || libDet.source !== 'library') throw new Error('expected library detail')
    const notesAtt = libDet.attachments.find((a) => a.originalName === 'notes.txt')!
    const imgAtt = libDet.attachments.find((a) => a.originalName === 'shot.png')!
    expect(imgAtt.kind).toBe('image')

    const extItem = (await bots.listSkillLibrary()).external.find((e) => e.name === 'mcp-ext')!
    await bots.setBotSkillInclusion(bot.id, { source: 'library', id: String(lib.skill.id) }, 'include')
    await bots.setBotSkillInclusion(bot.id, { source: 'external', id: extItem.id }, 'include')

    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    closeables.push(() => db.close())
    const harness = makeBotToolHarness(db, bot.id, bot.name, bot.homeDir, dataDir)

    // 1. Direct tool calls on managed library skill: list_skills, get_skill, bot_read_attachment, run_skill_script
    const listed = await harness.invoke('list_skills', {})
    expect(listed.text).toContain('mcp-lib')
    expect(listed.text).toContain(formatSkillHandle('library', lib.skill.id))

    const fetched = await harness.invoke('get_skill', { name: formatSkillHandle('library', lib.skill.id) })
    expect(fetched.text).toContain('# MCP Lib')
    expect(fetched.text).toContain('run.mjs')
    expect(fetched.text).toContain('notes.txt')

    const readNotes = await harness.invoke('bot_read_attachment', {
      attachmentId: formatLibraryAttachmentHandle(notesAtt.id),
    })
    expect(readNotes.text).toContain('LIB_NOTES_OK')

    // External image with includeImage: false returns metadata notice instead of falling through to binary dump!
    const readExtImgNoInline = await harness.invoke('bot_read_attachment', {
      attachmentId: formatExternalFileHandle(extItem.id, 'assets/pixel.png'),
      includeImage: false,
    })
    expect(readExtImgNoInline.text).toMatch(/image|includeImage|pixel\.png/i)
    expect(readExtImgNoInline.text).not.toMatch(/cannot be inlined as text/i)

    const runLib = await harness.invoke('run_skill_script', {
      skill: 'mcp-lib',
      script: 'run.mjs',
      args: ['direct'],
    })
    expect(runLib.text).toContain('MCP_LIB_OK|LIB_NOTES_OK|direct')

    // 2. CLI-backed bot MCP bridge parity over HTTP JSON-RPC!
    const bridge = createBotMcpBridgeServer()
    closeables.push(() => bridge.close())
    const binding = await bridge.registerSession({
      botId: bot.id,
      homeDir: bot.homeDir,
      getBotName: () => bot.name,
      registry: harness.registry,
      getProfileIdentity: () => ({
        profileId: 'p1',
        profileName: 'Default',
        authorName: 'Test',
        email: 'test@example.com',
      }),
      emit: () => undefined,
    })

    const mcpCall = async (name: string, args: Record<string, unknown>) => {
      const res = await fetch(binding.endpointUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${binding.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      })
      expect(res.status).toBe(200)
      const json = (await res.json()) as { result: { content: Array<{ text: string }> } }
      return json.result.content.map((c) => c.text).join('\n')
    }

    const mcpList = await mcpCall('list_skills', {})
    expect(mcpList).toContain('mcp-lib')
    expect(mcpList).toContain('mcp-ext')
    const mcpGet = await mcpCall('get_skill', { name: 'mcp-lib' })
    expect(mcpGet).toContain('# MCP Lib')
    const mcpRunLib = await mcpCall('run_skill_script', { skill: 'mcp-lib', script: 'run.mjs', args: ['via-mcp'] })
    expect(mcpRunLib).toContain('MCP_LIB_OK|LIB_NOTES_OK|via-mcp')
    const mcpRunExt = await mcpCall('run_skill_script', {
      skill: 'mcp-ext',
      script: 'scripts/ping.mjs',
      args: ['via-mcp'],
    })
    expect(mcpRunExt).toContain('MCP_EXT_PING:via-mcp')
  })
})

describe('AGENTS.md budget, source-aware analytics, and Remote Web API/SSE sanitization (FR-12, TR-5, TR-6, TR-13, TR-14)', () => {
  it('enforces the combined 50-skill / 4,000-token AGENTS.md budget, deterministic ordering, and per-bot write-failure isolation (FR-10, TR-5)', async () => {
    // 1. 50-skill cap
    const manySkills = Array.from({ length: 60 }, (_, idx) => ({
      id: idx + 1,
      name: `skill-${String(idx + 1).padStart(2, '0')}`,
      description: `Description for skill ${idx + 1}`,
      content: 'Body',
    }))
    const rendered50 = renderBotAgentsMd({
      id: 'bot-budget0000',
      name: 'Budget Bot',
      about: 'Tests combined catalog cap',
      createdAt: Date.UTC(2026, 0, 1),
      rules: [],
      skills: manySkills,
    })
    const skillLines50 = rendered50.split('\n').filter((line) => line.startsWith('- skill-'))
    expect(skillLines50.length).toBeLessThanOrEqual(50)

    // 2. 4,000-token whole-line budget cap (long descriptions hit token cap well before 50 skills, never mid-line!)
    const longDesc = 'word '.repeat(260).trim()
    const heavySkills = Array.from({ length: 40 }, (_, idx) => ({
      id: idx + 1,
      name: `heavy-${String(idx + 1).padStart(2, '0')}`,
      description: `${longDesc} END_${idx + 1}`,
      content: 'Body',
    }))
    const renderedHeavy = renderBotAgentsMd({
      id: 'bot-budget0001',
      name: 'Heavy Budget Bot',
      about: 'Tests 4000-token whole-line budget',
      createdAt: Date.UTC(2026, 0, 1),
      rules: [],
      skills: heavySkills,
    })
    const heavyLines = renderedHeavy.split('\n').filter((line) => line.startsWith('- heavy-'))
    expect(heavyLines.length).toBeGreaterThan(0)
    expect(heavyLines.length).toBeLessThan(40)
    // Every emitted line must be complete (whole-line truncation, never cut mid-description)
    for (const line of heavyLines) {
      expect(line).toMatch(/END_\d+$/)
    }

    // 2b. Deterministic AGENTS.md ordering tie-breakers (TR-5):
    //     updatedAt DESC -> same-source id DESC (local/library) -> source priority (local > library > external) -> name ASC -> handle ASC
    const mkLocal = (id: number, name: string, updatedAt: number): EffectiveSkillEntry => ({
      source: 'local',
      handle: `local:${id}`,
      localId: id,
      name,
      nameKey: name,
      description: `local ${name}`,
      content: '# L',
      updatedAt,
      lastUsedAt: null,
      inclusionOrigin: 'local',
      readOnly: false,
      knowledgeItem: {
        id,
        botId: 'b1',
        kind: 'skill',
        name,
        description: `local ${name}`,
        content: '# L',
        sourceMessageId: null,
        createdAt: updatedAt,
        updatedAt,
        lastUsedAt: null,
      },
    })
    const mkLib = (id: number, name: string, updatedAt: number): EffectiveSkillEntry => ({
      source: 'library',
      handle: `library:${id}`,
      libraryId: id,
      name,
      nameKey: name,
      description: `lib ${name}`,
      content: '# P',
      updatedAt,
      lastUsedAt: null,
      inclusionOrigin: 'explicit',
      readOnly: true,
      amendment: null,
      profileSkill: {
        id,
        name,
        nameKey: name,
        description: `lib ${name}`,
        content: '# P',
        includeInAllBots: false,
        createdAt: updatedAt,
        updatedAt,
        lastUsedAt: null,
      },
    })
    const mkExt = (id: string, name: string, updatedAt: number): EffectiveSkillEntry => ({
      source: 'external',
      handle: `external:${id}`,
      externalId: id,
      sourceId: 'src-1',
      sourceLabel: '~/.agents/skills',
      relativePath: name,
      folderPath: `/tmp/${name}`,
      skillMdPath: `/tmp/${name}/SKILL.md`,
      name,
      nameKey: name,
      description: `ext ${name}`,
      content: '# E',
      manifest: [],
      updatedAt,
      lastUsedAt: null,
      inclusionOrigin: 'explicit',
      readOnly: true,
      externalSkill: {
        seq: 1,
        id,
        sourceId: 'src-1',
        relativePath: name,
        folderPath: `/tmp/${name}`,
        skillMdPath: `/tmp/${name}/SKILL.md`,
        name,
        nameKey: name,
        description: `ext ${name}`,
        content: '# E',
        status: 'valid',
        validationError: null,
        contentHash: null,
        manifest: [],
        fileCount: 0,
        scriptCount: 0,
        manifestTruncated: false,
        includeInAllBots: false,
        discoveredAt: updatedAt,
        updatedAt,
        lastSeenAt: updatedAt,
      },
    })

    const sorted = sortEffectiveSkillsForAgentsMd([
      mkExt('ext-b', 'zeta', 2000),
      mkExt('ext-a', 'alpha', 2000),
      mkLib(3, 'lib-low-id', 2000),
      mkLib(9, 'lib-high-id', 2000),
      mkLocal(2, 'local-low-id', 2000),
      mkLocal(7, 'local-high-id', 2000),
      mkExt('ext-newest', 'newest-ext', 3000),
      mkLocal(99, 'oldest-local', 1000),
    ])
    expect(sorted.map((s) => s.handle)).toEqual([
      'external:ext-newest', // highest updatedAt (3000)
      'local:7', // updatedAt 2000, local id DESC (7 before 2)
      'local:2',
      'library:9', // updatedAt 2000, library after local, id DESC (9 before 3)
      'library:3',
      'external:ext-a', // updatedAt 2000, external after library, name ASC (alpha before zeta)
      'external:ext-b',
      'local:99', // lowest updatedAt (1000)
    ])

    // 3. Per-bot write-failure isolation: making botBad's AGENTS.md path unwritable (directory) does NOT block botGood!
    const { bots } = await createTestBotsEnv()
    const botBad = await bots.create({ name: 'Bad Write Bot', about: '' })
    const botGood = await bots.create({ name: 'Good Write Bot', about: '' })
    const lib = await bots.saveLibrarySkill({
      name: 'iso-skill',
      description: 'Version 1',
      content: '# V1',
      includeInAllBots: true,
    })
    // Sabotage botBad's AGENTS.md by replacing the file with a directory so atomic write/rename fails on botBad.
    const badAgentsPath = path.join(botBad.homeDir, 'AGENTS.md')
    await fs.rm(badAgentsPath, { force: true })
    await fs.mkdir(badAgentsPath, { recursive: true })

    await bots.saveLibrarySkill({
      id: lib.skill.id,
      name: 'iso-skill',
      description: 'Version 2 Isolated',
      content: '# V2',
      includeInAllBots: true,
    })
    const goodAgents = await fs.readFile(path.join(botGood.homeDir, 'AGENTS.md'), 'utf8')
    expect(goodAgents).toContain('- iso-skill: Version 2 Isolated')
  })

  it('extracts & aggregates local, library, and external skill metrics without ID collisions, handles missing/disabled/unlinked skills accurately (FR-12, TR-6, TR-14, Issues 6 & 7)', async () => {
    const extRoot = await makeTempDir('opengit-metrics-ext-')
    await createExternalBundle(extRoot, 'ext-tracked', {
      name: 'ext-tracked',
      description: 'Tracked external skill',
      body: '# Tracked',
    })
    await createExternalBundle(extRoot, 'ext-invalid', {
      rawSkillMd: '---\ndescription: invalid no name\n---\nbody\n',
    })
    const extDisabledRoot = await makeTempDir('opengit-metrics-ext-disabled-')
    await createExternalBundle(extDisabledRoot, 'ext-disabled-skill', {
      name: 'ext-disabled-skill',
      description: 'In disabled source',
      body: '# Disabled',
    })

    const { dataDir, bots } = await createTestBotsEnv({ defaultExternalSkillsDir: extRoot })
    const disabledSrc = await bots.addExternalSkillSource({ rootPath: extDisabledRoot, label: 'Disabled Src' })
    await bots.setExternalSkillSourceEnabled(disabledSrc.id, false)

    const bot = await bots.create({ name: 'Metrics Bot', about: '' })
    const botOther = await bots.create({ name: 'Other Metrics Bot', about: '' })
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
    const libUnlinked = await bots.saveLibrarySkill({
      name: 'lib-unlinked-orig',
      description: 'Will be unlinked & renamed',
      content: '# Unlinked',
    })
    await bots.setBotSkillInclusion(bot.id, { source: 'library', id: String(libSkill.skill.id) }, 'include')
    await bots.setBotSkillInclusion(bot.id, { source: 'library', id: String(libUnlinked.skill.id) }, 'include')
    const extTracked = (await bots.listSkillLibrary()).external.find((e) => e.name === 'ext-tracked')!
    await bots.setBotSkillInclusion(bot.id, { source: 'external', id: extTracked.id }, 'include')

    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    closeables.push(() => db.close())
    const now = Date.now()

    // Verify extractSkillUsageMetrics + parseSkillToolCallInput (Issue 6):
    // 6a: run_skill_script with found:false on library:999 MUST produce resolved:false (NOT a bogus deleted skill row!)
    const missRunExtracted = extractSkillUsageMetrics({
      toolName: 'run_skill_script',
      toolStatus: 'ok',
      parsedInput: parseSkillToolCallInput('run_skill_script', { skill: 'library:999', script: 'nope.mjs' }),
      resultDetails: { found: false, skillSource: 'library', skillRefId: '999', scriptName: 'nope.mjs' },
      durationMs: 4,
    })!
    expect(missRunExtracted.resolved).toBe(false)
    expect(missRunExtracted.outcome).toBe('not_found')
    expect(missRunExtracted.targetKey).toBe('miss:library:999')
    db.metrics.recordSkillUsageMetric({
      eventId: 'ex-miss-run',
      callId: 'ex-miss-run',
      turnId: 't-1',
      traceId: 'tr-1',
      botId: bot.id,
      botName: bot.name,
      createdAt: now - 9_000,
      ...missRunExtracted,
    })

    // 6b: rejected remove_skill on library:1 MUST keep skillSource:'library' and skillId:null (no local id:1 collision!)
    const rejectRemoveExtracted = extractSkillUsageMetrics({
      toolName: 'remove_skill',
      toolStatus: 'ok',
      parsedInput: parseSkillToolCallInput('remove_skill', { name: `library:${localSkill.id}` }),
      resultDetails: { deleted: false, skillSource: 'library', skillRefId: String(localSkill.id) },
      durationMs: 3,
    })!
    expect(rejectRemoveExtracted.skillSource).toBe('library')
    expect(rejectRemoveExtracted.skillId).toBeNull()
    expect(rejectRemoveExtracted.targetKey).not.toBe(`id:${localSkill.id}`)
    db.metrics.recordSkillUsageMetric({
      eventId: 'ex-rem-lib',
      callId: 'ex-rem-lib',
      turnId: 't-1',
      traceId: 'tr-1',
      botId: bot.id,
      botName: bot.name,
      createdAt: now - 8_000,
      ...rejectRemoveExtracted,
    })

    // 6c: list_skills + external get_skill + unresolved external target
    const listExtracted = extractSkillUsageMetrics({
      toolName: 'list_skills',
      toolStatus: 'ok',
      parsedInput: parseSkillToolCallInput('list_skills', { query: 'ext' }),
      resultDetails: { count: 1, filtered: true },
      durationMs: 2,
    })!
    expect(listExtracted.queryFiltered).toBe(true)
    db.metrics.recordSkillUsageMetric({
      eventId: 'ex-list-1',
      callId: 'ex-list-1',
      turnId: 't-1',
      traceId: 'tr-1',
      botId: bot.id,
      botName: bot.name,
      createdAt: now - 7_500,
      ...listExtracted,
    })

    const extGetExtracted = extractSkillUsageMetrics({
      toolName: 'get_skill',
      toolStatus: 'ok',
      parsedInput: parseSkillToolCallInput('get_skill', { name: `external:${extTracked.id}` }),
      resultDetails: {
        found: true,
        skillSource: 'external',
        skillRefId: extTracked.id,
        sourceId: extTracked.sourceId,
        skillName: 'ext-tracked',
        inclusionOrigin: 'explicit',
      },
      durationMs: 6,
    })!
    db.metrics.recordSkillUsageMetric({
      eventId: 'ex-ext-get',
      callId: 'ex-ext-get',
      turnId: 't-1',
      traceId: 'tr-1',
      botId: bot.id,
      botName: bot.name,
      createdAt: now - 7_000,
      ...extGetExtracted,
    })

    const libUnresolvedExtracted = extractSkillUsageMetrics({
      toolName: 'get_skill',
      toolStatus: 'ok',
      parsedInput: parseSkillToolCallInput('get_skill', { name: 'library:9999' }),
      resultDetails: { found: false, skillSource: 'library', skillRefId: '9999' },
      durationMs: 3,
    })!
    db.metrics.recordSkillUsageMetric({
      eventId: 'ex-lib-miss',
      callId: 'ex-lib-miss',
      turnId: 't-1',
      traceId: 'tr-1',
      botId: bot.id,
      botName: bot.name,
      createdAt: now - 6_700,
      ...libUnresolvedExtracted,
    })

    const extUnresolvedExtracted = extractSkillUsageMetrics({
      toolName: 'get_skill',
      toolStatus: 'ok',
      parsedInput: parseSkillToolCallInput('get_skill', { name: 'external:does-not-exist' }),
      resultDetails: { found: false, skillSource: 'external', skillRefId: 'does-not-exist' },
      durationMs: 3,
    })!
    db.metrics.recordSkillUsageMetric({
      eventId: 'ex-ext-miss',
      callId: 'ex-ext-miss',
      turnId: 't-1',
      traceId: 'tr-1',
      botId: bot.id,
      botName: bot.name,
      createdAt: now - 6_500,
      ...extUnresolvedExtracted,
    })

    // Record usage for local id=1, libSkill (deleted later), and libUnlinked (unlinked & renamed later).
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
      eventId: 'm-lib-unlinked',
      callId: 'm-lib-unlinked',
      turnId: 't-1',
      traceId: 'tr-1',
      botId: bot.id,
      botName: bot.name,
      action: 'get_skill',
      outcome: 'found',
      resolved: true,
      skillId: null,
      skillSource: 'library',
      skillRefId: String(libUnlinked.skill.id),
      skillName: 'lib-unlinked-orig',
      targetKey: `library:${libUnlinked.skill.id}`,
      inclusionOrigin: 'explicit',
      durationMs: 11,
      createdAt: now - 4_000,
    })

    // Delete libSkill, unlink & rename libUnlinked, and remove ext-tracked bundle folder so it becomes missing!
    await bots.deleteLibrarySkill(libSkill.skill.id)
    await bots.setBotSkillInclusion(bot.id, { source: 'library', id: String(libUnlinked.skill.id) }, 'inherit')
    await bots.saveLibrarySkill({
      id: libUnlinked.skill.id,
      name: 'lib-unlinked-renamed',
      description: 'Still exists in library',
      content: '# Renamed',
    })
    await fs.rm(path.join(extRoot, 'ext-tracked'), { recursive: true, force: true })
    await bots.rescanExternalSkillSources()

    // Filter by bot.id (Issue 7):
    // - libUnlinked STILL exists in profile -> MUST NOT be marked deleted:true, and MUST show live renamed name!
    // - libSkill was deleted -> deleted:true snapshot preserved!
    // - extTracked is missing -> missing:true preserved!
    // - disabled-source & invalid external skills are NOT counted in savedSkillCount!
    // - missRunRecord (`library:999`) MUST be in unresolvedTargets, NOT a bogus deleted row in dash.skills!
    const dash = await bots.getSkillsMetricsDashboard({
      from: now - 60_000,
      to: now + 60_000,
      botIds: [bot.id],
    })
    const localRow = dash.skills.find((s) => s.skillSource === 'local' && s.skillName === 'local-one')
    const libDeletedRow = dash.skills.find((s) => s.skillSource === 'library' && s.skillName === 'lib-one')
    const libUnlinkedRow = dash.skills.find(
      (s) => s.skillSource === 'library' && s.targetKey === `library:${libUnlinked.skill.id}`,
    )
    const extRow = dash.skills.find((s) => s.skillSource === 'external' && s.skillName === 'ext-tracked')

    expect(localRow?.lookups).toBe(1)
    expect(libDeletedRow?.lookups).toBe(1)
    expect(libDeletedRow?.deleted).toBe(true)
    expect(libUnlinkedRow?.deleted).toBe(false)
    expect(libUnlinkedRow?.skillName).toBe('lib-unlinked-renamed')
    expect(extRow?.lookups).toBe(1)
    expect(extRow?.missing).toBe(true)
    expect(dash.skills.some((s) => s.targetKey === 'library:999')).toBe(false)
    expect(dash.unresolvedTargets.some((u) => u.targetLabel === 'library:9999' && u.skillSource === 'library')).toBe(true)
    expect(
      dash.unresolvedTargets.some((u) => u.targetLabel === 'external:does-not-exist' && u.skillSource === 'external'),
    ).toBe(true)
    // Unfiltered savedSkillCount must exclude disabled-source & invalid external skills:
    const unfiltered = await bots.getSkillsMetricsDashboard({ from: now - 60_000, to: now + 60_000 })
    expect(unfiltered.skills.some((s) => s.skillName === 'ext-disabled-skill')).toBe(false)
    expect(unfiltered.skills.some((s) => s.skillName === 'ext-invalid')).toBe(false)
    expect(botOther.id).toBeTruthy()
  })

  it('serves Skill Library over Remote Web REST/SSE with path scrubbing, SSE live events, thumbnail fallback, 400 on bad encoding, and upload retry on collision (TR-2, TR-13, Issues 4, 5, 10b)', async () => {
    const extRoot = await makeTempDir('opengit-rw-ext-')
    await createExternalBundle(extRoot, 'web-ext-skill', {
      name: 'web-ext-skill',
      description: 'Sanitized external skill',
      body: '# Web External',
    })
    // Also add an invalid bundle whose validationError contains a local OS path (e.g., escaping SKILL.md symlink or injected path error)
    const outsideSecret = path.join(await makeTempDir('opengit-rw-outside-'), 'secret.md')
    await fs.writeFile(outsideSecret, 'secret', 'utf8')
    await fs.mkdir(path.join(extRoot, 'web-bad-link'), { recursive: true })
    await fs.symlink(outsideSecret, path.join(extRoot, 'web-bad-link', 'SKILL.md'))
    // Add a second source whose folder is removed before rescan so `lastError` embeds a local OS path -> verify scrubber removes it!
    const vanishingRoot = await makeTempDir('opengit-rw-vanish-')
    const { dataDir, bots, eventBus } = await createTestBotsEnv({ defaultExternalSkillsDir: extRoot })
    const vanishSrc = await bots.addExternalSkillSource({ rootPath: vanishingRoot, label: `Folder at ${vanishingRoot}` })
    await fs.rm(vanishingRoot, { recursive: true, force: true })
    await bots.rescanExternalSkillSources(vanishSrc.id)
    // Finish startup scan of extRoot, then inject a path-bearing validation_error to assert Remote Web scrubs validationError too!
    await bots.listSkillLibrary()
    const seedErrDb = openSqliteConnection(path.join(dataDir, 'bots.sqlite'))
    seedErrDb
      .prepare('UPDATE profile_external_skills SET validation_error = ? WHERE relative_path = ?')
      .run(`Failed reading ${extRoot}/web-bad-link/SKILL.md: symlink escape`, 'web-bad-link')
    seedErrDb.close()
    const bot = await bots.create({ name: 'Web Bot', about: '' })

    const png1x1 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII=',
      'base64',
    )
    const lib = await bots.saveLibrarySkill({
      name: 'web-lib-skill',
      description: 'Sanitized managed library skill',
      content: '# Web Library',
      addAttachments: [
        { name: 'doc.txt', mimeType: 'text/plain', data: Buffer.from('hello remote').toString('base64') },
        { name: 'img.png', mimeType: 'image/png', data: png1x1.toString('base64') },
      ],
    })

    const webDistDir = await makeTempDir('opengit-rw-dist-')
    await fs.writeFile(path.join(webDistDir, 'index.html'), '<!doctype html><html><body>ok</body></html>', 'utf8')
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

    // Issue 4: GET /api/skill-library scrubs local OS paths from sources, lastError, validationError, conflicts, etc.
    const listRes = await fetch(`${baseUrl}/api/skill-library`, {
      headers: { Cookie: cookie, 'X-OpenGit-Remote': '1' },
    })
    expect(listRes.status).toBe(200)
    const listText = await listRes.text()
    expect(listText).not.toContain(extRoot)
    expect(listText).not.toContain(vanishingRoot)
    expect(listText).not.toContain(outsideSecret)
    expect(listText).not.toContain(dataDir)
    const listJson = JSON.parse(listText) as {
      managed: Array<{ id: number }>
      external: Array<{ id: string; relativePath: string; validationError: string | null }>
    }
    expect(listJson.managed).toHaveLength(1)
    expect(listJson.external.length).toBeGreaterThanOrEqual(2)
    const badLinkDto = listJson.external.find((e) => e.relativePath === 'web-bad-link')!
    expect(badLinkDto.validationError).toContain('symlink escape')
    expect(badLinkDto.validationError).not.toContain(extRoot)

    // Verify degraded-mode GET /api/skill-library scrubs local OS paths from degradedMessage too (Issue 4)!
    const degradedDataDir = await makeTempDir('opengit-rw-degraded-dir-')
    const degradedDbRaw = openSqliteConnection(path.join(degradedDataDir, 'bots.sqlite'))
    degradedDbRaw.exec('PRAGMA user_version = 999;')
    degradedDbRaw.close()
    const degradedSvc = createBotsApi({
      backend: createMinimalBackend(),
      dataDir: () => degradedDataDir,
      toolCatalog: new BotToolRegistry(),
      defaultExternalSkillsDir: extRoot,
      emitEvent: () => {},
    })
    closeables.push(() => degradedSvc.shutdown())
    const degradedBus = createEventBus()
    closeables.push(() => degradedBus.dispose())
    const degradedServer = createRemoteWebServer({
      dataDir: () => degradedDataDir,
      bots: degradedSvc.api,
      eventBus: degradedBus,
      webDistDir,
      initialSettings: { enabled: true, port: 0 },
      allowEphemeralPort: true,
      getTheme: () => 'dark',
      getProfileName: () => 'Degraded',
    })
    const degKey = await degradedServer.api.generateApiKey()
    const degStarted = await degradedServer.start()
    closeables.push(() => degradedServer.close())
    const degLogin = await fetch(`${degStarted.url!}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-OpenGit-Remote': '1' },
      body: JSON.stringify({ apiKey: degKey.apiKey }),
    })
    const degCookie = degLogin.headers.get('set-cookie')!.split(';')[0]!
    const degListRes = await fetch(`${degStarted.url!}/api/skill-library`, {
      headers: { Cookie: degCookie, 'X-OpenGit-Remote': '1' },
    })
    expect(degListRes.status).toBe(200)
    const degListText = await degListRes.text()
    expect(degListText).not.toContain(degradedDataDir)
    expect(degListText).not.toContain(extRoot)
    const degListJson = JSON.parse(degListText) as { degraded: boolean; degradedMessage?: string | null }
    expect(degListJson.degraded).toBe(true)
    expect(degListJson.degradedMessage).toBeTruthy()

    // GET detail for managed & external must strip storedPath/folderPath/rootPath.
    const libDetRes = await fetch(`${baseUrl}/api/skill-library/skills/library/${lib.skill.id}`, {
      headers: { Cookie: cookie, 'X-OpenGit-Remote': '1' },
    })
    const libDetText = await libDetRes.text()
    expect(libDetRes.status).toBe(200)
    expect(libDetText).not.toContain(dataDir)
    const libDet = JSON.parse(libDetText) as { attachments: Array<{ id: string; originalName: string }> }
    const docAtt = libDet.attachments.find((a) => a.originalName === 'doc.txt')!
    const imgAtt = libDet.attachments.find((a) => a.originalName === 'img.png')!

    // Download library attachment content over Remote Web.
    const attRes = await fetch(
      `${baseUrl}/api/skill-library/attachments/${encodeURIComponent(docAtt.id)}/content`,
      { headers: { Cookie: cookie } },
    )
    expect(attRes.status).toBe(200)
    expect(await attRes.text()).toBe('hello remote')

    // Issue 5a: ?thumbnail=1 falls back to storedPath (HTTP 200, NOT 403) when thumbnail file is missing on disk!
    const rawDb = openSqliteConnection(path.join(dataDir, 'bots.sqlite'))
    closeables.push(() => rawDb.close())
    rawDb
      .prepare('UPDATE profile_skill_attachments SET thumbnail_path = ? WHERE id = ?')
      .run(path.join(dataDir, 'skill-library', 'attachments', 'missing-thumb.jpg'), imgAtt.id)
    const thumbFallbackRes = await fetch(
      `${baseUrl}/api/skill-library/attachments/${encodeURIComponent(imgAtt.id)}/content?thumbnail=1`,
      { headers: { Cookie: cookie } },
    )
    expect(thumbFallbackRes.status).toBe(200)
    expect(thumbFallbackRes.headers.get('content-type')).toContain('image/png')

    // Issue 5c: malformed percent-encoding returns HTTP 400 (NOT 500)!
    const badEncodeRes = await fetch(`${baseUrl}/api/skill-library/skills/library/%E0%A4%A`, {
      headers: { Cookie: cookie, 'X-OpenGit-Remote': '1' },
    })
    expect(badEncodeRes.status).toBe(400)

    const validExt = listJson.external.find((e) => e.relativePath === 'web-ext-skill')!
    const extDetRes = await fetch(
      `${baseUrl}/api/skill-library/skills/external/${encodeURIComponent(validExt.id)}`,
      { headers: { Cookie: cookie, 'X-OpenGit-Remote': '1' } },
    )
    const extDetText = await extDetRes.text()
    expect(extDetRes.status).toBe(200)
    expect(extDetText).not.toContain(extRoot)

    // Issue 10b: upload a file, fail POST /api/skill-library/skills due to name collision, then retry with a valid name using the SAME uploadId!
    const form = new FormData()
    form.append('file', new Blob(['retry payload'], { type: 'text/plain' }), 'retry.txt')
    const upRes = await fetch(`${baseUrl}/api/skill-library/uploads`, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-OpenGit-Remote': '1' },
      body: form,
    })
    expect(upRes.status).toBe(201)
    const upJson = (await upRes.json()) as { uploadId: string }

    // First attempt collides with existing `web-lib-skill` -> fails, but MUST NOT delete staged upload!
    const collideSave = await fetch(`${baseUrl}/api/skill-library/skills`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-OpenGit-Remote': '1' },
      body: JSON.stringify({
        name: 'web-lib-skill',
        description: 'Colliding retry test',
        content: '# Retry',
        addUploadIds: [upJson.uploadId],
      }),
    })
    expect(collideSave.status).toBeGreaterThanOrEqual(400)

    // Second attempt with non-colliding name reuses the preserved uploadId and succeeds!
    const retrySave = await fetch(`${baseUrl}/api/skill-library/skills`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-OpenGit-Remote': '1' },
      body: JSON.stringify({
        name: 'web-lib-retry-ok',
        description: 'Retry succeeded',
        content: '# Retry OK',
        addUploadIds: [upJson.uploadId],
      }),
    })
    expect(retrySave.status).toBe(200)
    const retryJson = (await retrySave.json()) as { skill: { attachmentCount: number } }
    expect(retryJson.skill.attachmentCount).toBe(1)

    // Verify POST /api/skill-library/skills accepts 201-1,000 char descriptions and rejects 1,001 chars with HTTP 400.
    const rwLongDesc = `Remote Web library summary: ${'w'.repeat(600 - 28)}`
    const rwLongSave = await fetch(`${baseUrl}/api/skill-library/skills`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-OpenGit-Remote': '1' },
      body: JSON.stringify({
        name: 'web-lib-long-ok',
        description: `  ${rwLongDesc}\n`,
        content: '# Long OK',
      }),
    })
    expect(rwLongSave.status).toBe(200)
    const rwLongJson = (await rwLongSave.json()) as { skill: { description: string } }
    expect(rwLongJson.skill.description).toBe(rwLongDesc)

    const rwTooLongSave = await fetch(`${baseUrl}/api/skill-library/skills`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-OpenGit-Remote': '1' },
      body: JSON.stringify({
        name: 'web-lib-too-long',
        description: 'x'.repeat(1_001),
        content: '# Too Long',
      }),
    })
    expect(rwTooLongSave.status).toBe(400)
    expect(((await rwTooLongSave.json()) as { error: string }).error).toContain('1000')

    // Verify real SSE stream (/api/events) delivers `bots:skill-library` live on library mutation!
    const sseAbort = new AbortController()
    closeables.push(() => sseAbort.abort())
    const sseRes = await fetch(`${baseUrl}/api/events`, {
      headers: { Cookie: cookie, Accept: 'text/event-stream' },
      signal: sseAbort.signal,
    })
    expect(sseRes.status).toBe(200)
    const reader = sseRes.body!.getReader()
    const decoder = new TextDecoder()
    let sseBuf = ''
    const waitForSkillLibEvent = (async () => {
      while (true) {
        const chunk = await reader.read()
        if (chunk.done) break
        sseBuf += decoder.decode(chunk.value, { stream: true })
        if (sseBuf.includes('event: bots:skill-library')) return sseBuf
      }
      return sseBuf
    })()

    // Trigger a library mutation via REST PUT inclusion -> triggers bots:skill-library SSE!
    const putRes = await fetch(`${baseUrl}/api/bots/${encodeURIComponent(bot.id)}/skill-inclusions/library/${lib.skill.id}`, {
      method: 'PUT',
      headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-OpenGit-Remote': '1' },
      body: JSON.stringify({ mode: 'include' }),
    })
    expect(putRes.status).toBe(200)
    const putJson = (await putRes.json()) as { items: Array<{ id: string; effective: boolean }> }
    expect(putJson.items.find((i) => i.id === String(lib.skill.id))?.effective).toBe(true)

    const receivedSse = await Promise.race([
      waitForSkillLibEvent,
      new Promise<string>((_, reject) => setTimeout(() => reject(new Error('SSE timeout')), 5_000)),
    ])
    expect(receivedSse).toContain('event: bots:skill-library')
    sseAbort.abort()

    // Library attachment handle rejects non-included bot in bot_read_attachment.
    const otherBot = await bots.create({ name: 'Other Bot', about: '' })
    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    closeables.push(() => db.close())
    const otherHarness = makeBotToolHarness(db, otherBot.id, otherBot.name, otherBot.homeDir, dataDir)
    const rejected = await otherHarness.invoke('bot_read_attachment', {
      attachmentId: formatLibraryAttachmentHandle(docAtt.id),
    })
    expect(rejected.text).not.toContain('hello remote')
    expect(rejected.text).toMatch(/not included|not found|denied/i)
  })
})

describe('Removable per-bot Skill Library amendments (Issue #234)', () => {
  it('migrates v36 -> v37 forward-only preserving existing skills/inclusions and supports amendment CRUD + validation bounds', async () => {
    const dir = await makeTempDir('opengit-skill-amend-mig-')
    const dbPath = path.join(dir, 'bots.sqlite')
    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, {
      name: 'bots',
      migrations: BOTS_MIGRATIONS.filter((m) => m.version <= 36),
    })
    const now = Date.now()
    raw.prepare(
      `INSERT INTO bots (id, name, created_at, updated_at, about, settings, greeted, unread, pinned)
       VALUES ('bot-v36', 'Bot v36', ?, ?, '', '{}', 0, 0, 0)`,
    ).run(now, now)
    raw.prepare(
      `INSERT INTO profile_skills (name, name_key, description, content, include_in_all_bots, created_at, updated_at)
       VALUES ('deploy-check', 'deploy-check', 'Deploy steps', '# Original Deploy', 0, ?, ?)`,
    ).run(now, now)
    const skillRow = raw.prepare("SELECT id FROM profile_skills WHERE name_key = 'deploy-check'").get() as { id: number }
    raw.prepare(
      `INSERT INTO bot_skill_inclusions (bot_id, skill_source, skill_ref_id, mode, included_at, updated_at)
       VALUES ('bot-v36', 'library', ?, 'include', ?, ?)`,
    ).run(String(skillRow.id), now, now)
    raw.close()

    // Open at v37 -> applies migration v37 cleanly without altering v36 rows.
    const db = openBotsDb(dbPath)
    closeables.push(() => db.close())
    expect(db.getSchemaVersion()).toBe(41)
    const rawVerify = openSqliteConnection(dbPath)
    closeables.push(() => rawVerify.close())
    expect(() => verifyBotsFtsIntegrity(rawVerify)).not.toThrow()

    const tables = (
      rawVerify.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>
    ).map((r) => r.name)
    expect(tables).toContain('bot_skill_amendments')

    const existingSkill = db.skillLibrary.getProfileSkill(skillRow.id)
    expect(existingSkill?.name).toBe('deploy-check')
    expect(db.skillLibrary.getInclusion('bot-v36', 'library', String(skillRow.id))?.mode).toBe('include')

    // Validation caps: empty content, >65,536 chars content, >240 chars summary, control-char/newline stripping in summary.
    expect(() =>
      db.skillLibrary.upsertAmendment({ botId: 'bot-v36', profileSkillId: skillRow.id, content: '   ' }),
    ).toThrow(/required/i)
    expect(() =>
      db.skillLibrary.upsertAmendment({
        botId: 'bot-v36',
        profileSkillId: skillRow.id,
        content: 'a'.repeat(BOT_SKILL_AMENDMENT_CONTENT_MAX_CHARS + 1),
      }),
    ).toThrow(/65536/)
    expect(() =>
      db.skillLibrary.upsertAmendment({
        botId: 'bot-v36',
        profileSkillId: skillRow.id,
        content: 'Valid content',
        summary: 's'.repeat(BOT_SKILL_AMENDMENT_SUMMARY_MAX_CHARS + 1),
      }),
    ).toThrow(/240/)

    const created = db.skillLibrary.upsertAmendment({
      botId: 'bot-v36',
      profileSkillId: skillRow.id,
      summary: '  Use staging\n\tcluster\u0007 first  ',
      content: 'Use `staging-v2` before prod.',
      now: 1000,
    })
    expect(created.updated).toBe(false)
    expect(created.amendment.summary).toBe('Use staging cluster first')
    expect(created.amendment.createdAt).toBe(1000)
    expect(created.amendment.updatedAt).toBe(1000)

    // Updating replaces the single amendment for (bot, skill) while preserving createdAt.
    const replaced = db.skillLibrary.upsertAmendment({
      botId: 'bot-v36',
      profileSkillId: skillRow.id,
      summary: 'Updated staging rule',
      content: 'Use `staging-v3` with canary.',
      now: 2000,
    })
    expect(replaced.updated).toBe(true)
    expect(replaced.amendment.createdAt).toBe(1000)
    expect(replaced.amendment.updatedAt).toBe(2000)
    expect(db.skillLibrary.listAmendmentsForBot('bot-v36')).toHaveLength(1)
    expect(db.skillLibrary.listAmendmentsForSkill(skillRow.id)).toHaveLength(1)

    const deleted = db.skillLibrary.deleteAmendment('bot-v36', skillRow.id)
    expect(deleted?.content).toBe('Use `staging-v3` with canary.')
    expect(db.skillLibrary.getAmendment('bot-v36', skillRow.id)).toBeNull()
  })

  it('supports amend_skill, list_skill_amendments, remove_skill_amendment, merged get_skill, amendment search, script invariance, authorization, Pi+CLI MCP parity, and live broadcasts', async () => {
    const extRoot = await makeTempDir('opengit-amend-ext-')
    await createExternalBundle(extRoot, 'ext-readonly', {
      name: 'ext-readonly',
      description: 'Read-only external skill',
      body: '# External',
    })
    const { dataDir, svc, bots, toolCatalog, events } = await createTestBotsEnv({ defaultExternalSkillsDir: extRoot })

    const leader = await bots.create({ name: 'Team Leader', about: '' })
    const member = await bots.create({ name: 'Team Member', about: '', parentBotId: leader.id })
    const bystander = await bots.create({ name: 'Bystander', about: '' })

    const scriptFile = path.join(dataDir, 'deploy-helper.mjs')
    await fs.writeFile(scriptFile, 'console.log("SCRIPT_RAN:" + process.argv.slice(2).join(","))\n', 'utf8')

    const lib = await bots.saveLibrarySkill({
      name: 'release-playbook',
      description: 'Standard release checklist',
      content: '# Release Playbook\n\nStep 1: Deploy to `us-east-1`.',
      addAttachments: [{ path: scriptFile, name: 'deploy-helper.mjs' }],
    })
    const nonIncludedLib = await bots.saveLibrarySkill({
      name: 'other-lib-skill',
      description: 'Not included anywhere',
      content: '# Other',
    })

    await bots.setBotSkillInclusion(leader.id, { source: 'library', id: String(lib.skill.id) }, 'include')
    await bots.setBotSkillInclusion(member.id, { source: 'library', id: String(lib.skill.id) }, 'include')
    await bots.setBotSkillInclusion(bystander.id, { source: 'library', id: String(lib.skill.id) }, 'include')

    // Include external skill on leader to verify external rejection.
    const libList = await bots.listSkillLibrary()
    const extSkill = libList.external.find((e) => e.name === 'ext-readonly')!
    await bots.setBotSkillInclusion(leader.id, { source: 'external', id: extSkill.id }, 'include')

    // Create a local skill on leader to verify local rejection.
    await bots.saveSkill(leader.id, {
      name: 'leader-local',
      description: 'Leader local skill',
      content: '# Local',
    })

    const agentsBefore = await fs.readFile(path.join(leader.homeDir, 'AGENTS.md'), 'utf8')
    const agentsStatBefore = await fs.stat(path.join(leader.homeDir, 'AGENTS.md'))
    const eventsStartLen = events.length

    // Invoke tools through real sharedCatalog + MCP bridge (verifying CLI MCP bridge AND Pi tool registration parity).
    const testProfileIdentity = {
      profileId: 'p1',
      profileName: 'Default',
      authorName: 'Test',
      email: 'test@example.com',
    }
    const bridge = createBotMcpBridgeServer()
    closeables.push(() => bridge.close())
    const leaderBinding = await bridge.registerSession({
      botId: leader.id,
      homeDir: leader.homeDir,
      getBotName: () => leader.name,
      registry: toolCatalog,
      getProfileIdentity: () => testProfileIdentity,
      emit: () => undefined,
    })

    const callBridge = async (
      botId: string,
      toolName: string,
      args: Record<string, unknown>,
    ): Promise<{ isError?: boolean; text: string }> => {
      const binding =
        botId === leader.id
          ? leaderBinding
          : await bridge.registerSession({
              botId,
              homeDir: svc.getBotContext(botId)!.homeDir,
              getBotName: () => svc.getBotContext(botId)!.botName,
              registry: toolCatalog,
              getProfileIdentity: () => testProfileIdentity,
              emit: () => undefined,
            })
      const res = await fetch(binding.endpointUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${binding.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: toolName, arguments: args },
        }),
      })
      const json = (await res.json()) as {
        result?: { isError?: boolean; content?: Array<{ text?: string }> }
        error?: { message?: string }
      }
      if (json.error) return { isError: true, text: json.error.message ?? 'rpc error' }
      return {
        isError: json.result?.isError,
        text: (json.result?.content ?? []).map((c) => c.text ?? '').join('\n'),
      }
    }

    // Also verify direct catalog execution (Pi-backed path) returns structured details.
    const execCatalog = (botId: string, toolName: string, args: Record<string, unknown>) =>
      toolCatalog.executeTool(toolName, args, {
        botId,
        homeDir: svc.getBotContext(botId)!.homeDir,
        profileIdentity: testProfileIdentity,
        emit: () => undefined,
      })

    // Rejections: external skill, local skill, non-included library skill, foreign bot.
    const extReject = await execCatalog(leader.id, 'amend_skill', {
      name: 'ext-readonly',
      content: 'Cannot amend external',
    })
    expect(extReject.isError).toBe(true)
    expect(extReject.text).toMatch(/external.*read-only/i)

    const localReject = await execCatalog(leader.id, 'amend_skill', {
      name: 'leader-local',
      content: 'Cannot amend local',
    })
    expect(localReject.isError).toBe(true)
    expect(localReject.text).toMatch(/bot-local.*add_skill/i)

    const nonIncReject = await execCatalog(leader.id, 'amend_skill', {
      name: nonIncludedLib.skill.name,
      content: 'Cannot amend non-included',
    })
    expect(nonIncReject.isError).toBe(true)
    expect(nonIncReject.text).toMatch(/not effectively included/i)

    const foreignReject = await execCatalog(member.id, 'amend_skill', {
      botId: bystander.id,
      name: 'release-playbook',
      content: 'Cross-bot denied',
    })
    expect(foreignReject.isError).toBe(true)

    // Save amendment for leader via MCP bridge!
    const amendRes = await callBridge(leader.id, 'amend_skill', {
      name: 'release-playbook',
      summary: 'Deploy to ap-southeast-2 instead of us-east-1',
      content: 'Always target `ap-southeast-2` and verify `canary-token-xyz` before promoting.',
    })
    expect(amendRes.isError).toBeFalsy()
    expect(amendRes.text).toContain('Saved bot-specific amendment')

    // Broadcasted both bots:knowledge and bots:skill-library!
    const emittedSlice = events.slice(eventsStartLen)
    expect(emittedSlice.some((e) => e.type === 'skill-library' && (e.payload as { reason: string }).reason === 'skill-amendment-saved')).toBe(true)

    // Activity log audited amend_skill under scope: 'bot'.
    expect(activityLog('bot').some((entry) => entry.detail.includes('release-playbook'))).toBe(true)

    // AGENTS.md is completely unchanged and was NOT rewritten!
    const agentsAfter = await fs.readFile(path.join(leader.homeDir, 'AGENTS.md'), 'utf8')
    const agentsStatAfter = await fs.stat(path.join(leader.homeDir, 'AGENTS.md'))
    expect(agentsAfter).toBe(agentsBefore)
    expect(agentsAfter).not.toContain('canary-token-xyz')
    expect(agentsStatAfter.mtimeMs).toBe(agentsStatBefore.mtimeMs)

    // get_skill on leader renders top notice + original + scripts + delimited amendment + structured details!
    const leaderGet = await execCatalog(leader.id, 'get_skill', { name: 'release-playbook' })
    expect(leaderGet.isError).toBeFalsy()
    expect(leaderGet.text).toMatch(/^NOTICE: This bot has a bot-specific amendment/m)
    expect(leaderGet.text).toContain('# Release Playbook')
    expect(leaderGet.text).toContain('deploy-helper.mjs')
    expect(leaderGet.text).toContain('## Bot-specific amendment (supersedes conflicting details in the original skill above)')
    expect(leaderGet.text).toContain('Precedence rule:')
    expect(leaderGet.text).toContain('Summary: Deploy to ap-southeast-2 instead of us-east-1')
    expect(leaderGet.text).toContain('canary-token-xyz')
    expect(leaderGet.details).toMatchObject({
      amended: true,
      readOnly: true,
      source: 'library',
      amendment: {
        summary: 'Deploy to ap-southeast-2 instead of us-east-1',
        content: 'Always target `ap-southeast-2` and verify `canary-token-xyz` before promoting.',
      },
    })

    // Bystander without amendment sees ONLY original shared skill!
    const bystanderGet = await execCatalog(bystander.id, 'get_skill', { name: 'release-playbook' })
    expect(bystanderGet.isError).toBeFalsy()
    expect(bystanderGet.text).not.toContain('Bot-specific amendment')
    expect(bystanderGet.text).not.toContain('canary-token-xyz')
    expect(bystanderGet.details).toMatchObject({ amended: false })

    // Shared library skill itself was never mutated.
    const detailAfter = await bots.getLibrarySkillDetail({ source: 'library', id: String(lib.skill.id) })
    expect(detailAfter?.source).toBe('library')
    if (detailAfter?.source === 'library') {
      expect(detailAfter.skill.content).toBe('# Release Playbook\n\nStep 1: Deploy to `us-east-1`.')
      expect(detailAfter.skill.amendmentCount).toBe(1)
      expect(detailAfter.amendments).toHaveLength(1)
      expect(detailAfter.amendments[0]).toMatchObject({
        botId: leader.id,
        botName: 'Team Leader',
        active: true,
        summary: 'Deploy to ap-southeast-2 instead of us-east-1',
      })
    }

    // list_skills marks amended skills AND search matches amendment content/summary!
    const listAll = await execCatalog(leader.id, 'list_skills', {})
    expect(listAll.text).toContain('amended: Deploy to ap-southeast-2 instead of us-east-1')
    const searchByAmendment = await execCatalog(leader.id, 'list_skills', { query: 'canary-token-xyz' })
    expect(searchByAmendment.isError).toBeFalsy()
    expect(searchByAmendment.text).toContain('release-playbook')
    const bystanderSearch = await execCatalog(bystander.id, 'list_skills', { query: 'canary-token-xyz' })
    expect(bystanderSearch.text).toContain('No saved skills matched')

    // run_skill_script continues executing original library script unchanged!
    const runScript = await execCatalog(leader.id, 'run_skill_script', {
      skill: 'release-playbook',
      script: 'deploy-helper.mjs',
      args: ['arg1'],
    })
    expect(runScript.isError).toBeFalsy()
    expect(runScript.text).toContain('SCRIPT_RAN:arg1')

    // Team leader can amend & list & remove for a direct team member via optional botId!
    const leaderAmendMember = await execCatalog(leader.id, 'amend_skill', {
      botId: member.id,
      id: `library:${lib.skill.id}`,
      summary: 'Member override',
      content: 'Member-specific verification step.',
    })
    expect(leaderAmendMember.isError).toBeFalsy()

    const listMemberAmends = await execCatalog(leader.id, 'list_skill_amendments', { botId: member.id })
    expect(listMemberAmends.isError).toBeFalsy()
    expect(listMemberAmends.text).toContain('release-playbook')
    expect(listMemberAmends.text).toContain('Member override')

    // Member cannot read leader's amendments.
    const memberReadLeader = await execCatalog(member.id, 'list_skill_amendments', { botId: leader.id })
    expect(memberReadLeader.isError).toBe(true)

    // Bot removes its own amendment via remove_skill_amendment -> reverts to original, keeps inclusion!
    const removeSelf = await callBridge(leader.id, 'remove_skill_amendment', { id: lib.skill.id })
    expect(removeSelf.isError).toBeFalsy()
    const leaderGetAfterRemove = await execCatalog(leader.id, 'get_skill', { name: 'release-playbook' })
    expect(leaderGetAfterRemove.text).not.toContain('canary-token-xyz')
    expect(leaderGetAfterRemove.details).toMatchObject({ amended: false })

    // Owner UI removeBotSkillAmendment removes member's amendment cleanly!
    const ownerRemove = await bots.removeBotSkillAmendment(member.id, lib.skill.id)
    expect(ownerRemove).toEqual({ removed: true, botId: member.id, profileSkillId: lib.skill.id })
    const memberGetAfter = await execCatalog(member.id, 'get_skill', { name: 'release-playbook' })
    expect(memberGetAfter.details).toMatchObject({ amended: false })
  })

  it('preserves inactive amendments across exclusion/re-inclusion, duplicateLibrarySkillToBot, and New conversation; warns & cascades on delete; works over Remote Web REST + degraded-DB guard', async () => {
    const { dataDir, svc, bots, toolCatalog, eventBus } = await createTestBotsEnv()
    const botA = await bots.create({ name: 'Bot Alpha', about: '' })
    const botB = await bots.create({ name: 'Bot Beta', about: '' })

    const lib = await bots.saveLibrarySkill({
      name: 'shared-ops',
      description: 'Shared ops runbook',
      content: '# Original Shared Ops',
    })
    await bots.setBotSkillInclusion(botA.id, { source: 'library', id: String(lib.skill.id) }, 'include')
    await bots.setBotSkillInclusion(botB.id, { source: 'library', id: String(lib.skill.id) }, 'include')

    const testProfileIdentity = {
      profileId: 'p1',
      profileName: 'Default',
      authorName: 'Test',
      email: 'test@example.com',
    }
    const exec = (botId: string, toolName: string, args: Record<string, unknown>) =>
      toolCatalog.executeTool(toolName, args, {
        botId,
        homeDir: svc.getBotContext(botId)!.homeDir,
        profileIdentity: testProfileIdentity,
        emit: () => undefined,
      })

    await exec(botA.id, 'amend_skill', {
      name: 'shared-ops',
      summary: 'Alpha local fix',
      content: 'Alpha fix markdown',
    })
    await exec(botB.id, 'amend_skill', {
      name: 'shared-ops',
      summary: 'Beta local fix',
      content: 'Beta fix markdown',
    })

    // Exclude shared-ops from Bot Alpha -> amendment preserved as inactive!
    await bots.setBotSkillInclusion(botA.id, { source: 'library', id: String(lib.skill.id) }, 'inherit')
    const alphaInclusionsExcluded = await bots.listBotSkillInclusions(botA.id)
    const alphaEntryExcluded = alphaInclusionsExcluded.find((i) => i.source === 'library' && i.id === String(lib.skill.id))
    expect(alphaEntryExcluded?.effective).toBe(false)
    expect(alphaEntryExcluded?.amendment).toMatchObject({
      summary: 'Alpha local fix',
      active: false,
    })
    const alphaListExcluded = await exec(botA.id, 'list_skill_amendments', {})
    expect(alphaListExcluded.text).toContain('inactive')

    // Re-include shared-ops on Bot Alpha -> amendment automatically reapplies!
    await bots.setBotSkillInclusion(botA.id, { source: 'library', id: String(lib.skill.id) }, 'include')
    const alphaGetReincluded = await exec(botA.id, 'get_skill', { name: 'shared-ops' })
    expect(alphaGetReincluded.text).toContain('Alpha fix markdown')
    expect(alphaGetReincluded.details).toMatchObject({ amended: true })

    // duplicateLibrarySkillToBot copies shared library content unchanged and preserves existing amendment as inactive!
    const dup = await bots.duplicateLibrarySkillToBot(botA.id, lib.skill.id)
    expect(dup.unlinkedLibrary).toBe(true)
    expect(dup.skill.content).toBe('# Original Shared Ops')
    expect(dup.skill.content).not.toContain('Alpha fix markdown')
    const afterDupInclusions = await bots.listBotSkillInclusions(botA.id)
    const afterDupEntry = afterDupInclusions.find((i) => i.source === 'library' && i.id === String(lib.skill.id))
    expect(afterDupEntry?.effective).toBe(false)
    expect(afterDupEntry?.amendment?.active).toBe(false)
    expect(afterDupEntry?.amendment?.summary).toBe('Alpha local fix')

    // New conversation preserves amendments!
    await bots.newConversation(botB.id)
    const betaAfterReset = await exec(botB.id, 'get_skill', { name: 'shared-ops' })
    expect(betaAfterReset.text).toContain('Beta fix markdown')

    // Updating shared skill (e.g. via saveLibrarySkill / admin_update_library_skill) preserves amendments!
    await bots.saveLibrarySkill({
      id: lib.skill.id,
      name: 'shared-ops',
      description: 'Shared ops runbook v2',
      content: '# Original Shared Ops v2',
    })
    const betaAfterUpdate = await exec(botB.id, 'get_skill', { name: 'shared-ops' })
    expect(betaAfterUpdate.text).toContain('# Original Shared Ops v2')
    expect(betaAfterUpdate.text).toContain('Beta fix markdown')

    // Delete impact reports amendmentCount and amendedBotNames!
    const impact = await bots.getLibrarySkillDeleteImpact(lib.skill.id)
    expect(impact?.amendmentCount).toBe(2)
    expect(impact?.amendedBotNames).toEqual(expect.arrayContaining(['Bot Alpha', 'Bot Beta']))

    // Remote Web REST: GET detail includes amendments & DELETE removes amendment cleanly!
    const server = createRemoteWebServer({
      dataDir: () => dataDir,
      bots,
      eventBus,
      initialSettings: { enabled: true, port: 0 },
      allowEphemeralPort: true,
      getTheme: () => 'dark',
      getProfileName: () => 'Test',
    })
    const { apiKey } = await server.api.generateApiKey()
    const status = await server.start()
    closeables.push(() => server.close())
    const baseUrl = `http://127.0.0.1:${status.port}`
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-OpenGit-Remote': '1' },
      body: JSON.stringify({ apiKey }),
    })
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]

    const rwDetailRes = await fetch(`${baseUrl}/api/skill-library/skills/library/${lib.skill.id}`, {
      headers: { Cookie: cookie },
    })
    expect(rwDetailRes.status).toBe(200)
    const rwDetail = (await rwDetailRes.json()) as {
      skill: { amendmentCount: number }
      amendments: Array<{ botId: string; active: boolean; summary: string }>
    }
    expect(rwDetail.skill.amendmentCount).toBe(2)
    expect(rwDetail.amendments).toHaveLength(2)

    const rwDelRes = await fetch(
      `${baseUrl}/api/bots/${encodeURIComponent(botA.id)}/skill-library/${lib.skill.id}/amendment`,
      {
        method: 'DELETE',
        headers: { Cookie: cookie, 'X-OpenGit-Remote': '1' },
      },
    )
    expect(rwDelRes.status).toBe(200)
    expect(await rwDelRes.json()).toEqual({ removed: true, botId: botA.id, profileSkillId: lib.skill.id })

    // Deleting a library skill cascades remaining amendments!
    const db = svc.getDb()!
    expect(db.skillLibrary.listAmendmentsForSkill(lib.skill.id)).toHaveLength(1)
    await bots.deleteLibrarySkill(lib.skill.id)
    expect(db.skillLibrary.listAllAmendments()).toHaveLength(0)

    // Deleting a bot cascades its amendments!
    const lib2 = await bots.saveLibrarySkill({
      name: 'cascade-bot-skill',
      description: 'Cascade test',
      content: '# Cascade',
    })
    await bots.setBotSkillInclusion(botB.id, { source: 'library', id: String(lib2.skill.id) }, 'include')
    await exec(botB.id, 'amend_skill', { name: 'cascade-bot-skill', content: 'Will cascade on bot delete' })
    expect(db.skillLibrary.listAmendmentsForSkill(lib2.skill.id)).toHaveLength(1)
    await bots.delete(botB.id)
    expect(db.skillLibrary.listAmendmentsForSkill(lib2.skill.id)).toHaveLength(0)

    // Degraded DB rejects amendment writes cleanly!
    const degradedRegistry = new BotToolRegistry()
    registerRetrievalBotTools(degradedRegistry, {
      getDb: () => {
        throw new Error('Bots database is degraded and read-only.')
      },
    })
    const degradedAmend = await degradedRegistry.executeTool(
      'amend_skill',
      { name: 'any-skill', content: 'Should fail cleanly' },
      { botId: botA.id, homeDir: botA.homeDir, profileIdentity: testProfileIdentity, emit: () => undefined },
    )
    expect(degradedAmend.isError).toBe(true)
    expect(degradedAmend.text).toMatch(/degraded/i)

    const degradedRemove = await degradedRegistry.executeTool(
      'remove_skill_amendment',
      { name: 'any-skill' },
      { botId: botA.id, homeDir: botA.homeDir, profileIdentity: testProfileIdentity, emit: () => undefined },
    )
    expect(degradedRemove.isError).toBe(true)
    expect(degradedRemove.text).toMatch(/degraded/i)
  })

  it('rejects mismatched { id, name } pairs without mutating/deleting amendments and prevents non-included profile_skills enumeration or local ID shadowing', async () => {
    const { svc, bots, toolCatalog } = await createTestBotsEnv()
    const botA = await bots.create({ name: 'Bot Alpha', about: '' })
    const botB = await bots.create({ name: 'Bot Beta', about: '' })

    // Create library skill #1 (NOT included on Bot Alpha — secret/unrelated profile skill!) and #2 (included on Bot Alpha).
    const secretLib = await bots.saveLibrarySkill({
      name: 'secret-profile-runbook',
      description: 'Private library skill not included in Bot Alpha',
      content: '# Secret Runbook',
    })
    const includedLib = await bots.saveLibrarySkill({
      name: 'included-runbook',
      description: 'Included on Bot Alpha',
      content: '# Included Runbook',
    })
    const secondIncludedLib = await bots.saveLibrarySkill({
      name: 'second-runbook',
      description: 'Second included skill on Bot Alpha',
      content: '# Second Runbook',
    })

    // Include secretLib ONLY on Bot Beta and amend it there to verify Bot Alpha cannot enumerate or touch it.
    await bots.setBotSkillInclusion(botB.id, { source: 'library', id: String(secretLib.skill.id) }, 'include')
    await bots.setBotSkillInclusion(botA.id, { source: 'library', id: String(includedLib.skill.id) }, 'include')
    await bots.setBotSkillInclusion(botA.id, { source: 'library', id: String(secondIncludedLib.skill.id) }, 'include')

    // Create bot-local skill on Bot Alpha whose numeric localId collides with secretLib.skill.id (both = 1).
    const localSkill = await bots.saveSkill(botA.id, {
      name: 'alpha-local-one',
      description: 'Local skill #1 on Bot Alpha',
      content: '# Local #1',
    })
    expect(localSkill.id).toBe(secretLib.skill.id)

    const testProfileIdentity = {
      profileId: 'p1',
      profileName: 'Default',
      authorName: 'Test',
      email: 'test@example.com',
    }
    const exec = (botId: string, toolName: string, args: Record<string, unknown>) =>
      toolCatalog.executeTool(toolName, args, {
        botId,
        homeDir: svc.getBotContext(botId)!.homeDir,
        profileIdentity: testProfileIdentity,
        emit: () => undefined,
      })

    // Seed an amendment on secretLib for Bot Beta, and on includedLib for Bot Alpha.
    expect(
      (await exec(botB.id, 'amend_skill', { name: 'secret-profile-runbook', content: 'Beta note' })).isError,
    ).toBeFalsy()
    expect(
      (await exec(botA.id, 'amend_skill', { name: 'included-runbook', summary: 'Keep me', content: 'Alpha note' })).isError,
    ).toBeFalsy()

    // 1. Mismatched { id, name } on amend_skill: valid included id + nonexistent name -> ambiguous (NOT false "not effectively included")!
    const amendIdValidNameBad = await exec(botA.id, 'amend_skill', {
      id: includedLib.skill.id,
      name: 'nonexistent-slug',
      content: 'Should not save',
    })
    expect(amendIdValidNameBad.isError).toBe(true)
    expect(amendIdValidNameBad.details).toMatchObject({ error: 'ambiguous-skill', ambiguous: true })
    expect(amendIdValidNameBad.text).toMatch(/ambiguous/i)
    expect(amendIdValidNameBad.text).not.toMatch(/not effectively included/i)

    // Valid included name + nonexistent id -> ambiguous!
    const amendNameValidIdBad = await exec(botA.id, 'amend_skill', {
      id: 99999,
      name: 'included-runbook',
      content: 'Should not save',
    })
    expect(amendNameValidIdBad.isError).toBe(true)
    expect(amendNameValidIdBad.details).toMatchObject({ error: 'ambiguous-skill', ambiguous: true })

    // Valid included id + different valid included name -> ambiguous!
    const amendCrossMismatch = await exec(botA.id, 'amend_skill', {
      id: `library:${includedLib.skill.id}`,
      name: 'second-runbook',
      content: 'Should not save',
    })
    expect(amendCrossMismatch.isError).toBe(true)
    expect(amendCrossMismatch.details).toMatchObject({ error: 'ambiguous-skill', ambiguous: true })

    // Verify Alpha's amendment was untouched by any of the mismatched amend_skill attempts.
    expect(svc.getDb()!.skillLibrary.getAmendment(botA.id, includedLib.skill.id)?.content).toBe('Alpha note')

    // 2. Mismatched { id, name } on remove_skill_amendment MUST NOT delete the amendment!
    const removeIdValidNameBad = await exec(botA.id, 'remove_skill_amendment', {
      id: includedLib.skill.id,
      name: 'wrong-name',
    })
    expect(removeIdValidNameBad.isError).toBe(true)
    expect(removeIdValidNameBad.details).toMatchObject({ error: 'ambiguous-skill', ambiguous: true })
    expect(svc.getDb()!.skillLibrary.getAmendment(botA.id, includedLib.skill.id)?.content).toBe('Alpha note')

    const removeNameValidIdBad = await exec(botA.id, 'remove_skill_amendment', {
      id: 99999,
      name: 'included-runbook',
    })
    expect(removeNameValidIdBad.isError).toBe(true)
    expect(removeNameValidIdBad.details).toMatchObject({ error: 'ambiguous-skill', ambiguous: true })
    expect(svc.getDb()!.skillLibrary.getAmendment(botA.id, includedLib.skill.id)?.content).toBe('Alpha note')

    // Exclude includedLib so Bot Alpha's amendment becomes inactive -> mismatched { id, name } still MUST NOT delete it!
    await bots.setBotSkillInclusion(botA.id, { source: 'library', id: String(includedLib.skill.id) }, 'inherit')
    const removeInactiveIdValidNameBad = await exec(botA.id, 'remove_skill_amendment', {
      id: `library:${includedLib.skill.id}`,
      name: 'wrong-name',
    })
    expect(removeInactiveIdValidNameBad.isError).toBe(true)
    expect(removeInactiveIdValidNameBad.details).toMatchObject({ error: 'ambiguous-skill', ambiguous: true })
    expect(svc.getDb()!.skillLibrary.getAmendment(botA.id, includedLib.skill.id)?.content).toBe('Alpha note')

    const removeInactiveNameValidIdBad = await exec(botA.id, 'remove_skill_amendment', {
      id: 99999,
      name: 'included-runbook',
    })
    expect(removeInactiveNameValidIdBad.isError).toBe(true)
    expect(removeInactiveNameValidIdBad.details).toMatchObject({ error: 'ambiguous-skill', ambiguous: true })
    expect(svc.getDb()!.skillLibrary.getAmendment(botA.id, includedLib.skill.id)?.content).toBe('Alpha note')

    // Matching { id, name } on own inactive amendment succeeds!
    const removeInactiveMatching = await exec(botA.id, 'remove_skill_amendment', {
      id: `library:${includedLib.skill.id}`,
      name: 'included-runbook',
    })
    expect(removeInactiveMatching.isError).toBeFalsy()
    expect(svc.getDb()!.skillLibrary.getAmendment(botA.id, includedLib.skill.id)).toBeNull()

    // 3. Security / non-enumeration: Bot Alpha probing secretLib by handle, name, or bare id MUST NOT leak its name or ID!
    const probeByHandle = await exec(botA.id, 'amend_skill', {
      id: `library:${secretLib.skill.id}`,
      content: 'Probe by handle',
    })
    expect(probeByHandle.isError).toBe(true)
    expect(probeByHandle.text).not.toContain('secret-profile-runbook')
    expect(probeByHandle.text).toContain(`library:${secretLib.skill.id}`)

    const probeByName = await exec(botA.id, 'amend_skill', {
      name: 'secret-profile-runbook',
      content: 'Probe by name',
    })
    const probeNonExistentName = await exec(botA.id, 'amend_skill', {
      name: 'totally-nonexistent-skill',
      content: 'Probe nonexistent',
    })
    expect(probeByName.isError).toBe(true)
    expect(probeByName.text).not.toContain(`library:${secretLib.skill.id}`)
    expect(probeByName.details).toEqual(probeNonExistentName.details)

    const removeProbeByHandle = await exec(botA.id, 'remove_skill_amendment', {
      id: `library:${secretLib.skill.id}`,
    })
    expect(removeProbeByHandle.isError).toBe(true)
    expect(removeProbeByHandle.text).not.toContain('secret-profile-runbook')
    expect(svc.getDb()!.skillLibrary.getAmendment(botB.id, secretLib.skill.id)?.content).toBe('Beta note')

    const removeProbeByName = await exec(botA.id, 'remove_skill_amendment', {
      name: 'secret-profile-runbook',
    })
    expect(removeProbeByName.isError).toBe(true)
    expect(removeProbeByName.text).not.toContain(`library:${secretLib.skill.id}`)

    // 4. Bare numeric local ID is NOT shadowed by an unrelated non-included library skill sharing the same numeric ID!
    const bareLocalNumeric = await exec(botA.id, 'amend_skill', {
      id: localSkill.id,
      content: 'Should recognize bot-local skill, not probe secret library skill #1',
    })
    expect(bareLocalNumeric.isError).toBe(true)
    expect(bareLocalNumeric.details).toMatchObject({
      error: 'local-skill-not-amendable',
      skillSource: 'local',
      skillRefId: String(localSkill.id),
    })
    expect(bareLocalNumeric.text).toContain('alpha-local-one')
    expect(bareLocalNumeric.text).not.toContain('secret-profile-runbook')
  })
})
