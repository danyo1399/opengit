import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openSqliteConnection } from '../src/main/db/sqlite'
import { createBotsApi } from '../src/main/bots'
import { createBotMcpBridgeServer } from '../src/main/botMcpBridge'
import { BotToolRegistry, defaultBotProfileIdentity, type BotToolContext } from '../src/main/botToolRegistry'
import { BOTS_MIGRATIONS, BOTS_SCHEMA_VERSION, openBotsDb } from '../src/main/botsDb'
import { BOT_RETRIEVAL_TOOL_NAMES, registerRetrievalBotTools } from '../src/main/botTools'
import { createEventBus } from '../src/main/events'
import { createRemoteWebServer } from '../src/main/remoteWebServer'
import { migrateDatabase } from '../src/main/db/migrator'
import { toolInput, toolSummary } from '../src/shared/agentChat'
import {
  BOT_MEMORY_TAG_MAX_CHARS,
  isValidBotKnowledgeKind,
  memoryContentError,
  memoryTitleError,
  normalizeMemoryTagKey,
  normalizeMemoryTitleKey,
  parseMemoryWikilinkHref,
  preprocessMemoryWikilinksForMarkdown,
  resolveMemoryOutgoingLinks,
  rewriteMemoryWikilinks,
  scanMemoryWikilinks,
  unwrapWikilinkTarget,
  validateMemoryTag,
  type BotKnowledgeItem,
} from '../src/shared/bots'
import {
  findActiveMemory,
  findActiveSkill,
  initialKnowledgeViewMode,
  knowledgeModeAfterCancel,
  knowledgeModeAfterSave,
  openEditMemoryEditor,
  openMemoryDetail,
  openNewMemoryEditor,
  reconcileKnowledgeViewMode,
} from '../src/renderer/src/components/bots/botKnowledgeState'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
})

async function makeTempDir(prefix = 'og-bot-mem-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

function makeBotRecord(id: string, name: string, parentBotId: string | null = null) {
  return {
    id,
    name,
    about: `${name} description`,
    parentBotId,
    groupId: null,
    model: null,
    reasoningEffort: null,
    backend: 'pi' as const,
    cliHarnessId: null,
    cliModel: null,
    cliReasoningEffort: null,
    cliSessionId: null,
    cliLaunchConfig: null,
    settings: { showThinkingAndTools: false },
    mcpServers: [],
    piSessionFile: null,
    greeted: true,
    lastMessage: '',
    lastMessageAt: null,
    unread: 0,
    pinned: false,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  }
}

function makeCtx(botId: string, botName = botId): BotToolContext {
  return {
    botId,
    botName,
    homeDir: os.tmpdir(),
    profileIdentity: defaultBotProfileIdentity(),
    emit: () => undefined,
  }
}

describe('Memory normalization, tag validation, and shared code-aware wikilink scanner', () => {
  it('normalizes memory titles with NFKC, trim, whitespace collapse, and lowercase', () => {
    expect(normalizeMemoryTitleKey('  Auth   Flow  ')).toBe('auth flow')
    expect(normalizeMemoryTitleKey('Ａｕｔｈ\tFlow')).toBe('auth flow')
    expect(normalizeMemoryTitleKey('café')).toBe(normalizeMemoryTitleKey('cafe\u0301'))
    expect(memoryTitleError('')).toBeTruthy()
    expect(memoryTitleError('   ')).toBeTruthy()
    expect(memoryTitleError('Line 1\nLine 2')).toBeTruthy()
    expect(memoryTitleError('Valid Title')).toBeNull()
    expect(memoryContentError('   ')).toBeTruthy()
    expect(memoryContentError('# Hello')).toBeNull()
    expect(isValidBotKnowledgeKind('memory')).toBe(true)
    expect(isValidBotKnowledgeKind('rule')).toBe(true)
    expect(isValidBotKnowledgeKind('skill')).toBe(true)
    expect(isValidBotKnowledgeKind('other')).toBe(false)
  })

  it('validates and normalizes tags per FR-4 (optional #, casing preserved, 48-char cap, no commas/newlines)', () => {
    expect(validateMemoryTag('#Backend  Ops')).toEqual({
      ok: true,
      name: 'Backend Ops',
      normalizedName: 'backend ops',
    })
    expect(validateMemoryTag('  #Ｆｒｏｎｔｅｎｄ  ')).toEqual({
      ok: true,
      name: 'Ｆｒｏｎｔｅｎｄ',
      normalizedName: 'frontend',
    })
    expect(validateMemoryTag('a'.repeat(BOT_MEMORY_TAG_MAX_CHARS)).ok).toBe(true)
    expect(validateMemoryTag('a'.repeat(BOT_MEMORY_TAG_MAX_CHARS + 1)).ok).toBe(false)
    expect(validateMemoryTag('bad,tag').ok).toBe(false)
    expect(validateMemoryTag('bad\ntag').ok).toBe(false)
    expect(validateMemoryTag('bad\rtag').ok).toBe(false)
    expect(validateMemoryTag('#   ').ok).toBe(false)
    expect(normalizeMemoryTagKey('  #Back   End  ')).toBe('back end')
    expect(unwrapWikilinkTarget('[[Auth Flow|login]]')).toBe('Auth Flow')
    expect(unwrapWikilinkTarget('[[Auth Flow]]')).toBe('Auth Flow')
    expect(unwrapWikilinkTarget('Auth Flow')).toBe('Auth Flow')
  })

  it('scans wikilinks while skipping fenced code blocks, inline code spans, Bash [[ ... ]], and JS arrays', () => {
    const md = [
      'See: [[Auth Flow]] and ([[Deploy Guide|prod deploy]]) and [[my_doc_name]] and [[Deploy (Prod)]].',
      'Also [[Plan, Build, and Ship]] works as a prose title.',
      'Escaped \\[[Not A Link]] and empty [[]] and [[   ]] and [[|Label]] and [[Target|]] and [[[Triple]]].',
      'Multiline [[Line One',
      'Line Two]] is rejected.',
      'Inline code `[[Inline Code]]` and ``[[Double Tick `Link`]]`` are skipped.',
      'Bash tests: [[ -f /etc/hosts ]] and [[ "$a" == "$b" ]] and if [[ $ready ]]; then echo ok; fi',
      'JS arrays: [[1, 2]] and [[1, 2], [3, 4]] and [[\'a\', \'b\']] and [["x"]] and const m = [[foo, bar]].',
      '```bash',
      'if [[ -n "$VAR" ]]; then',
      '  echo "[[Inside Backtick Fence]]"',
      'fi',
      '```',
      '~~~markdown',
      '[[Inside Tilde Fence|ignored]]',
      '~~~',
      '> ```',
      '> [[Inside Blockquote Fence]]',
      '> ```',
      'After fences: [[Final Note]].',
    ].join('\n')

    const found = scanMemoryWikilinks(md)
    expect(found.map((m) => ({ target: m.target, label: m.label }))).toEqual([
      { target: 'Auth Flow', label: null },
      { target: 'Deploy Guide', label: 'prod deploy' },
      { target: 'my_doc_name', label: null },
      { target: 'Deploy (Prod)', label: null },
      { target: 'Plan, Build, and Ship', label: null },
      { target: 'Final Note', label: null },
    ])
  })

  it('resolves outgoing links, rewrites links on rename without touching code, and preprocesses Markdown safely', () => {
    const catalog: Pick<BotKnowledgeItem, 'id' | 'name' | 'kind'>[] = [
      { id: 10, name: 'Auth Flow', kind: 'memory' },
      { id: 11, name: 'Deploy (Prod)', kind: 'memory' },
      { id: 12, name: 'auth-skill', kind: 'skill' },
    ]
    const body = [
      'Check [[  auth   flow  ]], [[Auth Flow|login path]], [[Deploy (Prod)]], and [[Missing Doc]].',
      'Code `[[Auth Flow]]` stays literal.',
      '```md',
      '[[Auth Flow|code alias]]',
      '```',
    ].join('\n')

    const outgoing = resolveMemoryOutgoingLinks(body, catalog)
    expect(outgoing).toEqual([
      {
        raw: '[[  auth   flow  ]]',
        target: 'auth   flow',
        normalizedTarget: 'auth flow',
        label: null,
        status: 'resolved',
        resolvedId: 10,
        resolvedName: 'Auth Flow',
      },
      {
        raw: '[[Auth Flow|login path]]',
        target: 'Auth Flow',
        normalizedTarget: 'auth flow',
        label: 'login path',
        status: 'resolved',
        resolvedId: 10,
        resolvedName: 'Auth Flow',
      },
      {
        raw: '[[Deploy (Prod)]]',
        target: 'Deploy (Prod)',
        normalizedTarget: 'deploy (prod)',
        label: null,
        status: 'resolved',
        resolvedId: 11,
        resolvedName: 'Deploy (Prod)',
      },
      {
        raw: '[[Missing Doc]]',
        target: 'Missing Doc',
        normalizedTarget: 'missing doc',
        label: null,
        status: 'unresolved',
        resolvedId: null,
        resolvedName: null,
      },
    ])

    const rewritten = rewriteMemoryWikilinks(body, 'Auth Flow', 'OAuth2 Auth Flow')
    expect(rewritten.changed).toBe(true)
    expect(rewritten.rewrittenCount).toBe(2)
    expect(rewritten.content).toContain('Check [[OAuth2 Auth Flow]], [[OAuth2 Auth Flow|login path]], [[Deploy (Prod)]]')
    expect(rewritten.content).toContain('Code `[[Auth Flow]]` stays literal.')
    expect(rewritten.content).toContain('[[Auth Flow|code alias]]')

    const preprocessed = preprocessMemoryWikilinksForMarkdown(body)
    expect(preprocessed).toContain('[Deploy (Prod)](opengit-memory-link:Deploy%20%28Prod%29)')
    expect(preprocessed).toContain('`[[Auth Flow]]`')
    expect(parseMemoryWikilinkHref('opengit-memory-link:Deploy%20%28Prod%29')).toBe('Deploy (Prod)')
    expect(parseMemoryWikilinkHref('https://example.com')).toBeNull()
  })
})

describe('v29 -> v30 migration, memory store, tag integrity, and rename rewriting', () => {
  it('upgrades a real v29 database to v30 preserving existing rules and skills and adding tag tables/indexes', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'bots.sqlite')

    // Build a real v29 DB by running migrations 1..29.
    const raw = openSqliteConnection(dbPath)
    migrateDatabase(raw, {
      name: 'bots',
      migrations: BOTS_MIGRATIONS.filter((m) => m.version <= 29),
      backup: { mode: 'none' },
    })
    expect(Number(raw.prepare('PRAGMA user_version').get()?.user_version)).toBe(29)

    raw
      .prepare(
        `INSERT INTO bots (id, name, about, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
      )
      .run('bot-a', 'Bot A', 'Helper', 1000, 1000)
    raw
      .prepare(
        `INSERT INTO bot_knowledge (bot_id, kind, name, description, content, created_at, updated_at, last_used_at)
         VALUES (?, 'rule', NULL, NULL, 'Always run tests', 1000, 1000, 1000)`,
      )
      .run('bot-a')
    raw
      .prepare(
        `INSERT INTO bot_knowledge (bot_id, kind, name, description, content, created_at, updated_at, last_used_at)
         VALUES (?, 'skill', 'release-flow', 'Release checklist', '# Steps', 1000, 1000, 1000)`,
      )
      .run('bot-a')
    raw.exec("INSERT INTO bot_knowledge_fts(bot_knowledge_fts) VALUES('rebuild');")
    raw.close()

    // Now open via openBotsDb -> migrates v29 -> v30.
    const db = openBotsDb(dbPath)
    cleanups.push(() => db.close())

    expect(BOTS_SCHEMA_VERSION).toBe(38)
    expect(db.getSchemaVersion()).toBe(38)

    const rules = db.listKnowledge('bot-a', { kind: 'rule' })
    const skills = db.listKnowledge('bot-a', { kind: 'skill' })
    expect(rules).toHaveLength(1)
    expect(rules[0].content).toBe('Always run tests')
    expect(rules[0].tags).toBeUndefined()
    expect(skills).toHaveLength(1)
    expect(skills[0].name).toBe('release-flow')
    expect(skills[0].tags).toBeUndefined()

    db.verifyFtsIntegrity()

    // Verify tag tables, indexes, and triggers exist.
    const verify = openSqliteConnection(dbPath)
    cleanups.push(() => verify.close())
    const tables = verify
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'bot_knowledge_tag%' ORDER BY name")
      .all()
      .map((r) => String(r.name))
    expect(tables).toEqual(['bot_knowledge_tag_links', 'bot_knowledge_tags'])

    const tagIdx = verify
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'bot_knowledge_tag_links'")
      .all()
      .map((r) => String(r.name))
    expect(tagIdx).toContain('idx_bot_knowledge_tag_links_tag')
  })

  it('enforces normalized title uniqueness, non-memory/cross-bot tag isolation, FTS separation, and atomic rename', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'bots.sqlite')
    const db = openBotsDb(dbPath)
    cleanups.push(() => db.close())

    db.insertBot(makeBotRecord('bot-a', 'Bot A'))
    db.insertBot(makeBotRecord('bot-b', 'Bot B'))

    const rule = db.addRule('bot-a', { content: 'Keep responses brief' }).rule
    const skill = db.upsertKnowledge('bot-a', {
      kind: 'skill',
      name: 'deploy-app',
      description: 'Deploy guide',
      content: 'Run deploy script',
    }).item

    const tagOps = db.createMemoryTag('bot-a', '#Ops')
    expect(tagOps.created).toBe(true)
    expect(tagOps.tag.name).toBe('Ops')
    // Duplicate creation is idempotent across case/whitespace/#.
    const dupTag = db.createMemoryTag('bot-a', '  ops  ')
    expect(dupTag.created).toBe(false)
    expect(dupTag.tag.id).toBe(tagOps.tag.id)

    const tagInfra = db.createMemoryTag('bot-a', 'Infra').tag
    const tagBotB = db.createMemoryTag('bot-b', 'Ops').tag

    const mem1 = db.saveMemory('bot-a', {
      name: 'Deploy Runbook',
      description: 'Production deployment notes',
      content: 'See [[Rollback Plan]] and [[Rollback Plan|emergency rollback]] plus `[[Rollback Plan]]`.',
      tags: ['ops'],
    })
    expect(mem1.item.kind).toBe('memory')
    expect(mem1.item.tags).toEqual([{ id: tagOps.tag.id, name: 'Ops' }])
    expect(mem1.outgoingLinks[0].status).toBe('unresolved')

    // Duplicate normalized title rejected when rejectDuplicateName is true.
    expect(() =>
      db.saveMemory('bot-a', {
        name: '  deploy   runbook ',
        content: 'Duplicate',
        rejectDuplicateName: true,
      }),
    ).toThrow(/already exists/i)

    // Same title allowed on another bot.
    const memB = db.saveMemory('bot-b', {
      name: 'Deploy Runbook',
      content: 'Bot B private notes',
      tags: ['Ops'],
    })
    expect(memB.item.botId).toBe('bot-b')

    const mem2 = db.saveMemory('bot-a', {
      name: 'Rollback Plan',
      content: 'Links back to [[Deploy Runbook]].',
      tags: ['Ops', 'Infra'],
    })
    expect(mem2.outgoingLinks[0]).toMatchObject({
      status: 'resolved',
      resolvedId: mem1.item.id,
      resolvedName: 'Deploy Runbook',
    })

    // Reject unknown tag assignment (never silently create).
    expect(() => db.addTagToMemory('bot-a', mem1.item.id, { name: 'NonExistent' })).toThrow(/Unknown tag/i)
    expect(() =>
      db.saveMemory('bot-a', {
        id: mem1.item.id,
        tags: ['Ops', 'DoesNotExist'],
      }),
    ).toThrow(/Unknown tag/i)

    // Reject non-memory (rule/skill) and cross-bot tag links at API layer AND SQLite trigger layer.
    expect(() => db.addTagToMemory('bot-a', rule.id, { id: tagOps.tag.id })).toThrow(/not a memory/i)
    expect(() => db.addTagToMemory('bot-a', skill.id, { id: tagOps.tag.id })).toThrow(/not a memory/i)
    expect(() => db.addTagToMemory('bot-a', memB.item.id, { id: tagOps.tag.id })).toThrow(/another bot/i)
    expect(() => db.addTagToMemory('bot-a', mem1.item.id, { id: tagBotB.id })).toThrow(/another bot/i)

    const rawVerify = openSqliteConnection(dbPath)
    cleanups.push(() => rawVerify.close())
    expect(() =>
      rawVerify
        .prepare('INSERT INTO bot_knowledge_tag_links (knowledge_id, tag_id, created_at) VALUES (?, ?, 1)')
        .run(rule.id, tagOps.tag.id),
    ).toThrow(/Tag links require a memory document/i)
    expect(() =>
      rawVerify
        .prepare('INSERT INTO bot_knowledge_tag_links (knowledge_id, tag_id, created_at) VALUES (?, ?, 1)')
        .run(memB.item.id, tagOps.tag.id),
    ).toThrow(/Tag links require a memory document/i)

    // FR-4: Tag strings are NOT stored in bot_knowledge_fts; filter via explicit join.
    expect(db.listKnowledge('bot-a', { kind: 'memory', query: 'Infra' })).toEqual([])
    expect(db.listKnowledge('bot-a', { kind: 'memory', tags: ['Infra'] }).map((m) => m.id)).toEqual([mem2.item.id])
    expect(db.listKnowledge('bot-a', { kind: 'memory', tags: ['Ops', 'Infra'] }).map((m) => m.id)).toEqual([
      mem2.item.id,
    ])
    expect(db.listKnowledge('bot-a', { kind: 'memory', tags: ['Ops'] }).map((m) => m.id).sort()).toEqual(
      [mem1.item.id, mem2.item.id].sort(),
    )

    // Memories are never misclassified as rules/skills, excluded from AGENTS.md lists, and never LRU-pruned.
    expect(db.listKnowledgeForAgentsMd('bot-a').map((r) => r.kind)).toEqual(['rule'])
    expect(db.listSkillsForAgentsMd('bot-a').map((s) => s.kind)).toEqual(['skill'])
    expect(db.pruneKnowledge('bot-a', 'memory', 0)).toBe(0)
    expect(db.listKnowledge('bot-a', { kind: 'memory' })).toHaveLength(2)

    // FR-7: Rename atomically rewrites matching wikilinks (preserving alias, skipping inline code).
    const renamed = db.saveMemory('bot-a', {
      id: mem2.item.id,
      name: 'Disaster Recovery Plan',
    })
    expect(renamed.renamedFrom).toBe('Rollback Plan')
    expect(renamed.rewrittenDocumentIds).toEqual([mem1.item.id])

    const updatedMem1 = db.getKnowledge('bot-a', { id: mem1.item.id, kind: 'memory' })!
    expect(updatedMem1.content).toBe(
      'See [[Disaster Recovery Plan]] and [[Disaster Recovery Plan|emergency rollback]] plus `[[Rollback Plan]]`.',
    )
    // Existing tags preserved when omitted on saveMemory.
    expect(renamed.item.tags?.map((t) => t.name)).toEqual(['Infra', 'Ops'])

    // Rename tag preserves links; delete tag cascades links.
    const renamedTag = db.renameMemoryTag('bot-a', { id: tagOps.tag.id }, 'Operations')
    expect(renamedTag.updated).toBe(true)
    expect(renamedTag.tag.memoryCount).toBe(2)
    expect(db.getKnowledge('bot-a', { id: mem1.item.id, kind: 'memory' })?.tags?.map((t) => t.name)).toEqual([
      'Operations',
    ])

    const delTag = db.deleteMemoryTag('bot-a', { id: tagInfra.id })
    expect(delTag?.unlinkedCount).toBe(1)
    expect(db.getKnowledge('bot-a', { id: mem2.item.id, kind: 'memory' })?.tags?.map((t) => t.name)).toEqual([
      'Operations',
    ])

    db.verifyFtsIntegrity()
  })
})

describe('Six memory retrieval tools, authorization, CLI MCP bridge, prompt safety, and Remote Web API', () => {
  it('registers all six memory tools with correct metadata, summaries, authorization, and MCP bridge parity', async () => {
    const dir = await makeTempDir()
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    cleanups.push(() => db.close())

    db.insertBot(makeBotRecord('owner', 'Owner Bot', null))
    db.insertBot(makeBotRecord('sub', 'Direct Sub', 'owner'))
    db.insertBot(makeBotRecord('peer', 'Peer Bot', null))
    db.insertBot(makeBotRecord('foreign-sub', 'Foreign Sub', 'peer'))

    const knowledgeChanges: Array<{ botId: string; kind: string; meta?: { metadataChanged?: boolean } }> = []
    const registry = new BotToolRegistry()
    registerRetrievalBotTools(registry, {
      getDb: () => db,
      onKnowledgeChanged: (botId, kind, meta) => {
        knowledgeChanges.push({ botId, kind, meta })
      },
    })

    for (const name of [
      'save_memory',
      'list_memories',
      'get_memory',
      'remove_memory',
      'list_memory_tags',
      'manage_memory_tags',
    ]) {
      expect(BOT_RETRIEVAL_TOOL_NAMES).toContain(name)
      const registered = registry.get(name)
      expect(registered, `missing tool ${name}`).toBeDefined()
      expect(registered!.category).toBe('retrieval')
      expect(registered!.approval).toBe('none')
    }

    expect(registry.get('list_memories')!.readOnlySafe).toBe(true)
    expect(registry.get('list_memories')!.mutating).toBe(false)
    expect(registry.get('get_memory')!.readOnlySafe).toBe(true)
    expect(registry.get('list_memory_tags')!.readOnlySafe).toBe(true)
    expect(registry.get('save_memory')!.readOnlySafe).toBe(false)
    expect(registry.get('save_memory')!.mutating).toBe(true)
    expect(registry.get('remove_memory')!.mutating).toBe(true)
    expect(registry.get('manage_memory_tags')!.mutating).toBe(true)

    // Transcript summaries & inputs
    expect(toolSummary('save_memory', { name: 'Auth', summary: 'OAuth notes', tags: ['sec'] })).toContain('Auth')
    expect(toolInput('save_memory', { name: 'Auth', content: '# Details' }, 'Auth')).toContain('# Details')
    expect(toolSummary('list_memories', { query: 'oauth', tag: 'sec' })).toContain('#sec')
    expect(toolSummary('get_memory', { name: '[[Auth]]' })).toBe('[[Auth]]')
    expect(toolSummary('remove_memory', { id: 5 })).toBe('#5')
    expect(toolSummary('list_memory_tags', {})).toBe('tags')
    expect(toolSummary('manage_memory_tags', { action: 'rename', tag: 'ops', newName: 'sre' })).toBe(
      'rename #ops → #sre',
    )

    const ownerCtx = makeCtx('owner', 'Owner Bot')
    const subCtx = makeCtx('sub', 'Direct Sub')
    const auditLog: Array<{ toolName: string; detail: string }> = []
    const auditOpts = {
      recordAudit: (entry: { toolName: string; detail: string }) => {
        auditLog.push({ toolName: entry.toolName, detail: entry.detail })
      },
    }

    // Create tags & verify unknown-tag rejection
    const createTag = await registry.executeTool(
      'manage_memory_tags',
      { action: 'create', tag: '#Architecture' },
      ownerCtx,
      auditOpts,
    )
    expect(createTag.isError).toBeFalsy()
    expect(auditLog.at(-1)?.toolName).toBe('manage_memory_tags')

    const unknownTagSave = await registry.executeTool(
      'save_memory',
      { name: 'System Overview', content: 'Links to [[Missing Target]].', tags: ['UnknownTag'] },
      ownerCtx,
      auditOpts,
    )
    expect(unknownTagSave.isError).toBe(true)
    expect(unknownTagSave.text).toMatch(/Unknown tag/i)

    // Save memory with known tag
    const saved1 = await registry.executeTool(
      'save_memory',
      {
        name: 'System Overview',
        summary: 'High-level notes',
        content: 'Reads [[Database Schema|DB]] and [[Uncreated Note]].',
        tags: ['architecture'],
      },
      ownerCtx,
      auditOpts,
    )
    expect(saved1.isError).toBeFalsy()
    expect(knowledgeChanges.at(-1)).toEqual({
      botId: 'owner',
      kind: 'memory',
      meta: { metadataChanged: false },
    })

    // Save target memory and verify get_memory via wikilink target touches last_used_at
    const saved2 = await registry.executeTool(
      'save_memory',
      { name: 'Database Schema', content: 'SQLite tables and indexes.' },
      ownerCtx,
      auditOpts,
    )
    expect(saved2.isError).toBeFalsy()
    const mem1Id = (saved1.details as { memory: BotKnowledgeItem }).memory.id
    const mem2Id = (saved2.details as { memory: BotKnowledgeItem }).memory.id

    const listed = await registry.executeTool('list_memories', { tag: '#architecture' }, ownerCtx)
    expect(listed.isError).toBeFalsy()
    expect((listed.details as { count: number }).count).toBe(1)

    const fetched = await registry.executeTool('get_memory', { name: '[[  system   overview | alias ]]' }, ownerCtx)
    expect(fetched.isError).toBeFalsy()
    const fetchedDetails = fetched.details as {
      found: boolean
      outgoingLinks: Array<{ target: string; status: string; resolvedId: number | null }>
    }
    expect(fetchedDetails.found).toBe(true)
    expect(fetchedDetails.outgoingLinks).toMatchObject([
      { target: 'Database Schema', status: 'resolved', resolvedId: mem2Id },
      { target: 'Uncreated Note', status: 'unresolved', resolvedId: null },
    ])

    // Reading missing memory never auto-creates it.
    const missing = await registry.executeTool('get_memory', { name: '[[Uncreated Note]]' }, ownerCtx)
    expect(missing.isError).toBe(true)
    expect(db.listKnowledge('owner', { kind: 'memory' })).toHaveLength(2)

    // Authorization matrix: owner -> direct sub-bot allowed; peer/foreign-sub/sub->parent denied!
    const ownerCreateSubTag = await registry.executeTool(
      'manage_memory_tags',
      { botId: 'sub', action: 'create', tag: 'SubTag' },
      ownerCtx,
    )
    expect(ownerCreateSubTag.isError).toBeFalsy()
    const ownerSaveSubMem = await registry.executeTool(
      'save_memory',
      { botId: 'sub', name: 'Sub Note', content: 'Owned sub-bot note', tags: ['SubTag'] },
      ownerCtx,
    )
    expect(ownerSaveSubMem.isError).toBeFalsy()

    for (const [callerCtx, deniedTarget] of [
      [ownerCtx, 'peer'],
      [ownerCtx, 'foreign-sub'],
      [subCtx, 'owner'],
      [subCtx, 'peer'],
    ] as const) {
      const denied = await registry.executeTool('list_memories', { botId: deniedTarget }, callerCtx)
      expect(denied.isError).toBe(true)
      const code = (denied.details as { code?: string }).code
      expect(['access_denied', 'not_found']).toContain(code)
    }

    // CLI-backed bot MCP bridge exposes all six memory tools identically!
    const mcpBridge = createBotMcpBridgeServer()
    cleanups.push(() => mcpBridge.close())
    const session = await mcpBridge.registerSession({
      botId: 'owner',
      getBotName: () => 'Owner Bot',
      homeDir: dir,
      registry,
      getProfileIdentity: () => defaultBotProfileIdentity(),
      emit: () => undefined,
    })

    const listResp = await fetch(session.endpointUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${session.token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    const listJson = (await listResp.json()) as { result: { tools: Array<{ name: string }> } }
    const mcpToolNames = listJson.result.tools.map((t) => t.name)
    for (const name of [
      'save_memory',
      'list_memories',
      'get_memory',
      'remove_memory',
      'list_memory_tags',
      'manage_memory_tags',
    ]) {
      expect(mcpToolNames).toContain(name)
    }

    const callResp = await fetch(session.endpointUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${session.token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'list_memory_tags', arguments: {} },
      }),
    })
    const callJson = (await callResp.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } }
    expect(callJson.result.isError).toBeFalsy()
    expect(callJson.result.content[0].text).toContain('#Architecture')

    // Remove memory via tool
    const removed = await registry.executeTool('remove_memory', { id: mem1Id }, ownerCtx, auditOpts)
    expect(removed.isError).toBeFalsy()
    expect(db.getKnowledge('owner', { id: mem1Id, kind: 'memory' })).toBeNull()
  })

  it('keeps AGENTS.md free of memory content, stays within word cap, never rewrites AGENTS.md on memory mutations, and syncs Remote Web REST + SSE', async () => {
    const dir = await makeTempDir()
    const eventBus = createEventBus()
    const knowledgeEvents: Array<{
      botId: string
      items: BotKnowledgeItem[]
      memoryTags?: Array<{ name: string; memoryCount: number }>
    }> = []
    eventBus.subscribe('bot.knowledge', (payload) => {
      knowledgeEvents.push(payload)
    })

    const botsMgr = createBotsApi({
      dataDir: () => dir,
      eventBus,
      backend: {
        createSession: async () => {
          throw new Error('not needed')
        },
        listChatModels: async () => [],
      } as unknown as Parameters<typeof createBotsApi>[0]['backend'],
    })
    cleanups.push(() => botsMgr.shutdown())

    const bot = await botsMgr.api.create({ name: 'Memory Bot', about: 'Organizes notes.' })
    const agentsMdPath = path.join(dir, 'bots', bot.id, 'AGENTS.md')
    const initialAgentsMd = await fs.readFile(agentsMdPath, 'utf8')
    const initialStat = await fs.stat(agentsMdPath)

    // Guidance distinguishes rules and on-demand memory within 275-word cap.
    expect(initialAgentsMd).toContain('list_memories')
    expect(initialAgentsMd).toContain('get_memory')
    expect(initialAgentsMd).not.toContain('## Long-term memory')
    const guidanceStart = initialAgentsMd.indexOf('## Conversation history and rules')
    const guidanceWords = initialAgentsMd.slice(guidanceStart).trim().split(/\s+/).filter(Boolean)
    expect(guidanceWords.length).toBeLessThanOrEqual(275)

    // Perform memory & tag mutations via BotsApi.
    const { tag } = await botsMgr.api.createMemoryTag(bot.id, 'Design')
    const saved = await botsMgr.api.saveMemory(bot.id, {
      name: 'Secret Memory Title',
      description: 'Never in AGENTS.md',
      content: 'Long-form note body that must never appear in AGENTS.md.',
      tags: [tag.name],
    })
    expect(saved.item.kind).toBe('memory')

    // AGENTS.md must remain untouched (not rewritten, no memory title/body injected).
    const afterAgentsMd = await fs.readFile(agentsMdPath, 'utf8')
    const afterStat = await fs.stat(agentsMdPath)
    expect(afterAgentsMd).toBe(initialAgentsMd)
    expect(afterAgentsMd).not.toContain('Secret Memory Title')
    expect(afterStat.mtimeMs).toBe(initialStat.mtimeMs)

    // Broadcast includes both items and memoryTags.
    const lastKnowledgeEvent = knowledgeEvents.at(-1)!
    expect(lastKnowledgeEvent).toBeDefined()
    expect(lastKnowledgeEvent.botId).toBe(bot.id)
    expect(lastKnowledgeEvent.items.some((i) => i.kind === 'memory' && i.name === 'Secret Memory Title')).toBe(true)
    expect(lastKnowledgeEvent.memoryTags).toMatchObject([{ name: 'Design', memoryCount: 1 }])

    // Verify Remote Web HTTP routes for memories & tags.
    const rw = createRemoteWebServer({
      dataDir: () => dir,
      bots: botsMgr.api,
      eventBus,
      allowEphemeralPort: true,
      initialSettings: { enabled: true, port: 0 },
    })
    cleanups.push(() => rw.close())
    const { apiKey } = await rw.api.generateApiKey()
    const status = await rw.start()
    const baseUrl = `http://127.0.0.1:${status.port}`

    const loginResp = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey }),
    })
    expect(loginResp.status).toBe(200)
    const cookie = loginResp.headers.get('set-cookie')!.split(';')[0]
    const loginData = (await loginResp.json()) as { csrfToken: string }
    const headers = {
      'content-type': 'application/json',
      cookie,
      'x-opengit-csrf': loginData.csrfToken,
    }

    const listResp = await fetch(`${baseUrl}/api/bots/${bot.id}/knowledge?kind=memory&tag=Design`, { headers })
    expect(listResp.status).toBe(200)
    const listBody = (await listResp.json()) as {
      items: BotKnowledgeItem[]
      memoryTags: Array<{ id: number; name: string; memoryCount: number }>
    }
    expect(listBody.items).toHaveLength(1)
    expect(listBody.memoryTags).toMatchObject([{ name: 'Design', memoryCount: 1 }])

    const createTagResp = await fetch(`${baseUrl}/api/bots/${bot.id}/knowledge/tags`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: '#Backend' }),
    })
    expect(createTagResp.status).toBe(200)
    const createdTag = (await createTagResp.json()) as { tag: { id: number; name: string }; created: boolean }
    expect(createdTag.tag.name).toBe('Backend')

    const assignResp = await fetch(
      `${baseUrl}/api/bots/${bot.id}/knowledge/memories/${saved.item.id}/tags`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ tagId: createdTag.tag.id }),
      },
    )
    expect(assignResp.status).toBe(200)

    const renameTagResp = await fetch(
      `${baseUrl}/api/bots/${bot.id}/knowledge/tags/${createdTag.tag.id}`,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ name: 'Platform' }),
      },
    )
    expect(renameTagResp.status).toBe(200)

    const createMemResp = await fetch(`${baseUrl}/api/bots/${bot.id}/knowledge/memories`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'Linked Note',
        summary: 'Points to secret memory',
        content: 'See [[Secret Memory Title]].',
        tags: ['Platform'],
      }),
    })
    expect(createMemResp.status).toBe(200)
    const createdMem = (await createMemResp.json()) as {
      item: BotKnowledgeItem
      outgoingLinks: Array<{ status: string; resolvedId: number | null }>
    }
    expect(createdMem.outgoingLinks).toMatchObject([{ status: 'resolved', resolvedId: saved.item.id }])

    const unassignResp = await fetch(
      `${baseUrl}/api/bots/${bot.id}/knowledge/memories/${saved.item.id}/tags/${createdTag.tag.id}`,
      { method: 'DELETE', headers },
    )
    expect(unassignResp.status).toBe(200)

    const delTagResp = await fetch(
      `${baseUrl}/api/bots/${bot.id}/knowledge/tags/${createdTag.tag.id}`,
      { method: 'DELETE', headers },
    )
    expect(delTagResp.status).toBe(200)

    const delMemResp = await fetch(`${baseUrl}/api/bots/${bot.id}/knowledge/${createdMem.item.id}`, {
      method: 'DELETE',
      headers,
    })
    expect(delMemResp.status).toBe(200)
    expect(await fs.readFile(agentsMdPath, 'utf8')).toBe(initialAgentsMd)
  })
})

describe('Desktop Knowledge view memory navigation state', () => {
  const rule: BotKnowledgeItem = {
    id: 1,
    botId: 'b1',
    kind: 'rule',
    name: null,
    description: null,
    content: 'Rule 1',
    sourceMessageId: null,
    createdAt: 1,
    updatedAt: 1,
    lastUsedAt: 1,
  }
  const skill: BotKnowledgeItem = {
    id: 2,
    botId: 'b1',
    kind: 'skill',
    name: 'deploy',
    description: 'Deploy',
    content: 'Steps',
    sourceMessageId: null,
    createdAt: 1,
    updatedAt: 1,
    lastUsedAt: 1,
  }
  const memory: BotKnowledgeItem = {
    id: 3,
    botId: 'b1',
    kind: 'memory',
    name: 'Architecture',
    description: 'Notes',
    content: '# Arch',
    tags: [],
    sourceMessageId: null,
    createdAt: 1,
    updatedAt: 1,
    lastUsedAt: 1,
  }
  const items = [rule, skill, memory]

  it('navigates between list, memory detail, and memory editor without confusing rules or skills', () => {
    expect(findActiveMemory(openMemoryDetail(3), items)).toEqual(memory)
    expect(findActiveMemory(openMemoryDetail(2), items)).toBeNull()
    expect(findActiveSkill(openMemoryDetail(3), items)).toBeNull()

    expect(knowledgeModeAfterSave(openNewMemoryEditor(), 3)).toEqual({ view: 'memory-detail', memoryId: 3 })
    expect(knowledgeModeAfterSave(openEditMemoryEditor(3, 'list'), 3)).toEqual({ view: 'memory-detail', memoryId: 3 })
    expect(knowledgeModeAfterCancel(openEditMemoryEditor(3, 'memory-detail'))).toEqual({
      view: 'memory-detail',
      memoryId: 3,
    })
    expect(knowledgeModeAfterCancel(openEditMemoryEditor(3, 'list'))).toEqual(initialKnowledgeViewMode())
    expect(reconcileKnowledgeViewMode(openMemoryDetail(3), [rule, skill], true)).toEqual({ view: 'list' })
    expect(reconcileKnowledgeViewMode(openMemoryDetail(3), items, true)).toEqual({ view: 'memory-detail', memoryId: 3 })
  })
})
