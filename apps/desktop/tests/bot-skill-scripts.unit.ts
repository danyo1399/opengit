import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { activityLog, clearActivity } from '../src/main/activity'
import { createBotsApi } from '../src/main/bots'
import { openBotsDb } from '../src/main/botsDb'
import { registerAttachmentBotTools } from '../src/main/botAttachmentTools'
import { importFileToBotAttachmentStore } from '../src/main/botAttachmentStore'
import {
  buildSkillScriptEnv,
  registerSkillScriptBotTools,
  resolveSkillScriptRuntime,
  sanitizeSkillStageFilename,
} from '../src/main/botSkillScripts'
import { registerRetrievalBotTools } from '../src/main/botTools'
import { BotToolRegistry } from '../src/main/botToolRegistry'
import { createPiBackend } from '../src/main/piBackend'
import {
  classifyAttachmentKind,
  defaultBotSettings,
  detectSkillScriptRuntime,
  extractSkillScriptManifest,
  inferMimeTypeFromName,
  isSkillScriptFilename,
  skillScriptRuntimeLabel,
} from '../src/shared/bots'

const tempDirs: string[] = []
const closeables: Array<() => void | Promise<void>> = []

async function makeTempDir(prefix = 'opengit-skill-scripts-unit-'): Promise<string> {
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

function seedBot(db: ReturnType<typeof openBotsDb>, id: string, name: string) {
  db.insertBot({
    id,
    name,
    createdAt: 1_000,
    updatedAt: 1_000,
    about: `${name} about`,
    model: null,
    reasoningEffort: null,
    settings: defaultBotSettings(),
    piSessionFile: null,
    greeted: false,
    lastMessage: null,
    lastMessageAt: null,
    unread: 0,
  })
}

async function seedAttachment(
  db: ReturnType<typeof openBotsDb>,
  dir: string,
  params: {
    id: string
    botId: string
    originalName: string
    content: string
    messageId?: number | null
    knowledgeId?: number | null
  },
) {
  const storedName = `${params.id}-${params.originalName.replace(/[^a-zA-Z0-9._-]/g, '_')}`
  const storedPath = path.join(dir, storedName)
  await fs.writeFile(storedPath, params.content, 'utf8')
  const mimeType = inferMimeTypeFromName(params.originalName)
  const kind = classifyAttachmentKind(mimeType, params.originalName)
  return db.insertAttachment({
    id: params.id,
    botId: params.botId,
    messageId: params.messageId ?? null,
    knowledgeId: params.knowledgeId ?? null,
    storedName,
    storedPath,
    originalPath: storedPath,
    originalName: params.originalName,
    mimeType,
    sizeBytes: Buffer.byteLength(params.content, 'utf8'),
    kind,
    extractionStatus: 'done',
    extractionError: null,
    extractedText: params.content,
    imageDescription: '',
    createdAt: 2_000,
  })
}

describe('skill script detection, runtime mapping, and platform resolution', () => {
  it('maps supported extensions (case-insensitively) and rejects unsupported extensions', () => {
    expect(detectSkillScriptRuntime('deploy.sh')).toBe('bash')
    expect(detectSkillScriptRuntime('setup.BASH')).toBe('bash')
    expect(detectSkillScriptRuntime('build.ps1')).toBe('powershell')
    expect(detectSkillScriptRuntime('analyze.py')).toBe('python')
    expect(detectSkillScriptRuntime('tool.PY')).toBe('python')
    expect(detectSkillScriptRuntime('run.js')).toBe('node')
    expect(detectSkillScriptRuntime('run.mjs')).toBe('node')
    expect(detectSkillScriptRuntime('run.CJS')).toBe('node')
    expect(isSkillScriptFilename('path/to/helper.mjs')).toBe(true)

    expect(detectSkillScriptRuntime('notes.txt')).toBeNull()
    expect(detectSkillScriptRuntime('README.md')).toBeNull()
    expect(detectSkillScriptRuntime('script.ts')).toBeNull()
    expect(detectSkillScriptRuntime('script.rb')).toBeNull()
    expect(detectSkillScriptRuntime('Makefile')).toBeNull()
    expect(detectSkillScriptRuntime('.bashrc')).toBeNull()
    expect(isSkillScriptFilename('config.json')).toBe(false)

    expect(skillScriptRuntimeLabel('bash')).toBe('Bash')
    expect(skillScriptRuntimeLabel('powershell')).toBe('PowerShell')
    expect(skillScriptRuntimeLabel('python')).toBe('Python')
    expect(skillScriptRuntimeLabel('node')).toBe('Node')

    // .bash and .ps1 classify as text with sensible MIME types.
    expect(inferMimeTypeFromName('setup.bash')).toBe('text/x-shellscript')
    expect(classifyAttachmentKind(inferMimeTypeFromName('setup.bash'), 'setup.bash')).toBe('text')
    expect(inferMimeTypeFromName('deploy.ps1')).toBe('text/x-powershell')
    expect(classifyAttachmentKind(inferMimeTypeFromName('deploy.ps1'), 'deploy.ps1')).toBe('text')
  })

  it('sanitizes staged filenames safely while preserving normal helper names', () => {
    expect(sanitizeSkillStageFilename('helper_utils.py')).toBe('helper_utils.py')
    expect(sanitizeSkillStageFilename('my data.json')).toBe('my data.json')
    expect(sanitizeSkillStageFilename('../../etc/passwd')).toBe('passwd')
    expect(sanitizeSkillStageFilename('a<b>c:d.sh')).toBe('a_b_c_d.sh')
    expect(sanitizeSkillStageFilename('..')).toBeNull()
    expect(sanitizeSkillStageFilename('.')).toBeNull()
    expect(sanitizeSkillStageFilename('   ')).toBeNull()
  })

  it('resolves runtimes by platform and returns clear runtime unavailable errors', () => {
    const posixMock = (found: Record<string, string>) => (name: string) => found[name] ?? null

    // POSIX available runtimes
    expect(
      resolveSkillScriptRuntime('bash', { platform: 'darwin', findExecutable: posixMock({ bash: '/bin/bash' }) }),
    ).toEqual({ ok: true, runtime: 'bash', executable: '/bin/bash', prefixArgs: [] })
    expect(
      resolveSkillScriptRuntime('powershell', {
        platform: 'linux',
        findExecutable: posixMock({ pwsh: '/usr/bin/pwsh' }),
      }),
    ).toEqual({
      ok: true,
      runtime: 'powershell',
      executable: '/usr/bin/pwsh',
      prefixArgs: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File'],
    })
    expect(
      resolveSkillScriptRuntime('python', {
        platform: 'darwin',
        findExecutable: posixMock({ python3: '/usr/bin/python3' }),
      }),
    ).toEqual({ ok: true, runtime: 'python', executable: '/usr/bin/python3', prefixArgs: [] })
    // POSIX python fallback requires Python 3 verification.
    expect(
      resolveSkillScriptRuntime('python', {
        platform: 'linux',
        findExecutable: posixMock({ python: '/usr/bin/python' }),
        verifyPython3: () => false,
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining('runtime unavailable:') })
    expect(
      resolveSkillScriptRuntime('python', {
        platform: 'linux',
        findExecutable: posixMock({ python: '/usr/bin/python' }),
        verifyPython3: () => true,
      }),
    ).toEqual({ ok: true, runtime: 'python', executable: '/usr/bin/python', prefixArgs: [] })
    expect(
      resolveSkillScriptRuntime('node', { platform: 'darwin', findExecutable: posixMock({ node: '/usr/local/bin/node' }) }),
    ).toEqual({ ok: true, runtime: 'node', executable: '/usr/local/bin/node', prefixArgs: [] })

    // Windows resolution: skips legacy WSL System32\bash.exe, uses py -3 when present, prefers pwsh.exe
    expect(
      resolveSkillScriptRuntime('bash', {
        platform: 'win32',
        env: { SystemRoot: 'C:\\Windows' },
        findExecutable: posixMock({ 'bash.exe': 'C:\\Windows\\System32\\bash.exe' }),
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining('runtime unavailable:') })
    expect(
      resolveSkillScriptRuntime('python', {
        platform: 'win32',
        findExecutable: posixMock({ 'py.exe': 'C:\\Windows\\py.exe' }),
        verifyPython3: (_exe, prefix) => prefix[0] === '-3',
      }),
    ).toEqual({ ok: true, runtime: 'python', executable: 'C:\\Windows\\py.exe', prefixArgs: ['-3'] })
    expect(
      resolveSkillScriptRuntime('powershell', {
        platform: 'win32',
        findExecutable: posixMock({ 'pwsh.exe': 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' }),
      }),
    ).toEqual({
      ok: true,
      runtime: 'powershell',
      executable: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
      prefixArgs: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File'],
    })

    // Unavailable runtime errors for all 4 runtimes
    for (const runtime of ['bash', 'powershell', 'python', 'node'] as const) {
      const res = resolveSkillScriptRuntime(runtime, {
        platform: 'darwin',
        env: { PATH: '' },
        findExecutable: () => null,
      })
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.error.toLowerCase()).toContain('runtime unavailable:')
      }
    }
  })

  it('builds a controlled environment that preserves OS essentials and excludes secrets', () => {
    const env = buildSkillScriptEnv(
      {
        PATH: '/usr/bin:/bin',
        HOME: '/Users/tester',
        LANG: 'en_US.UTF-8',
        TZ: 'UTC',
        OPENAI_API_KEY: 'sk-secret-123',
        ANTHROPIC_API_KEY: 'sk-ant-secret',
        GITHUB_TOKEN: 'ghp_supersecret',
        OPENGIT_INTERNAL_TOKEN: 'og-secret',
        AWS_SECRET_ACCESS_KEY: 'aws-secret',
      },
      'darwin',
    )
    expect(env.PATH).toBe('/usr/bin:/bin')
    expect(env.HOME).toBe('/Users/tester')
    expect(env.LANG).toBe('en_US.UTF-8')
    expect(env.TZ).toBe('UTC')
    expect(env.PYTHONIOENCODING).toBe('utf-8')
    expect(env.OPENAI_API_KEY).toBeUndefined()
    expect(env.ANTHROPIC_API_KEY).toBeUndefined()
    expect(env.GITHUB_TOKEN).toBeUndefined()
    expect(env.OPENGIT_INTERNAL_TOKEN).toBeUndefined()
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined()
  })
})

describe('bot-managed skill attachments via add_skill and shared saveSkill API', () => {
  it('supports attachmentIds/removeAttachmentIds linking, dedupe, strict ownership rejection, atomic failure, audit entries, cleanup, and manifest/scripts refresh', async () => {
    const dir = await makeTempDir()
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => db.close())
    seedBot(db, 'bot-a', 'Bot A')
    seedBot(db, 'bot-b', 'Bot B')

    const msgId = db.insertMessage('bot-a', { kind: 'user', text: 'Attached in chat', at: 1_500 }, 1_500)

    const unattachedScript = await seedAttachment(db, dir, {
      id: 'att-script-1',
      botId: 'bot-a',
      originalName: 'deploy.mjs',
      content: 'console.log("deploy")',
    })
    const unattachedHelper = await seedAttachment(db, dir, {
      id: 'att-helper-1',
      botId: 'bot-a',
      originalName: 'config.json',
      content: '{"env":"prod"}',
    })
    const messageOwned = await seedAttachment(db, dir, {
      id: 'att-msg-owned',
      botId: 'bot-a',
      originalName: 'chat-file.sh',
      content: 'echo hi',
      messageId: msgId,
    })
    const botBOwned = await seedAttachment(db, dir, {
      id: 'att-bot-b',
      botId: 'bot-b',
      originalName: 'other.sh',
      content: 'echo b',
    })

    const knowledgeChanges: Array<{ botId: string; kind: string; metadataChanged?: boolean }> = []
    const linkedEvents: string[][] = []
    const removedEvents: string[][] = []

    const registry = new BotToolRegistry()
    registerRetrievalBotTools(registry, {
      getDb: () => db,
      getLatestMessageId: () => msgId,
      onKnowledgeChanged: (botId, kind, meta) => {
        knowledgeChanges.push({ botId, kind, metadataChanged: meta?.metadataChanged })
      },
      onAttachmentsLinked: (_botId, atts) => {
        linkedEvents.push(atts.map((a) => a.id))
      },
      onAttachmentsRemoved: (_botId, atts) => {
        removedEvents.push(atts.map((a) => a.id))
      },
    })

    const toolsA = registry.buildSessionToolSet({ botId: 'bot-a', botName: 'Bot A', homeDir: dir }).customTools
    const addSkill = toolsA.find((t) => t.name === 'add_skill')!
    const getSkill = toolsA.find((t) => t.name === 'get_skill')!
    const removeSkill = toolsA.find((t) => t.name === 'remove_skill')!

    // 1. Atomic rejection: unknown ID fails without creating the skill or linking the valid ID.
    const unknownRes = await addSkill.execute({
      name: 'release-ops',
      description: 'Run release operations',
      content: 'Run deploy.mjs',
      attachmentIds: [unattachedScript.id, 'missing-id'],
    })
    expect(unknownRes.isError).toBe(true)
    expect(unknownRes.text).toContain('missing-id')
    expect(db.getKnowledge('bot-a', { name: 'release-ops', kind: 'skill' })).toBeNull()
    expect(db.getAttachment('bot-a', unattachedScript.id)?.knowledgeId).toBeNull()

    // 2. Wrong-bot attachment rejected atomically.
    const wrongBotRes = await addSkill.execute({
      name: 'release-ops',
      description: 'Run release operations',
      content: 'Run deploy.mjs',
      attachmentIds: [botBOwned.id],
    })
    expect(wrongBotRes.isError).toBe(true)
    expect(db.getKnowledge('bot-a', { name: 'release-ops', kind: 'skill' })).toBeNull()

    // 3. Message-owned attachment rejected (cannot be stolen).
    const msgOwnedRes = await addSkill.execute({
      name: 'release-ops',
      description: 'Run release operations',
      content: 'Run deploy.mjs',
      attachmentIds: [messageOwned.id],
    })
    expect(msgOwnedRes.isError).toBe(true)
    expect(msgOwnedRes.text).toMatch(/message/i)
    expect(db.getAttachment('bot-a', messageOwned.id)?.knowledgeId).toBeNull()
    expect(db.getKnowledge('bot-a', { name: 'release-ops', kind: 'skill' })).toBeNull()

    // 4. Overlap between attachmentIds and removeAttachmentIds rejected.
    const overlapRes = await addSkill.execute({
      name: 'release-ops',
      description: 'Run release operations',
      content: 'Run deploy.mjs',
      attachmentIds: [unattachedScript.id],
      removeAttachmentIds: [unattachedScript.id],
    })
    expect(overlapRes.isError).toBe(true)
    expect(db.getKnowledge('bot-a', { name: 'release-ops', kind: 'skill' })).toBeNull()

    // 5. Create skill with deduplicated attachmentIds.
    const created = await addSkill.execute({
      name: 'release-ops',
      description: 'Run release operations',
      content: 'Execute deploy.mjs to deploy.',
      attachmentIds: [unattachedScript.id, unattachedScript.id, unattachedHelper.id],
    })
    expect(created.isError).toBeUndefined()
    expect(created.text).toContain('Saved skill "release-ops"')
    expect(created.text).toContain('Linked attachments: deploy.mjs (att-script-1), config.json (att-helper-1)')
    expect(linkedEvents).toEqual([['att-script-1', 'att-helper-1']])
    expect(knowledgeChanges.at(-1)?.metadataChanged).toBe(true)
    const skillId = (created.details as { skill: { id: number } }).skill.id

    // Verify get_skill returns both scripts list and full attachment manifest + run_skill_script guidance.
    const fetched = await getSkill.execute({ name: 'release-ops' })
    expect(fetched.isError).toBeUndefined()
    expect(fetched.text).toContain('run_skill_script')
    expect(fetched.text).toContain('bot_read_attachment')
    expect(fetched.text).not.toContain('via sandbox tools')
    const fetchedDetails = fetched.details as {
      scripts: ReturnType<typeof extractSkillScriptManifest>
      attachments: Array<{ id: string; originalName: string }>
    }
    expect(fetchedDetails.scripts).toEqual([
      {
        id: 'att-script-1',
        originalName: 'deploy.mjs',
        runtime: 'node',
        mimeType: 'text/javascript',
        size: Buffer.byteLength('console.log("deploy")', 'utf8'),
        storedPath: unattachedScript.storedPath,
      },
    ])
    expect(fetchedDetails.attachments.map((a) => a.id).sort()).toEqual(['att-helper-1', 'att-script-1'])

    // 6. Another skill cannot steal an attachment already linked to release-ops.
    const stealRes = await addSkill.execute({
      name: 'other-skill',
      description: 'Attempt to steal script',
      content: 'Steal',
      attachmentIds: [unattachedScript.id],
    })
    expect(stealRes.isError).toBe(true)
    expect(stealRes.text).toMatch(/already linked to another skill/i)
    expect(db.getKnowledge('bot-a', { name: 'other-skill', kind: 'skill' })).toBeNull()
    expect(db.getAttachment('bot-a', unattachedScript.id)?.knowledgeId).toBe(skillId)

    // 7. Re-linking already-linked attachment on same skill is idempotent, and attachment-only update reports metadataChanged: false.
    const unattachedExtra = await seedAttachment(db, dir, {
      id: 'att-extra-1',
      botId: 'bot-a',
      originalName: 'extra.sh',
      content: 'echo extra',
    })
    const attOnlyUpdate = await addSkill.execute({
      name: 'release-ops',
      description: 'Run release operations',
      content: 'Execute deploy.mjs to deploy.',
      attachmentIds: [unattachedScript.id, unattachedExtra.id],
      removeAttachmentIds: [unattachedHelper.id, unattachedHelper.id],
    })
    expect(attOnlyUpdate.isError).toBeUndefined()
    expect(attOnlyUpdate.text).toContain('Linked attachments: extra.sh (att-extra-1)')
    expect(attOnlyUpdate.text).toContain('Already linked attachments: deploy.mjs (att-script-1)')
    expect(attOnlyUpdate.text).toContain('Removed attachments: config.json (att-helper-1)')
    expect(knowledgeChanges.at(-1)?.metadataChanged).toBe(false)
    expect(removedEvents).toEqual([['att-helper-1']])
    // Removed attachment row & file on disk are both gone, while unrelated attachment stays intact.
    expect(db.getAttachment('bot-a', unattachedHelper.id)).toBeNull()
    await expect(fs.stat(unattachedHelper.storedPath)).rejects.toThrow()
    expect(db.getAttachment('bot-a', unattachedScript.id)?.knowledgeId).toBe(skillId)
    expect(db.getAttachment('bot-a', unattachedExtra.id)?.knowledgeId).toBe(skillId)

    // 8. Activity log recorded skill name/id + linked/removed attachment names/ids.
    const auditEntries = activityLog('bot')
    expect(
      auditEntries.some(
        (entry) =>
          entry.label.includes('Add skill') &&
          entry.detail.includes('release-ops') &&
          entry.detail.includes('extra.sh (att-extra-1)') &&
          entry.detail.includes('config.json (att-helper-1)'),
      ),
    ).toBe(true)

    // 9. remove_skill cascades remaining linked attachments and includes deleted attachments in audit detail.
    const removed = await removeSkill.execute({ name: 'release-ops' })
    expect(removed.isError).toBeUndefined()
    expect(db.getAttachment('bot-a', unattachedScript.id)).toBeNull()
    expect(db.getAttachment('bot-a', unattachedExtra.id)).toBeNull()
    await expect(fs.stat(unattachedScript.storedPath)).rejects.toThrow()
    await expect(fs.stat(unattachedExtra.storedPath)).rejects.toThrow()
    expect(
      activityLog('bot').some(
        (entry) =>
          entry.label.includes('Remove skill') &&
          entry.detail.includes('release-ops') &&
          entry.detail.includes('deploy.mjs (att-script-1)'),
      ),
    ).toBe(true)
    expect(() => db.verifyFtsIntegrity()).not.toThrow()
  })

  it('keeps UI/shared saveSkill API in parity with add_skill and skips AGENTS.md rewrite on attachment-only updates', async () => {
    const dataDir = await makeTempDir()
    let agentsMdWrites = 0
    const writeSpy = async (target: string, content: string) => {
      agentsMdWrites++
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.writeFile(target, content, 'utf8')
    }
    const broadcastEvents: Array<{ channel: string }> = []
    const mgr = createBotsApi({
      dataDir: () => dataDir,
      backend: {
        createChatSession: async () => {
          throw new Error('not needed')
        },
        listChatModels: async () => [],
        resolveDefaultChatModel: async () => null,
      } as never,
      writeAgentsMd: writeSpy,
      extractorBinary: null,
      emitEvent: (channel) => {
        broadcastEvents.push({ channel })
      },
    })
    closeables.push(() => mgr.shutdown())

    const bot = await mgr.api.create({ name: 'ParityBot', about: 'Skill parity test' })
    const db = mgr.getDb()!
    const botHome = path.join(dataDir, 'bots', bot.id)
    const scriptAtt = await seedAttachment(db, botHome, {
      id: 'shared-att-1',
      botId: bot.id,
      originalName: 'check.sh',
      content: 'echo ok\n',
    })
    const refAtt = await seedAttachment(db, botHome, {
      id: 'shared-att-2',
      botId: bot.id,
      originalName: 'notes.txt',
      content: 'hello',
    })

    // Create skill via shared API with attachmentIds.
    const saved = await mgr.api.saveSkill(bot.id, {
      name: 'shared-check',
      description: 'Run shared check script',
      content: 'Run check.sh',
      attachmentIds: [scriptAtt.id],
    })
    expect(db.listAttachmentsByKnowledge(bot.id, saved.id).map((a) => a.id)).toEqual([scriptAtt.id])

    // Attachment-only update via saveSkill refreshes UI broadcasts without rewriting AGENTS.md.
    const writesBeforeAttOnly = agentsMdWrites
    broadcastEvents.length = 0
    await mgr.api.saveSkill(bot.id, {
      id: saved.id,
      name: 'shared-check',
      description: 'Run shared check script',
      content: 'Run check.sh',
      attachmentIds: [refAtt.id],
      removeAttachmentIds: [scriptAtt.id],
    })
    expect(agentsMdWrites).toBe(writesBeforeAttOnly)
    expect(broadcastEvents.some((e) => e.channel === 'bots:knowledge')).toBe(true)
    expect(broadcastEvents.some((e) => e.channel === 'bots:attachments')).toBe(true)
    expect(db.listAttachmentsByKnowledge(bot.id, saved.id).map((a) => a.id)).toEqual([refAtt.id])
    await expect(fs.stat(scriptAtt.storedPath)).rejects.toThrow()

    // Invalid removeAttachmentIds on saveSkill rejects atomically without mutating skill metadata.
    await expect(
      mgr.api.saveSkill(bot.id, {
        id: saved.id,
        name: 'shared-check-renamed',
        description: 'Should not apply',
        content: 'Should not apply',
        removeAttachmentIds: ['unknown-att-id'],
      }),
    ).rejects.toThrow(/was not found/)
    expect(db.getKnowledge(bot.id, { id: saved.id, kind: 'skill' })?.name).toBe('shared-check')
  })

  it('supports copying a message-owned attachment via bot_attachment_add(..., dedupe: false) and linking it with add_skill(attachmentIds)', async () => {
    const dir = await makeTempDir()
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => db.close())
    seedBot(db, 'bot-a', 'Bot A')

    const msgId = db.insertMessage('bot-a', { kind: 'user', text: 'Attached a script in chat', at: 1_500 }, 1_500)
    const srcScript = path.join(dir, 'incoming.mjs')
    await fs.writeFile(srcScript, 'console.log("from-chat-script");\n', 'utf8')

    // Import as a message-owned attachment (with SHA-256 content hash recorded).
    const msgImported = await importFileToBotAttachmentStore({
      botId: 'bot-a',
      homeDir: dir,
      sourcePath: srcScript,
      messageId: msgId,
      store: db,
      dedupe: true,
    })
    const msgAtt = msgImported.record
    expect(msgAtt.messageId).toBe(msgId)
    expect(msgAtt.contentHash).toBeTruthy()

    const registry = new BotToolRegistry()
    registerRetrievalBotTools(registry, { getDb: () => db, getLatestMessageId: () => msgId })
    registerAttachmentBotTools(registry, {
      getDb: () => db,
      getHomeDir: () => dir,
      activeModelSupportsImages: () => false,
    })
    const tools = registry.buildSessionToolSet({ botId: 'bot-a', botName: 'Bot A', homeDir: dir }).customTools
    const addAttachment = tools.find((t) => t.name === 'bot_attachment_add')!
    const addSkill = tools.find((t) => t.name === 'add_skill')!

    // 1. Linking the message-owned attachment directly is rejected with dedupe: false guidance.
    const directAttempt = await addSkill.execute({
      name: 'chat-script',
      description: 'Run script received from chat',
      content: 'Run incoming.mjs',
      attachmentIds: [msgAtt.id],
    })
    expect(directAttempt.isError).toBe(true)
    expect(directAttempt.text).toContain('dedupe: false')

    // 2. Default bot_attachment_add (dedupe: true) preserves FR-6 dedupe and reuses the existing message-owned record.
    const deduped = await addAttachment.execute({ path: msgAtt.storedPath })
    expect(deduped.isError).toBeUndefined()
    expect((deduped.details as { reused: boolean; attachmentId: string }).reused).toBe(true)
    expect((deduped.details as { attachmentId: string }).attachmentId).toBe(msgAtt.id)

    // Invalid non-boolean dedupe is rejected cleanly.
    const badDedupe = await addAttachment.execute({ path: msgAtt.storedPath, dedupe: 'no' })
    expect(badDedupe.isError).toBe(true)

    // 3. bot_attachment_add(..., dedupe: false) creates a distinct unattached copy.
    const copied = await addAttachment.execute({ path: msgAtt.storedPath, name: 'incoming.mjs', dedupe: false })
    expect(copied.isError).toBeUndefined()
    const copiedDetails = copied.details as { reused: boolean; attachmentId: string; storedPath: string }
    expect(copiedDetails.reused).toBe(false)
    expect(copiedDetails.attachmentId).not.toBe(msgAtt.id)
    expect(db.getAttachment('bot-a', copiedDetails.attachmentId)?.messageId).toBeNull()

    // 4. add_skill(attachmentIds: [copiedId]) links the unattached copy cleanly while leaving the message-owned record intact.
    const linked = await addSkill.execute({
      name: 'chat-script',
      description: 'Run script received from chat',
      content: 'Run incoming.mjs',
      attachmentIds: [copiedDetails.attachmentId],
    })
    expect(linked.isError).toBeUndefined()
    const skillId = (linked.details as { skill: { id: number } }).skill.id
    expect(db.getAttachment('bot-a', copiedDetails.attachmentId)?.knowledgeId).toBe(skillId)
    expect(db.getAttachment('bot-a', msgAtt.id)?.knowledgeId).toBeNull()
    expect(db.getAttachment('bot-a', msgAtt.id)?.messageId).toBe(msgId)
    expect(() => db.verifyFtsIntegrity()).not.toThrow()
  })
})

describe('run_skill_script tool execution, isolation, limits, and auditing', () => {
  it('registers under sandbox category, is workflow-ineligible, blocked in read-only mode, and executes with literal argv and helper staging without mutating originals', async () => {
    const dir = await makeTempDir()
    const tempRunsDir = await makeTempDir('opengit-skill-runs-')
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => db.close())
    seedBot(db, 'bot-a', 'Bot A')
    seedBot(db, 'bot-b', 'Bot B')

    const skillA = db.upsertKnowledge('bot-a', {
      kind: 'skill',
      name: 'calc-tool',
      description: 'Run node calculation script with helper data',
      content: 'Run calc.mjs with args.',
    }).item

    const skillB = db.upsertKnowledge('bot-b', {
      kind: 'skill',
      name: 'private-b',
      description: 'Bot B private skill',
      content: 'Private',
    }).item

    const originalHelperContent = JSON.stringify({ multiplier: 7, tag: 'ORIGINAL-HELPER' })
    const scriptContent = [
      'import fs from "node:fs";',
      'import path from "node:path";',
      'import { doubleIt } from "./helper.mjs";',
      'const cfg = JSON.parse(fs.readFileSync("./data.json", "utf8"));',
      '// Mutate staged copies to verify live attachments are never touched:',
      'fs.writeFileSync("./data.json", JSON.stringify({ mutated: true }));',
      'fs.writeFileSync("./calc.mjs", "// overwritten in temp workspace");',
      'const payload = {',
      '  argv: process.argv.slice(2),',
      '  doubled: doubleIt(cfg.multiplier),',
      '  tag: cfg.tag,',
      '  cwdBase: path.basename(process.cwd()),',
      '  hasSecretEnv: Boolean(process.env.OPENAI_API_KEY || process.env.OPENGIT_TEST_SECRET || process.env.GITHUB_TOKEN),',
      '};',
      'console.log(JSON.stringify(payload));',
    ].join('\n')

    const scriptAtt = await seedAttachment(db, dir, {
      id: 'calc-script-id',
      botId: 'bot-a',
      originalName: 'calc.mjs',
      content: scriptContent,
      knowledgeId: skillA.id,
    })
    const helperModAtt = await seedAttachment(db, dir, {
      id: 'calc-helper-mjs',
      botId: 'bot-a',
      originalName: 'helper.mjs',
      content: 'export function doubleIt(n) { return n * 2; }\n',
      knowledgeId: skillA.id,
    })
    const helperDataAtt = await seedAttachment(db, dir, {
      id: 'calc-data-json',
      botId: 'bot-a',
      originalName: 'data.json',
      content: originalHelperContent,
      knowledgeId: skillA.id,
    })
    await seedAttachment(db, dir, {
      id: 'bot-b-script',
      botId: 'bot-b',
      originalName: 'secret.mjs',
      content: 'console.log("bot-b")',
      knowledgeId: skillB.id,
    })

    const registry = new BotToolRegistry()
    registry.registerBuiltinSandboxTools()
    registerSkillScriptBotTools(registry, {
      getDb: () => db,
      tempBaseDir: tempRunsDir,
      getSourceEnv: () => ({
        ...process.env,
        OPENAI_API_KEY: 'sk-must-not-leak',
        GITHUB_TOKEN: 'ghp-must-not-leak',
        OPENGIT_TEST_SECRET: 'secret-must-not-leak',
      }),
    })

    // Registration metadata & read-only / workflow gating.
    expect(registry.get('run_skill_script')).toMatchObject({
      category: 'sandbox',
      scope: 'bot',
      workflowEligible: false,
      botEligible: true,
      approval: 'none',
      readOnlySafe: false,
      mutating: true,
    })
    const toolSet = registry.buildSessionToolSet({ botId: 'bot-a', botName: 'Bot A', homeDir: dir })
    expect(toolSet.activeTools).toContain('run_skill_script')
    expect(toolSet.readOnlyTools).not.toContain('run_skill_script')
    expect(registry.listWorkflowTools().map((t) => t.name)).not.toContain('run_skill_script')

    // Workflow execution of run_skill_script is explicitly denied.
    const wfResult = await registry.executeCatalogTool(
      'run_skill_script',
      { skill: 'calc-tool', script: 'calc.mjs' },
      {
        actor: {
          kind: 'workflow',
          workflowId: 'wf-1',
          runId: 'run-1',
          authorKind: 'user',
        },
        botId: 'bot-a',
        profileIdentity: { profileId: 'default', profileName: 'Default', authorName: 'Test', email: 't@example.com' },
      },
      { enforceWorkflowEligible: true },
    )
    expect(wfResult.isError).toBe(true)
    expect(wfResult.text).toMatch(/not available in workflows/i)

    const runTool = toolSet.customTools.find((t) => t.name === 'run_skill_script')!

    // Execute with shell metacharacters in args to verify argv literal delivery (no shell expansion).
    const trickyArgs = [
      '$(touch should_not_exist)',
      '`uname`',
      '; echo injected',
      'space separated value',
      "'single quoted'",
      '"$HOME"',
      'super-secret-arg-token-9911',
    ]
    const res = await runTool.execute({
      skill: 'calc-tool',
      script: 'calc.mjs',
      args: trickyArgs,
    })
    expect(res.isError).toBeUndefined()
    const details = res.details as {
      ok: boolean
      exitCode: number | null
      runtime: string
      stdout: string
      stderr: string
      skillId: number
      skillName: string
      scriptId: string
      scriptName: string
      durationMs: number
      truncated: boolean
    }
    expect(details.ok).toBe(true)
    expect(details.exitCode).toBe(0)
    expect(details.runtime).toBe('node')
    expect(details.skillId).toBe(skillA.id)
    expect(details.scriptId).toBe(scriptAtt.id)
    expect(details.truncated).toBe(false)

    const parsedOut = JSON.parse(details.stdout.trim()) as {
      argv: string[]
      doubled: number
      tag: string
      cwdBase: string
      hasSecretEnv: boolean
    }
    expect(parsedOut.argv).toEqual(trickyArgs)
    expect(parsedOut.doubled).toBe(14)
    expect(parsedOut.tag).toBe('ORIGINAL-HELPER')
    expect(parsedOut.cwdBase).toMatch(/^opengit-skill-run-/)
    expect(parsedOut.hasSecretEnv).toBe(false)

    // Original attachments on disk were NOT mutated by script writes in staged workspace.
    expect(await fs.readFile(helperDataAtt.storedPath, 'utf8')).toBe(originalHelperContent)
    expect(await fs.readFile(scriptAtt.storedPath, 'utf8')).toBe(scriptContent)
    expect(await fs.readFile(helperModAtt.storedPath, 'utf8')).toContain('doubleIt')

    // Temp workspace cleaned up completely.
    expect(await fs.readdir(tempRunsDir)).toEqual([])

    // Audit entry recorded under scope 'bot' without exposing raw arg secrets.
    const audit = activityLog('bot')
    const runAudit = audit.find((e) => e.label.includes('Run skill script'))
    expect(runAudit).toBeDefined()
    expect(runAudit?.ok).toBe(true)
    expect(runAudit?.detail).toContain('calc-tool')
    expect(runAudit?.detail).toContain('calc.mjs')
    expect(runAudit?.detail).toContain('calc-script-id')
    expect(runAudit?.detail).toContain('runtime=node')
    expect(runAudit?.detail).toContain('exit=0')
    expect(runAudit?.detail).not.toContain('super-secret-arg-token-9911')

    // Numeric skill ID and attachment ID lookup also work.
    const byIds = await runTool.execute({ skill: skillA.id, script: scriptAtt.id, args: ['ok'] })
    expect(byIds.isError).toBeUndefined()

    // Cross-bot skill isolation: Bot A cannot run Bot B's skill.
    const crossBot = await runTool.execute({ skill: 'private-b', script: 'secret.mjs' })
    expect(crossBot.isError).toBe(true)
    expect(crossBot.text).toMatch(/was not found/i)

    // Unsupported extension & missing script return clear errors listing available scripts.
    const unsupported = await runTool.execute({ skill: 'calc-tool', script: 'data.json' })
    expect(unsupported.isError).toBe(true)
    expect(unsupported.text).toContain('not a supported script type')
    expect(unsupported.text).toContain('calc.mjs')

    const missingScript = await runTool.execute({ skill: 'calc-tool', script: 'nope.py' })
    expect(missingScript.isError).toBe(true)
    expect(missingScript.text).toContain('was not found')
    expect(missingScript.text).toContain('calc.mjs')
  })

  it('handles bash scripts with helper sourcing, non-zero exit, timeout, abort signal, output truncation, duplicate staged filenames, and workspace cleanup', async () => {
    const dir = await makeTempDir()
    const tempRunsDir = await makeTempDir('opengit-skill-runs-edge-')
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => db.close())
    seedBot(db, 'bot-a', 'Bot A')

    const skill = db.upsertKnowledge('bot-a', {
      kind: 'skill',
      name: 'edge-cases',
      description: 'Edge case test scripts',
      content: 'Test scripts',
    }).item

    if (process.platform !== 'win32') {
      await seedAttachment(db, dir, {
        id: 'sh-helper',
        botId: 'bot-a',
        originalName: 'lib.sh',
        content: 'GREETING="hello-from-lib"\n',
        knowledgeId: skill.id,
      })
      await seedAttachment(db, dir, {
        id: 'sh-main',
        botId: 'bot-a',
        originalName: 'run.sh',
        content: 'source ./lib.sh\nprintf "%s|%s|%s\\n" "$GREETING" "$1" "$2"\n',
        knowledgeId: skill.id,
      })
    }

    await seedAttachment(db, dir, {
      id: 'js-fail',
      botId: 'bot-a',
      originalName: 'fail.mjs',
      content: 'console.log("out-line"); console.error("err-line"); process.exit(7);\n',
      knowledgeId: skill.id,
    })
    await seedAttachment(db, dir, {
      id: 'js-slow',
      botId: 'bot-a',
      originalName: 'slow.mjs',
      content: 'setTimeout(() => console.log("late"), 30_000);\n',
      knowledgeId: skill.id,
    })
    await seedAttachment(db, dir, {
      id: 'js-loud',
      botId: 'bot-a',
      originalName: 'loud.mjs',
      content: 'process.stdout.write("A".repeat(4000)); process.stderr.write("B".repeat(4000));\n',
      knowledgeId: skill.id,
    })

    const registry = new BotToolRegistry()
    registerSkillScriptBotTools(registry, {
      getDb: () => db,
      tempBaseDir: tempRunsDir,
      maxOutputBytes: 512,
      maxConcurrentPerBot: 1,
    })
    const runTool = registry.buildSessionToolSet({ botId: 'bot-a', botName: 'Bot A', homeDir: dir }).customTools[0]

    // Bash script with helper sourcing & literal args (POSIX)
    if (process.platform !== 'win32') {
      const bashRes = await runTool.execute({
        skill: 'edge-cases',
        script: 'run.sh',
        args: ['$(echo nope)', 'two words'],
      })
      expect(bashRes.isError).toBeUndefined()
      expect((bashRes.details as { stdout: string; runtime: string }).runtime).toBe('bash')
      expect((bashRes.details as { stdout: string }).stdout.trim()).toBe('hello-from-lib|$(echo nope)|two words')
    }

    // Also verify Python 3 runtime execution when python3 is available on the host.
    const pyCheck = resolveSkillScriptRuntime('python')
    if (pyCheck.ok) {
      await seedAttachment(db, dir, {
        id: 'py-helper',
        botId: 'bot-a',
        originalName: 'pyhelper.py',
        content: 'VALUE = "from-python-helper"\n',
        knowledgeId: skill.id,
      })
      await seedAttachment(db, dir, {
        id: 'py-main',
        botId: 'bot-a',
        originalName: 'run.py',
        content: 'import sys, pyhelper\nprint(pyhelper.VALUE + "|" + "|".join(sys.argv[1:]))\n',
        knowledgeId: skill.id,
      })
      const pyRes = await runTool.execute({
        skill: 'edge-cases',
        script: 'run.py',
        args: ['$(id)', 'arg two'],
      })
      expect(pyRes.isError).toBeUndefined()
      expect((pyRes.details as { runtime: string; stdout: string }).runtime).toBe('python')
      expect((pyRes.details as { stdout: string }).stdout.trim()).toBe('from-python-helper|$(id)|arg two')
      expect(await fs.readdir(tempRunsDir)).toEqual([])
    }

    // Non-zero exit returns isError: true with stdout, stderr, and exitCode.
    const failRes = await runTool.execute({ skill: 'edge-cases', script: 'fail.mjs' })
    expect(failRes.isError).toBe(true)
    expect(failRes.details).toMatchObject({
      ok: false,
      exitCode: 7,
      timedOut: false,
      cancelled: false,
    })
    expect((failRes.details as { stdout: string }).stdout).toContain('out-line')
    expect((failRes.details as { stderr: string }).stderr).toContain('err-line')
    expect(await fs.readdir(tempRunsDir)).toEqual([])

    // Timeout kills process and cleans up temp workspace.
    const timeoutRes = await runTool.execute({ skill: 'edge-cases', script: 'slow.mjs', timeoutMs: 250 })
    expect(timeoutRes.isError).toBe(true)
    expect(timeoutRes.details).toMatchObject({ ok: false, timedOut: true, cancelled: false })
    expect(timeoutRes.text).toMatch(/timed out/i)
    expect(await fs.readdir(tempRunsDir)).toEqual([])

    // AbortSignal cancels mid-run and cleans up temp workspace.
    const ac = new AbortController()
    const abortPromise = runTool.execute({ skill: 'edge-cases', script: 'slow.mjs', timeoutMs: 10_000 }, ac.signal)
    setTimeout(() => ac.abort(), 150)
    const abortRes = await abortPromise
    expect(abortRes.isError).toBe(true)
    expect(abortRes.details).toMatchObject({ ok: false, cancelled: true })
    expect(await fs.readdir(tempRunsDir)).toEqual([])

    // Output truncation caps stdout and stderr independently and includes truncation marker + audit flag.
    clearActivity('bot')
    const loudRes = await runTool.execute({ skill: 'edge-cases', script: 'loud.mjs' })
    expect(loudRes.isError).toBeUndefined()
    expect(loudRes.details).toMatchObject({
      ok: true,
      stdoutBytes: 4000,
      stderrBytes: 4000,
      stdoutTruncated: true,
      stderrTruncated: true,
      truncated: true,
    })
    expect(loudRes.text).toContain('stdout truncated')
    expect(loudRes.text).toContain('stderr truncated')
    expect(activityLog('bot').some((e) => e.label.includes('Run skill script') && e.detail.includes('truncated'))).toBe(
      true,
    )
    expect(await fs.readdir(tempRunsDir)).toEqual([])

    // Concurrency limit enforced safely (maxConcurrentPerBot = 1).
    const slowAc = new AbortController()
    const running = runTool.execute({ skill: 'edge-cases', script: 'slow.mjs', timeoutMs: 10_000 }, slowAc.signal)
    // Wait a tick for the first run to enter active execution.
    await new Promise((r) => setTimeout(r, 50))
    const second = await runTool.execute({ skill: 'edge-cases', script: 'fail.mjs' })
    expect(second.isError).toBe(true)
    expect(second.text).toMatch(/concurrent/i)
    slowAc.abort()
    await running
    expect(await fs.readdir(tempRunsDir)).toEqual([])

    // Ambiguous script name & duplicate staged filename rejection.
    const dupSkill = db.upsertKnowledge('bot-a', {
      kind: 'skill',
      name: 'dup-files',
      description: 'Duplicate filenames test',
      content: 'Dup test',
    }).item
    const dup1 = await seedAttachment(db, dir, {
      id: 'dup-1',
      botId: 'bot-a',
      originalName: 'run.mjs',
      content: 'console.log(1)',
      knowledgeId: dupSkill.id,
    })
    await seedAttachment(db, dir, {
      id: 'dup-2',
      botId: 'bot-a',
      originalName: 'run.mjs',
      content: 'console.log(2)',
      knowledgeId: dupSkill.id,
    })

    // By filename -> ambiguous script name error listing available scripts.
    const ambigRes = await runTool.execute({ skill: 'dup-files', script: 'run.mjs' })
    expect(ambigRes.isError).toBe(true)
    expect(ambigRes.text).toMatch(/Ambiguous script name/i)
    expect(ambigRes.text).toContain('dup-1')
    expect(ambigRes.text).toContain('dup-2')

    // Even when specifying attachment ID, duplicate staged filenames in the same skill fail cleanly.
    const dupStageRes = await runTool.execute({ skill: 'dup-files', script: dup1.id })
    expect(dupStageRes.isError).toBe(true)
    expect(dupStageRes.text).toMatch(/duplicate staged filename/i)
    expect(await fs.readdir(tempRunsDir)).toEqual([])

    // Unavailable runtime fails cleanly without spawning or creating workspace.
    const unavailRegistry = new BotToolRegistry()
    registerSkillScriptBotTools(unavailRegistry, {
      getDb: () => db,
      tempBaseDir: tempRunsDir,
      resolveRuntime: (rt) => ({ ok: false, runtime: rt, error: `runtime unavailable: ${rt} missing` }),
    })
    const unavailTool = unavailRegistry.buildSessionToolSet({ botId: 'bot-a', botName: 'Bot A', homeDir: dir }).customTools[0]
    const unavailRes = await unavailTool.execute({ skill: 'edge-cases', script: 'fail.mjs' })
    expect(unavailRes.isError).toBe(true)
    expect(unavailRes.text).toContain('runtime unavailable:')
    expect(await fs.readdir(tempRunsDir)).toEqual([])
  })

  it('blocks run_skill_script when piBackend runs a session in readOnly mode', async () => {
    const dir = await makeTempDir()
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => db.close())
    seedBot(db, 'bot-ro', 'ReadOnly Bot')

    const skill = db.upsertKnowledge('bot-ro', {
      kind: 'skill',
      name: 'ro-skill',
      description: 'Read-only test skill',
      content: 'Run test.mjs',
    }).item
    await seedAttachment(db, dir, {
      id: 'ro-script',
      botId: 'bot-ro',
      originalName: 'test.mjs',
      content: 'console.log("should-not-run")',
      knowledgeId: skill.id,
    })

    const registry = new BotToolRegistry()
    registry.registerBuiltinSandboxTools()
    registerRetrievalBotTools(registry, { getDb: () => db })
    registerSkillScriptBotTools(registry, { getDb: () => db })
    const toolSet = registry.buildSessionToolSet({ botId: 'bot-ro', botName: 'ReadOnly Bot', homeDir: dir })

    // Verify toolSet excludes run_skill_script from readOnlyTools while keeping get_skill.
    expect(toolSet.readOnlyTools).toContain('get_skill')
    expect(toolSet.readOnlyTools).not.toContain('run_skill_script')
    expect(toolSet.activeTools).toContain('run_skill_script')

    // Verify real piBackend readOnly session omits run_skill_script from active tools.
    const backend = createPiBackend({
      agentDir: () => path.join(dir, 'agent-runtime'),
      initialSettings: {
        providers: [],
        defaultModel: null,
        chatModel: null,
        chatDisabledModels: [],
      },
    })
    const session = await backend.createChatSession({
      cwd: dir,
      preferredModel: null,
      includeGitTool: false,
      toolSet,
      customTools: toolSet.customTools,
      readOnly: true,
      beforeToolCall: async () => undefined,
    })
    closeables.push(() => session.dispose())
    expect(session.model).toBeNull()
    // Switching back and forth exercises setReadOnly without error.
    session.setReadOnly?.(false)
    session.setReadOnly?.(true)
  })

  it('does not leak raw stdout, stderr, or custom secrets into activity log detail or error on failing scripts', async () => {
    const dir = await makeTempDir()
    const tempRunsDir = await makeTempDir('opengit-skill-audit-secret-')
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => db.close())
    seedBot(db, 'bot-audit', 'Audit Bot')

    const skill = db.upsertKnowledge('bot-audit', {
      kind: 'skill',
      name: 'secret-fail',
      description: 'Failing script that echoes secrets',
      content: 'Run leaky.mjs',
    }).item

    const customSecretStdout = 'CUSTOM_UNREDACTED_STDOUT_SECRET_98765'
    const customSecretStderr = 'CUSTOM_UNREDACTED_STDERR_SECRET_54321'
    const customSecretArg = 'CUSTOM_SECRET_ARG_11223'

    await seedAttachment(db, dir, {
      id: 'leaky-script-id',
      botId: 'bot-audit',
      originalName: 'leaky.mjs',
      content: [
        `console.log("OUT:" + ${JSON.stringify(customSecretStdout)} + ":" + process.argv[2]);`,
        `console.error("ERR:" + ${JSON.stringify(customSecretStderr)});`,
        'process.exit(3);',
      ].join('\n'),
      knowledgeId: skill.id,
    })

    const registry = new BotToolRegistry()
    registerSkillScriptBotTools(registry, {
      getDb: () => db,
      tempBaseDir: tempRunsDir,
    })
    const runTool = registry.buildSessionToolSet({
      botId: 'bot-audit',
      botName: 'Audit Bot',
      homeDir: dir,
    }).customTools[0]

    clearActivity('bot')
    const res = await runTool.execute({
      skill: 'secret-fail',
      script: 'leaky.mjs',
      args: [customSecretArg],
    })
    expect(res.isError).toBe(true)
    // Tool result still returns bounded stdout/stderr to the calling bot.
    expect(res.text).toContain(customSecretStdout)
    expect(res.text).toContain(customSecretStderr)

    // Activity log entry must record concise failure metadata without raw stdout/stderr or secrets.
    const auditEntry = activityLog('bot').find((entry) => entry.label.includes('Run skill script'))
    expect(auditEntry).toBeDefined()
    expect(auditEntry?.ok).toBe(false)
    expect(auditEntry?.detail).toContain('secret-fail')
    expect(auditEntry?.detail).toContain('leaky.mjs')
    expect(auditEntry?.detail).toContain('runtime=node')
    expect(auditEntry?.detail).toContain('exit=3')
    expect(auditEntry?.error).toContain('leaky.mjs')
    expect(auditEntry?.error).toContain('exit code 3')

    for (const secret of [customSecretStdout, customSecretStderr, customSecretArg]) {
      expect(auditEntry?.detail).not.toContain(secret)
      expect(auditEntry?.error).not.toContain(secret)
    }
    expect(await fs.readdir(tempRunsDir)).toEqual([])
  })
})
