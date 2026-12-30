import { existsSync, promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { AI_KEY, launchApp, openBotsWindow, type LaunchedApp } from './harness'

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

/** Generate a valid 0.25s 8kHz mono 16-bit PCM WAV buffer in pure JS. */
function makeMinimalWavBuffer(): Buffer {
  const sampleRate = 8000
  const numSamples = 2000 // 0.25s
  const dataSize = numSamples * 2
  const buf = Buffer.alloc(44 + dataSize)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(36 + dataSize, 4)
  buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20) // PCM
  buf.writeUInt16LE(1, 22) // mono
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(dataSize, 40)
  for (let i = 0; i < numSamples; i++) {
    const val = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 4000)
    buf.writeInt16LE(val, 44 + i * 2)
  }
  return buf
}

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

async function startStandinAiServer(onRequest: (req: RecordedReq) => MockReply | Promise<MockReply>) {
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
          res.end(JSON.stringify({ object: 'list', data: [{ id: 'vision-standin' }] }))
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

async function seedSettings(userDataDir: string, baseUrl: string) {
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
          models: [{ id: 'vision-standin', name: 'Vision Stand-in', images: true, reasoning: false }],
        },
      ],
      defaultModel: { provider: 'custom-standin', id: 'vision-standin' },
      chatModel: { provider: 'custom-standin', id: 'vision-standin' },
      chatDisabledModels: [],
    },
  }
  await fs.writeFile(path.join(userDataDir, 'settings.json'), JSON.stringify(settings, null, 2), 'utf8')
}

describe('Bot-authored message attachments, media thumbnails/playback, and deduplication E2E', () => {
  test('supports attachmentId refs (no dup), store:true image+video+audio with thumbnails/playback/dedupe, store:false path-only, message_bot attachments, and hard-delete-everywhere', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bot-msg-att-e2e-'))
    const sampleDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bot-msg-att-files-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    cleanups.push(() => fs.rm(sampleDir, { recursive: true, force: true }))

    process.env.OPENGIT_EXTRACT_BIN = ''

    const pdfPath = path.join(sampleDir, 'handbook.pdf')
    const imgPath = path.join(sampleDir, 'banner.png')
    const imgDupPath = path.join(sampleDir, 'banner-duplicate.png')
    const videoPath = path.join(sampleDir, 'demo-clip.webm')
    const audioPath = path.join(sampleDir, 'tone.wav')
    const pathOnlyDoc = path.join(sampleDir, 'ephemeral-note.txt')
    const sharedTextForBotB = path.join(sampleDir, 'handoff-notes.txt')

    await fs.writeFile(pdfPath, '%PDF-1.4 handbook stub', 'utf8')
    await fs.writeFile(imgPath, Buffer.from(TINY_PNG_BASE64, 'base64'))
    await fs.writeFile(imgDupPath, Buffer.from(TINY_PNG_BASE64, 'base64'))
    await fs.writeFile(audioPath, makeMinimalWavBuffer())
    await fs.writeFile(pathOnlyDoc, 'Ephemeral path-only content', 'utf8')
    await fs.writeFile(sharedTextForBotB, 'HandoffSecretMarker42', 'utf8')

    let storedPdfId = ''
    let botBId = ''
    let botBReadResult = ''
    let stepByTurn = new Map<string, number>()

    const ai = await startStandinAiServer((req) => {
      if (req.lastUser.includes('Describe this image')) {
        return 'A tiny green banner image.'
      }

      // Turn 1: user uploads handbook.pdf -> extract its attachmentId from <attachments-manifest>
      if (req.lastUser.includes('STORE_PDF_SEED')) {
        const match = /id="([a-f0-9-]+)"\s+name="handbook\.pdf"/i.exec(req.lastUser)
        if (match) storedPdfId = match[1]
        return 'PDF stored safely.'
      }

      // Turn 2: bot attaches existing PDF by attachmentId (no duplicate!)
      if (req.lastUser.includes('SEND_EXISTING_PDF')) {
        const step = stepByTurn.get('SEND_EXISTING_PDF') ?? 0
        if (step === 0) {
          stepByTurn.set('SEND_EXISTING_PDF', 1)
          return {
            type: 'tool_call',
            id: 'call-attach-pdf',
            name: 'bot_attach_files',
            args: { attachments: [{ attachmentId: storedPdfId }] },
          }
        }
        return 'Here is that PDF back.'
      }

      // Turn 3: bot attaches newly created image + playable video + playable audio (store: true)
      if (req.lastUser.includes('SEND_MEDIA_FILES')) {
        const step = stepByTurn.get('SEND_MEDIA_FILES') ?? 0
        if (step === 0) {
          stepByTurn.set('SEND_MEDIA_FILES', 1)
          return {
            type: 'tool_call',
            id: 'call-attach-media',
            name: 'bot_attach_files',
            args: {
              attachments: [
                { path: imgPath, store: true },
                { path: videoPath, store: true },
                { path: audioPath, store: true },
              ],
            },
          }
        }
        return 'Attached image, video, and audio!'
      }

      // Turn 4: bot attaches hash-duplicate image (should reuse existing banner.png row!)
      if (req.lastUser.includes('SEND_DUP_IMAGE')) {
        const step = stepByTurn.get('SEND_DUP_IMAGE') ?? 0
        if (step === 0) {
          stepByTurn.set('SEND_DUP_IMAGE', 1)
          return {
            type: 'tool_call',
            id: 'call-attach-dup',
            name: 'bot_attach_files',
            args: {
              attachments: [{ path: imgDupPath, name: 'banner-alias.png', store: true }],
            },
          }
        }
        return 'Sent duplicate image.'
      }

      // Turn 5: bot attaches path with store: false (path-only, no Attachments list row)
      if (req.lastUser.includes('SEND_PATH_ONLY')) {
        const step = stepByTurn.get('SEND_PATH_ONLY') ?? 0
        if (step === 0) {
          stepByTurn.set('SEND_PATH_ONLY', 1)
          return {
            type: 'tool_call',
            id: 'call-attach-pathonly',
            name: 'bot_attach_files',
            args: {
              attachments: [{ path: pathOnlyDoc, store: false }],
            },
          }
        }
        return 'Sent path-only file.'
      }

      // Turn 6: Bot A sends message_bot with attachment to Bot B
      if (req.lastUser.includes('MESSAGE_BOT_B_WITH_FILE')) {
        const step = stepByTurn.get('MESSAGE_BOT_B_WITH_FILE') ?? 0
        if (step === 0) {
          stepByTurn.set('MESSAGE_BOT_B_WITH_FILE', 1)
          return {
            type: 'tool_call',
            id: 'call-msg-bot-b',
            name: 'message_bot',
            args: {
              botId: botBId,
              text: 'Please inspect the attached handoff notes.',
              attachments: [{ path: sharedTextForBotB, store: true }],
            },
          }
        }
        return 'Forwarded to Bot B.'
      }

      // Bot B receives inbound bot-to-bot message -> inspects stored attachment via bot_read_attachment, then closes obligation!
      if (req.lastUser.includes('Please inspect the attached handoff notes.')) {
        const step = stepByTurn.get('BOT_B_INSPECT') ?? 0
        if (step === 0) {
          stepByTurn.set('BOT_B_INSPECT', 1)
          const match = /id="([a-f0-9-]+)"\s+name="handoff-notes\.txt"/i.exec(req.lastUser)
          if (match) {
            return {
              type: 'tool_call',
              id: 'call-bot-b-read',
              name: 'bot_read_attachment',
              args: { attachmentId: match[1] },
            }
          }
        }
        if (step === 1) {
          stepByTurn.set('BOT_B_INSPECT', 2)
          botBReadResult = req.toolOutputs.at(-1) ?? ''
          return {
            type: 'tool_call',
            id: 'call-bot-b-close',
            name: 'respond_to_message',
            args: { noResponse: true },
          }
        }
        return 'Inspected handoff notes!'
      }

      return 'Acknowledged.'
    })
    cleanups.push(() => ai.close())

    await seedSettings(userDataDir, ai.url)
    app = await launchApp({ userDataDir })
    const { page } = app

    await page.getByTestId('welcome-view').waitFor()

    // Synthesize a genuine Chromium-playable WebM video clip using canvas + MediaRecorder!
    const webmBase64 = await page.evaluate(async () => {
      const canvas = document.createElement('canvas')
      canvas.width = 64
      canvas.height = 64
      const ctx = canvas.getContext('2d')!
      ctx.fillStyle = '#2da44e'
      ctx.fillRect(0, 0, 64, 64)
      const stream = canvas.captureStream(10)
      const recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8' })
      const chunks: Blob[] = []
      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunks.push(ev.data)
      }
      const done = new Promise<string>((resolve, reject) => {
        recorder.onstop = async () => {
          const blob = new Blob(chunks, { type: 'video/webm' })
          const buf = new Uint8Array(await blob.arrayBuffer())
          let binary = ''
          for (let i = 0; i < buf.length; i++) binary += String.fromCharCode(buf[i])
          resolve(btoa(binary))
        }
        recorder.onerror = () => reject(new Error('MediaRecorder error'))
      })
      recorder.start()
      await new Promise((r) => setTimeout(r, 250))
      ctx.fillStyle = '#0969da'
      ctx.fillRect(0, 0, 64, 64)
      await new Promise((r) => setTimeout(r, 150))
      recorder.stop()
      return done
    })
    await fs.writeFile(videoPath, Buffer.from(webmBase64, 'base64'))

    // Open Bots window and create Bot B first, then Bot A.
    const botsPage = await openBotsWindow(app)

    await botsPage.getByTestId('bots-new').click()
    await botsPage.getByLabel('Name').fill('Bot Receiver')
    await botsPage.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').filter({ hasText: 'Bot Receiver' }).waitFor()

    await botsPage.getByTestId('bots-new').click()
    await botsPage.getByLabel('Name').fill('Bot Author')
    await botsPage.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').filter({ hasText: 'Bot Author' }).waitFor()

    const listRes = await botsPage.evaluate(async () =>
      window.opengit.invoke<{ bots: Array<{ id: string; name: string }> }>('bots.list', []),
    )
    expect(listRes.ok).toBe(true)
    const botAId = listRes.ok ? listRes.value.bots.find((b) => b.name === 'Bot Author')!.id : ''
    botBId = listRes.ok ? listRes.value.bots.find((b) => b.name === 'Bot Receiver')!.id : ''
    expect(botAId).toBeTruthy()
    expect(botBId).toBeTruthy()

    // 1. User attaches handbook.pdf, then bot attaches it back by attachmentId -> NO duplicate row!
    await botsPage.getByTestId('bot-file-input').setInputFiles([pdfPath])
    await botsPage.getByTestId('bot-input').fill('STORE_PDF_SEED')
    await botsPage.getByTestId('bot-send').click()
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'PDF stored safely.' }).waitFor()
    expect(storedPdfId).toBeTruthy()

    await botsPage.getByTestId('bot-input').fill('SEND_EXISTING_PDF')
    await botsPage.getByTestId('bot-send').click()
    const pdfReplyBubble = botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Here is that PDF back.' })
    await pdfReplyBubble.waitFor()
    expect(await pdfReplyBubble.getByTestId('chat-attachment-chip').textContent()).toContain('handbook.pdf')

    // Attachments list must still have ONLY 1 row (handbook.pdf), with 2 message jump pills!
    await botsPage.getByTestId('bot-attachments-toggle').click()
    await botsPage.getByTestId('bot-attachments-view').waitFor()
    expect(await botsPage.getByTestId('bot-attachment-item').count()).toBe(1)
    expect(await botsPage.getByTestId('bot-attachment-jumps').count()).toBe(1)
    await botsPage.getByTestId('bot-attachments-back').click()

    // 2. Bot attaches newly created image + video + audio with store: true -> thumbnails + playback + range streaming!
    await botsPage.getByTestId('bot-input').fill('SEND_MEDIA_FILES')
    await botsPage.getByTestId('bot-send').click()
    const mediaReplyBubble = botsPage
      .getByTestId('bot-message-assistant')
      .filter({ hasText: 'Attached image, video, and audio!' })
    await mediaReplyBubble.waitFor()

    // Image thumbnail & lightbox preview work.
    await mediaReplyBubble.getByTestId('chat-message-image-preview').waitFor()
    await mediaReplyBubble.getByTestId('chat-message-image-preview').click()
    await botsPage.getByTestId('image-preview-modal').waitFor()
    await botsPage.getByTestId('image-preview-close').click()

    // Video poster thumbnail captured & persisted via <video> + <canvas>!
    await mediaReplyBubble.getByTestId('chat-attachment-video').waitFor()
    await mediaReplyBubble.getByTestId('chat-attachment-video-thumb').waitFor({ timeout: 10_000 })

    // Inline video playback via opengit-media:// works!
    await mediaReplyBubble.getByTestId('chat-attachment-video-play').click()
    const videoEl = mediaReplyBubble.getByTestId('chat-attachment-video-player')
    await videoEl.waitFor()
    const videoSrc = await videoEl.getAttribute('src')
    expect(videoSrc).toMatch(/^opengit-media:\/\/attachment\//)

    // Verify HTTP Range 206 streaming works against the opengit-media:// URL directly from the renderer!
    const rangeCheck = await botsPage.evaluate(async (url) => {
      const res = await fetch(url, { headers: { Range: 'bytes=0-15' } })
      const bytes = new Uint8Array(await res.arrayBuffer())
      return { status: res.status, len: bytes.length, acceptRanges: res.headers.get('accept-ranges') }
    }, videoSrc!)
    expect(rangeCheck.status).toBe(206)
    expect(rangeCheck.len).toBe(16)
    expect(rangeCheck.acceptRanges).toBe('bytes')

    // Inline audio element present with opengit-media:// URL.
    const audioEl = mediaReplyBubble.getByTestId('chat-attachment-audio-player')
    await audioEl.waitFor()
    expect(await audioEl.getAttribute('src')).toMatch(/^opengit-media:\/\/attachment\//)

    // Wait for persisted video thumbnail to be saved in DB!
    await botsPage.waitForFunction(
      async (id) => {
        const res = await window.opengit.invoke<{
          attachments: Array<{ kind: string; thumbnailPath?: string | null }>
        }>('bots.listAttachments', [id])
        if (!res.ok) return false
        const vid = res.value.attachments.find((a) => a.kind === 'video')
        return Boolean(vid?.thumbnailPath)
      },
      botAId,
      { timeout: 10_000 },
    )

    // Attachments view shows 4 items (PDF, image, video with thumbnail, audio).
    await botsPage.getByTestId('bot-attachments-toggle').click()
    await botsPage.getByTestId('bot-attachments-view').waitFor()
    expect(await botsPage.getByTestId('bot-attachment-item').count()).toBe(4)
    await botsPage.getByTestId('bot-attachment-video-thumb').waitFor()
    await botsPage.getByTestId('bot-attachments-back').click()

    // Hash duplicate import reuses banner.png row (count stays 4, NOT 5!).
    await botsPage.getByTestId('bot-input').fill('SEND_DUP_IMAGE')
    await botsPage.getByTestId('bot-send').click()
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Sent duplicate image.' }).waitFor()
    const afterDupList = await botsPage.evaluate(
      async (id) => window.opengit.invoke<{ attachments: Array<{ id: string }> }>('bots.listAttachments', [id]),
      botAId,
    )
    expect(afterDupList.ok && afterDupList.value.attachments.length).toBe(4)

    // 3. Bot attaches path with store: false -> chip renders on assistant bubble WITHOUT adding to Attachments list!
    await botsPage.getByTestId('bot-input').fill('SEND_PATH_ONLY')
    await botsPage.getByTestId('bot-send').click()
    const pathOnlyBubble = botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Sent path-only file.' })
    await pathOnlyBubble.waitFor()
    const pathOnlyChip = pathOnlyBubble.getByTestId('chat-attachment-chip')
    expect(await pathOnlyChip.textContent()).toContain('ephemeral-note.txt')
    expect(await pathOnlyChip.getAttribute('data-stored')).toBe('false')
    const afterPathOnlyList = await botsPage.evaluate(
      async (id) => window.opengit.invoke<{ attachments: Array<{ id: string }> }>('bots.listAttachments', [id]),
      botAId,
    )
    expect(afterPathOnlyList.ok && afterPathOnlyList.value.attachments.length).toBe(4)

    // 4. Bot-to-bot message_bot with attachments -> Bot Receiver gets chip + prompt context and inspects via bot_read_attachment!
    await botsPage.getByTestId('bot-input').fill('MESSAGE_BOT_B_WITH_FILE')
    await botsPage.getByTestId('bot-send').click()
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Forwarded to Bot B.' }).waitFor()

    // Switch to Bot Receiver and confirm inbound message chip + bot_read_attachment output.
    await botsPage.getByTestId('bot-row').filter({ hasText: 'Bot Receiver' }).click()
    await botsPage.getByTestId('bot-chat-title').filter({ hasText: 'Bot Receiver' }).waitFor()
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Inspected handoff notes!' }).waitFor({ timeout: 10_000 })
    const inboundBotMsg = botsPage.getByTestId('bot-message-user').filter({ hasText: 'Please inspect the attached handoff notes.' })
    expect(await inboundBotMsg.getAttribute('data-origin')).toBe('bot')
    expect(await inboundBotMsg.getByTestId('chat-attachment-chip').textContent()).toContain('handoff-notes.txt')
    expect(botBReadResult).toContain('HandoffSecretMarker42')

    // 5. Switch back to Bot Author, delete shared banner.png (referenced by 2 messages) -> BOTH chips turn deleted and stored file + thumbnail deleted from disk!
    await botsPage.getByTestId('bot-row').filter({ hasText: 'Bot Author' }).click()
    await botsPage.getByTestId('bot-chat-title').filter({ hasText: 'Bot Author' }).waitFor()

    const preDeleteAtts = await botsPage.evaluate(
      async (id) =>
        window.opengit.invoke<{
          attachments: Array<{ id: string; originalName: string; storedPath: string; thumbnailPath?: string | null }>
        }>('bots.listAttachments', [id]),
      botAId,
    )
    expect(preDeleteAtts.ok).toBe(true)
    const bannerAtt = preDeleteAtts.ok
      ? preDeleteAtts.value.attachments.find((a) => a.originalName === 'banner.png')
      : undefined
    expect(bannerAtt).toBeDefined()
    expect(bannerAtt!.storedPath && existsSync(bannerAtt!.storedPath)).toBe(true)
    expect(bannerAtt!.thumbnailPath && existsSync(bannerAtt!.thumbnailPath)).toBe(true)

    await botsPage.getByTestId('bot-attachments-toggle').click()
    await botsPage.getByTestId('bot-attachments-view').waitFor()
    const bannerRow = botsPage.getByTestId('bot-attachment-item').filter({ hasText: 'banner.png' })
    await bannerRow.getByTestId('bot-attachment-delete').click()
    await botsPage.getByRole('button', { name: 'Delete attachment' }).click()
    await botsPage.waitForFunction(
      () => document.querySelectorAll('[data-testid="bot-attachment-item"]').length === 3,
      undefined,
      { timeout: 5_000 },
    )
    expect(existsSync(bannerAtt!.storedPath)).toBe(false)
    expect(existsSync(bannerAtt!.thumbnailPath!)).toBe(false)

    // Back in transcript, BOTH referencing messages now render deleted chips for banner.png / banner-alias.png!
    await botsPage.getByTestId('bot-attachments-back').click()
    await botsPage.getByTestId('bot-transcript').waitFor()
    const deletedChips = botsPage.getByTestId('chat-attachment-deleted')
    expect(await deletedChips.count()).toBe(2)
  })
})
