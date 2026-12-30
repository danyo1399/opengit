import { existsSync, promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { AI_KEY, launchApp, openBotsWindow, type LaunchedApp } from './harness'

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

let app: LaunchedApp | null = null
const cleanups: (() => Promise<void>)[] = []
const prevExtractorEnv = process.env.OPENGIT_EXTRACT_BIN

afterEach(async () => {
  await app?.close()
  app = null
  if (prevExtractorEnv === undefined) delete process.env.OPENGIT_EXTRACT_BIN
  else process.env.OPENGIT_EXTRACT_BIN = prevExtractorEnv
  for (const fn of cleanups.splice(0)) await fn()
})

interface RecordedReq {
  messages: Array<{ role: string; text: string; imageCount: number; toolCallId?: string }>
  lastUser: string
  hasImages: boolean
  toolOutputs: string[]
}

type MockReply =
  | string
  | { type: 'text'; text: string }
  | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown> }

function extractParts(content: unknown): { text: string; imageCount: number } {
  if (typeof content === 'string') return { text: content, imageCount: 0 }
  if (Array.isArray(content)) {
    let text = ''
    let imageCount = 0
    for (const part of content) {
      if (typeof part === 'string') text += part
      else if (part && typeof part === 'object') {
        const p = part as { type?: string; text?: string }
        if (p.type === 'text' && typeof p.text === 'string') text += p.text
        if (p.type === 'image_url' || p.type === 'image') imageCount++
      }
    }
    return { text, imageCount }
  }
  return { text: '', imageCount: 0 }
}

async function startVisionAiServer(onRequest: (req: RecordedReq) => MockReply | Promise<MockReply>) {
  const requests: RecordedReq[] = []
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => {
      raw += String(c)
    })
    req.on('end', () => {
      void (async () => {
        if (req.method === 'GET' && req.url?.endsWith('/models')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ object: 'list', data: [{ id: 'vision-standin' }, { id: 'text-only' }] }))
          return
        }
        const parsed = JSON.parse(raw) as {
          stream?: boolean
          messages?: Array<{ role?: string; content?: unknown; tool_call_id?: string }>
        }
        const messages = (parsed.messages ?? []).map((m) => ({
          role: m.role ?? '',
          ...extractParts(m.content),
          ...(m.tool_call_id ? { toolCallId: m.tool_call_id } : {}),
        }))
        const userMsgs = messages.filter((m) => m.role === 'user')
        const last = userMsgs.at(-1)
        const toolOutputs = messages.filter((m) => m.role === 'tool').map((m) => m.text)
        const rec: RecordedReq = {
          messages,
          lastUser: last?.text ?? '',
          hasImages: (last?.imageCount ?? 0) > 0,
          toolOutputs,
        }
        requests.push(rec)
        const rawReply = await onRequest(rec)
        const answer: Exclude<MockReply, string> =
          typeof rawReply === 'string' ? { type: 'text', text: rawReply } : rawReply
        if (parsed.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          if (answer.type === 'tool_call') {
            res.end(
              [
                `data: ${JSON.stringify({
                  choices: [
                    {
                      index: 0,
                      delta: {
                        role: 'assistant',
                        tool_calls: [
                          {
                            index: 0,
                            id: answer.id,
                            type: 'function',
                            function: { name: answer.name, arguments: JSON.stringify(answer.args) },
                          },
                        ],
                      },
                      finish_reason: null,
                    },
                  ],
                })}\n\n`,
                `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
                'data: [DONE]\n\n',
              ].join(''),
            )
            return
          }
          res.end(
            [
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: answer.text }, finish_reason: null }] })}\n\n`,
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
              'data: [DONE]\n\n',
            ].join(''),
          )
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            id: 'standin',
            choices: [{ message: { role: 'assistant', content: answer.type === 'text' ? answer.text : '' }, finish_reason: 'stop' }],
          }),
        )
      })()
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const { port } = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((r) => server.close(() => r())),
  }
}

async function seedDualModelSettings(userDataDir: string, baseUrl: string) {
  const settings = {
    ai: {
      providers: [
        {
          id: 'custom-standin',
          kind: 'custom',
          name: 'Stand-in',
          api: 'openai-completions',
          baseUrl,
          apiKey: AI_KEY,
          enabled: true,
          models: [
            { id: 'vision-standin', name: 'Vision Stand-in', images: true, reasoning: false },
            { id: 'text-only', name: 'Text Only', images: false, reasoning: false },
          ],
        },
      ],
      defaultModel: { provider: 'custom-standin', id: 'vision-standin' },
      chatModel: { provider: 'custom-standin', id: 'vision-standin' },
      chatDisabledModels: [],
    },
  }
  await fs.writeFile(path.join(userDataDir, 'settings.json'), JSON.stringify(settings, null, 2), 'utf8')
}

async function makeMockExtractor(dir: string): Promise<string> {
  if (process.platform === 'win32') {
    const js = path.join(dir, 'extract.cjs')
    const cmd = path.join(dir, 'extract.cmd')
    await fs.writeFile(
      js,
      `process.stdout.write(JSON.stringify({ ok: true, markdown: "# PDF Summary\\n\\nUniqueTokenCobalt42", truncated: false }) + "\\n");`,
      'utf8',
    )
    await fs.writeFile(cmd, `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`, 'utf8')
    return cmd
  }
  const bin = path.join(dir, 'mock-opengit-extract')
  await fs.writeFile(
    bin,
    `#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ ok: true, markdown: "# PDF Summary\\n\\nUniqueTokenCobalt42", truncated: false }) + "\\n");\n`,
    { encoding: 'utf8', mode: 0o755 },
  )
  return bin
}

describe('Bots attachments E2E', () => {
  test('attaches image + PDF + video, blocks non-vision images, copies to store, extracts, inspects, jumps, and hard-deletes with deleted chip', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-att-e2e-'))
    const sampleDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-att-files-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    cleanups.push(() => fs.rm(sampleDir, { recursive: true, force: true }))

    const imgFile = path.join(sampleDir, 'mock-shot.png')
    const pdfFile = path.join(sampleDir, 'quarterly.pdf')
    const videoFile = path.join(sampleDir, 'clip.mp4')
    await fs.writeFile(imgFile, Buffer.from(TINY_PNG_BASE64, 'base64'))
    await fs.writeFile(pdfFile, '%PDF-1.4 stub', 'utf8')
    await fs.writeFile(videoFile, Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]))

    const mockBin = await makeMockExtractor(sampleDir)
    process.env.OPENGIT_EXTRACT_BIN = mockBin

    const ai = await startVisionAiServer((req) => {
      if (req.lastUser.includes('Describe this image')) {
        return 'A concise visual caption mentioning SapphireChart.'
      }
      return 'Got your attachments!'
    })
    cleanups.push(() => ai.close())

    await seedDualModelSettings(userDataDir, ai.url)
    app = await launchApp({ userDataDir })
    const { page } = app

    await page.getByTestId('welcome-view').waitFor()
    const botsPage = await openBotsWindow(app, { trigger: 'welcome' })

    // Create Bot A and Bot B to verify clearing pending attachments on bot switch.
    await botsPage.getByTestId('bots-new').click()
    await botsPage.getByLabel('Name').fill('Bot Alpha')
    await botsPage.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').filter({ hasText: 'Bot Alpha' }).waitFor()

    // Attach files via hidden file input.
    await botsPage.getByTestId('bot-file-input').setInputFiles([imgFile, pdfFile, videoFile])
    await botsPage.getByTestId('bot-attachments').waitFor()
    expect(await botsPage.getByTestId('bot-attachment-preview').count()).toBe(1)

    // Switch to non-vision model -> image guard appears and Send is disabled.
    await botsPage.getByTestId('bot-model').selectOption('custom-standin/text-only')
    await botsPage.getByTestId('bot-no-images').waitFor()
    expect(await botsPage.getByTestId('bot-send').isDisabled()).toBe(true)

    // Switch back to vision model -> guard clears and Send is enabled even with empty text (attachment-only send!).
    await botsPage.getByTestId('bot-model').selectOption('custom-standin/vision-standin')
    await botsPage.getByTestId('bot-no-images').waitFor({ state: 'detached', timeout: 5_000 })
    expect(await botsPage.getByTestId('bot-send').isDisabled()).toBe(false)

    // Preview pending image in ImagePreviewModal.
    await botsPage.getByTestId('bot-attachment-preview').click()
    await botsPage.getByTestId('image-preview-modal').waitFor()
    await botsPage.getByTestId('image-preview-close').click()

    // Create Bot B while pending attachments exist on Bot A, then confirm pending tray cleared.
    await botsPage.getByTestId('bots-new').click()
    await botsPage.getByLabel('Name').fill('Bot Beta')
    await botsPage.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').filter({ hasText: 'Bot Beta' }).waitFor()
    expect(await botsPage.getByTestId('bot-attachments').count()).toBe(0)

    // Go back to Bot Alpha, attach all 3 files, and send attachment-only message.
    await botsPage.getByTestId('bot-row').filter({ hasText: 'Bot Alpha' }).click()
    await botsPage.getByTestId('bot-chat-title').filter({ hasText: 'Bot Alpha' }).waitFor()
    await botsPage.getByTestId('bot-file-input').setInputFiles([imgFile, pdfFile, videoFile])
    await botsPage.getByTestId('bot-attachments').waitFor()
    await botsPage.getByTestId('bot-send').click()

    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Got your attachments!' }).waitFor()

    // Verify transcript image chip opens preview modal.
    await botsPage.getByTestId('chat-message-image-preview').click()
    await botsPage.getByTestId('image-preview-modal').waitFor()
    await botsPage.getByTestId('image-preview-close').click()

    // Verify prompt manifest + inline image reached the stand-in AI endpoint.
    const chatReq = ai.requests.find((r) => r.lastUser.includes('<attachments-manifest>'))
    expect(chatReq).toBeDefined()
    expect(chatReq!.hasImages).toBe(true)
    expect(chatReq!.lastUser).not.toContain('UniqueTokenCobalt42')

    // Open Attachments view and wait for async PDF extraction + post-turn image description.
    await botsPage.getByTestId('bot-attachments-toggle').click()
    await botsPage.getByTestId('bot-attachments-view').waitFor()
    expect(await botsPage.getByTestId('bot-attachment-item').count()).toBe(3)

    const pdfRow = botsPage.getByTestId('bot-attachment-item').filter({ hasText: 'quarterly.pdf' })
    await pdfRow.locator('[data-status="done"]').waitFor({ timeout: 10_000 })
    await pdfRow.getByTestId('bot-attachment-inspect-toggle').click()
    await botsPage.waitForFunction(
      () =>
        Array.from(document.querySelectorAll('[data-testid="bot-attachment-inspect"]')).some((el) =>
          (el.textContent ?? '').includes('UniqueTokenCobalt42'),
        ),
      undefined,
      { timeout: 5_000 },
    )
    expect(await pdfRow.getByTestId('bot-attachment-inspect').textContent()).toContain('UniqueTokenCobalt42')

    const imgRow = botsPage.getByTestId('bot-attachment-item').filter({ hasText: 'mock-shot.png' })
    await imgRow.locator('[data-status="done"]').waitFor({ timeout: 10_000 })
    await imgRow.getByTestId('bot-attachment-inspect-toggle').click()
    await botsPage.waitForFunction(
      () =>
        Array.from(document.querySelectorAll('[data-testid="bot-attachment-inspect"]')).some((el) =>
          (el.textContent ?? '').includes('SapphireChart'),
        ),
      undefined,
      { timeout: 5_000 },
    )
    expect(await imgRow.getByTestId('bot-attachment-inspect').textContent()).toContain('SapphireChart')

    const vidRow = botsPage.getByTestId('bot-attachment-item').filter({ hasText: 'clip.mp4' })
    expect(await vidRow.locator('[data-status="skipped"]').textContent()).toMatch(/Metadata only/i)

    // Delete the PDF attachment with confirmation and verify file removed from disk + deleted chip in transcript.
    const storedPath = await pdfRow.locator('.og-bots__att-stored').getAttribute('title')
    expect(storedPath && existsSync(storedPath)).toBe(true)
    await pdfRow.getByTestId('bot-attachment-delete').click()
    await botsPage.getByRole('button', { name: 'Delete attachment' }).click()
    await botsPage.waitForFunction(
      () => document.querySelectorAll('[data-testid="bot-attachment-item"]').length === 2,
      undefined,
      { timeout: 5_000 },
    )
    expect(await botsPage.getByTestId('bot-attachment-item').count()).toBe(2)
    expect(storedPath && existsSync(storedPath)).toBe(false)

    // Jump back to originating message from the video attachment.
    await vidRow.getByTestId('bot-attachment-jump').click()
    await botsPage.getByTestId('bot-transcript').waitFor()
    expect(await botsPage.getByTestId('chat-attachment-deleted').textContent()).toContain('quarterly.pdf')
  })

  test('degrades gracefully when sidecar is unavailable', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-att-nosidecar-'))
    const sampleDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-att-nsfiles-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    cleanups.push(() => fs.rm(sampleDir, { recursive: true, force: true }))

    process.env.OPENGIT_EXTRACT_BIN = ''
    const pdfFile = path.join(sampleDir, 'manual.pdf')
    await fs.writeFile(pdfFile, '%PDF-1.4 stub', 'utf8')

    const ai = await startVisionAiServer(() => 'Acknowledged without extractor.')
    cleanups.push(() => ai.close())

    await seedDualModelSettings(userDataDir, ai.url)
    app = await launchApp({ userDataDir })
    const { page } = app

    await page.getByTestId('welcome-view').waitFor()
    const botsPage = await openBotsWindow(app, { trigger: 'welcome' })
    await botsPage.getByTestId('bots-new').click()
    await botsPage.getByLabel('Name').fill('Offline Bot')
    await botsPage.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').filter({ hasText: 'Offline Bot' }).waitFor()

    await botsPage.getByTestId('bot-file-input').setInputFiles([pdfFile])
    await botsPage.getByTestId('bot-send').click()
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Acknowledged without extractor.' }).waitFor()

    await botsPage.getByTestId('bot-attachments-toggle').click()
    await botsPage.getByTestId('bot-attachments-view').waitFor()
    const row = botsPage.getByTestId('bot-attachment-item').filter({ hasText: 'manual.pdf' })
    await row.locator('[data-status="unavailable"]').waitFor({ timeout: 10_000 })
  })

  test('queues attachments sent while busy and executes bot attachment retrieval and management tools', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-att-queue-e2e-'))
    const sampleDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-att-qfiles-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    cleanups.push(() => fs.rm(sampleDir, { recursive: true, force: true }))

    const queuedFile = path.join(sampleDir, 'queued-note.txt')
    const createdArtifact = path.join(sampleDir, 'artifact.md')
    await fs.writeFile(queuedFile, 'QueuedUniqueNeedle77', 'utf8')
    await fs.writeFile(createdArtifact, '# Generated artifact\n\nArtifactBody88', 'utf8')

    process.env.OPENGIT_EXTRACT_BIN = ''

    let releaseFirstTurn!: () => void
    const firstTurnHeld = new Promise<void>((resolve) => {
      releaseFirstTurn = resolve
    })
    let firstTurnStarted!: () => void
    const firstTurnReady = new Promise<void>((resolve) => {
      firstTurnStarted = resolve
    })
    let toolStep = 0
    let addedAttachmentId = ''
    let searchedAttachmentId = ''
    let readOutput = ''

    const ai = await startVisionAiServer(async (req) => {
      if (req.lastUser.includes('Run attachment tools')) {
        if (toolStep === 0) {
          toolStep = 1
          return {
            type: 'tool_call',
            id: 'call-search-1',
            name: 'bot_search_history',
            args: { query: 'QueuedUniqueNeedle77' },
          }
        }
        if (toolStep === 1) {
          const searchOut = req.toolOutputs.at(-1) ?? ''
          const match = /attachmentId:\s*([a-f0-9-]+)/i.exec(searchOut)
          searchedAttachmentId = match?.[1] ?? ''
          toolStep = 2
          return {
            type: 'tool_call',
            id: 'call-read-1',
            name: 'bot_read_attachment',
            args: { attachmentId: searchedAttachmentId },
          }
        }
        if (toolStep === 2) {
          readOutput = req.toolOutputs.at(-1) ?? ''
          toolStep = 3
          return {
            type: 'tool_call',
            id: 'call-add-1',
            name: 'bot_attachment_add',
            args: { path: createdArtifact, name: 'artifact.md' },
          }
        }
        if (toolStep === 3) {
          const addOut = req.toolOutputs.at(-1) ?? ''
          const match = /attachmentId:\s*([a-f0-9-]+)/i.exec(addOut)
          addedAttachmentId = match?.[1] ?? ''
          toolStep = 4
          return {
            type: 'tool_call',
            id: 'call-del-1',
            name: 'bot_attachment_delete',
            args: { attachmentId: addedAttachmentId },
          }
        }
        return 'Attachment tools completed.'
      }
      if (req.lastUser.includes('Hold turn one')) {
        firstTurnStarted()
        await firstTurnHeld
        return 'Turn one finished.'
      }
      return 'Turn two processed queued attachment.'
    })
    cleanups.push(() => ai.close())

    await seedDualModelSettings(userDataDir, ai.url)
    app = await launchApp({ userDataDir })
    const { page } = app

    await page.getByTestId('welcome-view').waitFor()
    const botsPage = await openBotsWindow(app, { trigger: 'welcome' })
    await botsPage.getByTestId('bots-new').click()
    await botsPage.getByLabel('Name').fill('Queue Tools Bot')
    await botsPage.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').filter({ hasText: 'Queue Tools Bot' }).waitFor()

    // Start slow turn one.
    await botsPage.getByTestId('bot-input').fill('Hold turn one')
    await botsPage.getByTestId('bot-send').click()
    await firstTurnReady

    // While busy, attach a file and send attachment-only -> must queue instead of erroring.
    await botsPage.getByTestId('bot-file-input').setInputFiles([queuedFile])
    await botsPage.getByTestId('bot-attachments').waitFor()
    expect(await botsPage.getByTestId('bot-send').textContent()).toContain('Queue')
    await botsPage.getByTestId('bot-send').click()
    await botsPage.getByTestId('bot-queued').waitFor()
    expect(await botsPage.getByTestId('bot-queued-item').textContent()).toContain('queued-note.txt')

    // Release turn one and confirm queued turn two runs with the attachment.
    releaseFirstTurn()
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Turn one finished.' }).waitFor()
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Turn two processed queued attachment.' }).waitFor()

    // Wait for plain-text indexing to complete, verify lightweight list payload, then compact BEFORE search/retrieval.
    await botsPage.getByTestId('bot-attachments-toggle').click()
    await botsPage.getByTestId('bot-attachments-view').waitFor()
    await botsPage
      .getByTestId('bot-attachment-item')
      .filter({ hasText: 'queued-note.txt' })
      .locator('[data-status="done"]')
      .waitFor({ timeout: 10_000 })
    const botListRes = await page.evaluate(async () =>
      window.opengit.invoke<{ bots: Array<{ id: string; name: string }> }>('bots.list', []),
    )
    expect(botListRes.ok).toBe(true)
    const botId = botListRes.ok ? botListRes.value.bots.find((b) => b.name === 'Queue Tools Bot')?.id ?? '' : ''
    expect(botId).toBeTruthy()
    const listAttRes = await page.evaluate(
      async (id) =>
        window.opengit.invoke<{ attachments: Array<{ extractedText: string; hasExtractedText?: boolean }> }>(
          'bots.listAttachments',
          [id],
        ),
      botId,
    )
    expect(listAttRes.ok).toBe(true)
    if (listAttRes.ok) {
      expect(listAttRes.value.attachments[0].extractedText).toBe('')
      expect(listAttRes.value.attachments[0].hasExtractedText).toBe(true)
    }
    await botsPage.getByTestId('bot-attachments-back').click()

    // Trigger compaction before searching so post-compaction attachment retrieval is exercised end-to-end.
    const compactRes = await page.evaluate(
      async (id) => window.opengit.invoke('bots.compact', [id]),
      botId,
    )
    expect(compactRes.ok).toBe(true)
    await botsPage.getByTestId('bot-notice').filter({ hasText: /Compacted/i }).waitFor({ timeout: 10_000 })

    // Run tool sequence: bot_search_history -> bot_read_attachment -> bot_attachment_add -> bot_attachment_delete.
    await botsPage.getByTestId('bot-input').fill('Run attachment tools')
    await botsPage.getByTestId('bot-send').click()
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Attachment tools completed.' }).waitFor()

    expect(searchedAttachmentId).toBeTruthy()
    expect(readOutput).toContain('QueuedUniqueNeedle77')
    expect(addedAttachmentId).toBeTruthy()

    // Verify added attachment was hard-deleted while the original queued attachment remains.
    await botsPage.getByTestId('bot-attachments-toggle').click()
    await botsPage.getByTestId('bot-attachments-view').waitFor()
    expect(await botsPage.getByTestId('bot-attachment-item').count()).toBe(1)
    expect(await botsPage.getByTestId('bot-attachment-item').textContent()).toContain('queued-note.txt')

    // Verify activity log recorded bot-attributed add and delete operations.
    const botActivity = await page.evaluate(async () =>
      window.opengit.invoke<Array<{ label: string; detail: string; ok: boolean }>>('app.activityLog', ['bot']),
    )
    expect(botActivity.ok).toBe(true)
    if (botActivity.ok) {
      expect(botActivity.value.some((e) => e.label.includes('Add bot attachment'))).toBe(true)
      expect(botActivity.value.some((e) => e.label.includes('Delete bot attachment'))).toBe(true)
    }
  })
})
