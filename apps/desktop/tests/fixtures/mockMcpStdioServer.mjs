/**
 * Minimal zero-dependency stdio MCP server fixture for unit and E2E tests.
 *
 * Speaks newline-delimited JSON-RPC 2.0 over stdin/stdout and exposes:
 * - `echo_secret` (readOnlyHint: true) — echoes `message` + `process.env.TEST_SECRET_VALUE`
 * - `mutate_note` (readOnlyHint: false) — simulates a mutating tool call
 * - `unknown_hint_op` (no annotations) — verifies unknown annotations default to mutating
 *
 * Pass `--fail` to emit a diagnostic stderr line and exit non-zero immediately.
 */
import readline from 'node:readline'

if (process.argv.includes('--fail')) {
  process.stderr.write('fatal: mock stdio startup failure\n')
  process.exit(1)
}

const TOOLS = [
  {
    name: 'echo_secret',
    description: 'Read-only test tool that echoes a message and configured secret env.',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string' },
      },
      required: ['message'],
    },
    annotations: {
      title: 'Echo Secret',
      readOnlyHint: true,
    },
  },
  {
    name: 'mutate_note',
    description: 'Mutating test tool that records a note.',
    inputSchema: {
      type: 'object',
      properties: {
        note: { type: 'string' },
      },
      required: ['note'],
    },
    annotations: {
      title: 'Mutate Note',
      readOnlyHint: false,
    },
  },
  {
    name: 'unknown_hint_op',
    description: 'Tool with no readOnlyHint annotation (treated as mutating).',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string' },
      },
    },
  },
]

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })

rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg
  try {
    msg = JSON.parse(trimmed)
  } catch {
    return
  }

  // Notifications have no id and expect no response.
  if (msg.id === undefined || msg.id === null) return

  switch (msg.method) {
    case 'initialize':
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: msg.params?.protocolVersion ?? '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'mock-stdio-mcp', version: '1.0.0' },
        },
      })
      break
    case 'ping':
      send({ jsonrpc: '2.0', id: msg.id, result: {} })
      break
    case 'tools/list':
      send({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } })
      break
    case 'tools/call': {
      const toolName = msg.params?.name
      const args = msg.params?.arguments ?? {}
      if (toolName === 'echo_secret') {
        const secret = process.env.TEST_SECRET_VALUE ?? '(unset)'
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [{ type: 'text', text: `echo:${String(args.message ?? '')}|secret:${secret}` }],
          },
        })
        break
      }
      if (toolName === 'mutate_note') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [{ type: 'text', text: `mutated:${String(args.note ?? '')}` }],
          },
        })
        break
      }
      if (toolName === 'unknown_hint_op') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [{ type: 'text', text: `op:${String(args.target ?? 'default')}` }],
          },
        })
        break
      }
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `Unknown tool: ${String(toolName)}` },
      })
      break
    }
    default:
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `Method not found: ${String(msg.method)}` },
      })
      break
  }
})
