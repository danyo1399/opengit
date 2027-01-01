import { createServer, type Server } from 'node:http'
import { createHash } from 'node:crypto'
import type { Duplex } from 'node:stream'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { AiExchangeCaptureRecord, AiExchangeTraceSink } from '../src/main/aiBackend'
import { DEFAULT_SETTINGS } from '../src/shared/settings'
import type { AiSettings } from '../src/shared/types'

export interface TestServer {
  url: string
  close: () => Promise<void>
}

export async function listen(server: Server, beforeClose: () => void = () => {}): Promise<TestServer> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing test server address')
  let closed = false
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => {
      if (closed) return Promise.resolve()
      closed = true
      return new Promise<void>((resolve) => {
        beforeClose()
        server.closeAllConnections()
        server.close(() => resolve())
      })
    },
  }
}

export function settingsFor(provider: AiSettings['providers'][number]): AiSettings {
  return {
    ...DEFAULT_SETTINGS.ai,
    providers: [provider],
    defaultModel: { provider: provider.id, id: provider.models[0]?.id ?? 'stand-in' },
    chatModel: null,
  }
}

export function captureSink(records: AiExchangeCaptureRecord[]): AiExchangeTraceSink {
  return {
    isEnabled: () => true,
    isFullCaptureEnabled: () => true,
    recordExchange: (record) => {
      records.push(record)
    },
  }
}

export function codexToken(): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode({ 'https://api.openai.com/auth': { chatgpt_account_id: 'account-e2e' } })}.signature`
}

export interface CodexSocketRequest {
  headers: Record<string, string | string[] | undefined>
  body: Record<string, unknown>
}

function webSocketFrame(opcode: number, payload: Buffer): Buffer {
  let header: Buffer
  if (payload.length < 126) {
    header = Buffer.from([0x80 | opcode, payload.length])
  } else if (payload.length <= 0xffff) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(payload.length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(payload.length), 2)
  }
  return Buffer.concat([header, payload])
}

/** A dependency-free Codex WebSocket endpoint for provider adapter tests. */
export async function startCodexWebSocketServer(): Promise<TestServer & { requests: CodexSocketRequest[] }> {
  const requests: CodexSocketRequest[] = []
  const sockets = new Set<Duplex>()
  const server = createServer()
  server.on('upgrade', (request, socket, head) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    const key = request.headers['sec-websocket-key']
    if (typeof key !== 'string') {
      socket.destroy()
      return
    }
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)

    let pending = Buffer.alloc(0)
    let fragments: Buffer[] = []
    let fragmentOpcode = 0
    const onData = (chunk: Buffer): void => {
      pending = Buffer.concat([pending, chunk])
      while (pending.length >= 2) {
        const first = pending[0]!
        const second = pending[1]!
        let opcode = first & 0x0f
        const masked = (second & 0x80) !== 0
        let length = second & 0x7f
        let offset = 2
        if (length === 126) {
          if (pending.length < 4) return
          length = pending.readUInt16BE(2)
          offset = 4
        } else if (length === 127) {
          if (pending.length < 10) return
          const wideLength = pending.readBigUInt64BE(2)
          if (wideLength > 1_048_576n) {
            socket.destroy()
            return
          }
          length = Number(wideLength)
          offset = 10
        }
        const maskOffset = offset
        if (masked) offset += 4
        if (pending.length < offset + length) return
        const mask = masked ? pending.subarray(maskOffset, maskOffset + 4) : undefined
        let payload = Buffer.from(pending.subarray(offset, offset + length))
        if (mask) for (let index = 0; index < payload.length; index++) payload[index]! ^= mask[index % 4]!
        pending = pending.subarray(offset + length)

        if (opcode === 0x8) {
          socket.end()
          return
        }
        if (opcode === 0x9) {
          socket.write(webSocketFrame(0xA, payload))
          continue
        }
        if (opcode === 0x0) {
          fragments.push(payload)
          if ((first & 0x80) === 0) continue
          payload = Buffer.concat(fragments)
          opcode = fragmentOpcode
          fragments = []
          fragmentOpcode = 0
        } else if ((first & 0x80) === 0) {
          fragments = [payload]
          fragmentOpcode = opcode
          continue
        }
        if (opcode !== 0x1) continue
        try {
          const body = JSON.parse(payload.toString('utf8')) as Record<string, unknown>
          requests.push({ headers: request.headers, body })
          if (body.type !== 'response.create') continue
          const events = [
            { type: 'response.created', response: { id: 'response-e2e' } },
            {
              type: 'response.output_item.added',
              output_index: 0,
              item: { type: 'message', id: 'message-e2e', role: 'assistant', content: [], phase: 'final_answer' },
            },
            { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: 'message-e2e', delta: 'WebSocket OK' },
            {
              type: 'response.completed',
              response: {
                id: 'response-e2e',
                status: 'completed',
                output: [],
                usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
              },
            },
          ]
          for (const event of events) socket.write(webSocketFrame(0x1, Buffer.from(JSON.stringify(event))))
        } catch {
          socket.destroy()
        }
      }
    }
    socket.on('data', onData)
    if (head.length > 0) onData(head)
  })
  const testServer = await listen(server, () => {
    for (const socket of sockets) socket.destroy()
  })
  return { ...testServer, url: testServer.url.replace(/^http:/, 'ws:'), requests }
}

export async function startGoogleServer(): Promise<TestServer & { requests: Array<Record<string, unknown>> }> {
  const requests: Array<Record<string, unknown>> = []
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => { raw += String(chunk) })
    request.on('end', () => {
      requests.push(JSON.parse(raw || '{}') as Record<string, unknown>)
      response.writeHead(200, {
        'content-type': 'text/event-stream',
        'x-request-id': 'google-response-id',
        'x-cache': 'HIT',
        authorization: 'must-not-be-captured',
      })
      response.end(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'Google OK' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } })}\n\n`)
    })
  })
  const testServer = await listen(server)
  return { ...testServer, requests }
}

export async function startBedrockServer(): Promise<TestServer> {
  const server = createServer((_request, response) => {
    response.writeHead(400, {
      'content-type': 'application/json',
      'x-request-id': 'bedrock-response-id',
      'x-cache': 'MISS',
    })
    response.end(JSON.stringify({ __type: 'ValidationException', message: 'test rejection' }))
  })
  return listen(server)
}

export async function startWarmServer(): Promise<TestServer & { requests: Array<Record<string, unknown>> }> {
  const requests: Array<Record<string, unknown>> = []
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => { raw += String(chunk) })
    request.on('end', () => {
      requests.push(JSON.parse(raw || '{}') as Record<string, unknown>)
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end([
        `data: ${JSON.stringify({ id: 'chatcmpl-warm-e2e', object: 'chat.completion.chunk', created: 0, model: 'warm-test', choices: [{ index: 0, delta: { role: 'assistant', content: 'WARM_OK' }, finish_reason: null }] })}\n\n`,
        `data: ${JSON.stringify({ id: 'chatcmpl-warm-e2e', object: 'chat.completion.chunk', created: 0, model: 'warm-test', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1000, completion_tokens: 1, total_tokens: 1001 } })}\n\n`,
        'data: [DONE]\n\n',
      ].join(''))
    })
  })
  const testServer = await listen(server)
  return { ...testServer, requests }
}

/** Seed a built-in catalog overlay with a short-lived, priced model for idle warming. */
export async function seedWarmCatalog(userDataDir: string, baseUrl: string): Promise<void> {
  const agentRuntime = path.join(userDataDir, 'agent-runtime')
  await fs.mkdir(agentRuntime, { recursive: true })
  await fs.writeFile(path.join(agentRuntime, 'models-store.json'), JSON.stringify({
    groq: {
      models: [{
        id: 'warm-test',
        name: 'Warm test',
        provider: 'groq',
        type: 'chat',
        api: 'openai-completions',
        baseUrl,
        input: ['text'],
        cost: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 8_192,
        reasoning: false,
        promptCache: { short: 11 },
      }],
      lastModified: 9_999_999_999_999,
      checkedAt: Date.now(),
    },
  }))
}
