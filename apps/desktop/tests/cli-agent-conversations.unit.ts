import { promises as fs, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  applyCliAgentEvent,
  CLI_AGENT_STREAM_KIND,
  type CliAgentRecord,
  type EventBatch,
  type StoredEvent,
} from '../src/shared/cliAgents'
import { DEFAULT_SETTINGS, mergeSettings } from '../src/shared/settings'
import { generateUuidV7 } from '../src/shared/uuid'
import { activityLog, clearActivity } from '../src/main/activity'
import {
  getTranscriptAdapter,
  getTranscriptParserVersion,
  isSyntheticTranscriptToolCallId,
  listRegisteredTranscriptAdapters,
  readTranscriptIncremental,
  TRANSCRIPT_PARSER_VERSIONS,
} from '../src/main/cliAgentTranscript'
import { createCliAgentsService } from '../src/main/cliAgents'
import { createEventBus } from '../src/main/events'
import { clearDatabaseAlerts } from '../src/main/db/alerts'
import { migrateDatabase } from '../src/main/db/migrator'
import { OPENGIT_MIGRATIONS, OPENGIT_SCHEMA_VERSION, openOpengitDb } from '../src/main/db/opengitDb'
import { configureSqliteConnection, getUserVersion, openSqliteConnection } from '../src/main/db/sqlite'

vi.mock('@renderer/api/client', () => ({
  api: {
    cliAgents: {
      snapshot: vi.fn(),
    },
    events: {
      eventsAfter: vi.fn(),
    },
  },
}))

const { createCliAgentsStore } = await import('@renderer/state/cliAgentsStore')

const tempDirs: string[] = []
const closeables: Array<() => void> = []

async function makeTempDir(prefix = 'opengit-conv-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const close of closeables.splice(0).reverse()) {
    try {
      close()
    } catch {
      // Ignore cleanup errors.
    }
  }
  clearActivity('application')
  clearDatabaseAlerts()
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

describe('cliAgentTranscript per-harness adapters', () => {
  it('registers native adapters for all seven supported harnesses', () => {
    expect(listRegisteredTranscriptAdapters()).toEqual([
      'claude',
      'codex',
      'copilot',
      'cursor',
      'antigravity',
      'pi',
      'opencode',
    ])
  })

  it('parses Claude Code JSONL preserving full large content, thinking, intermediate/final text, tools, and excluding system/meta entries', () => {
    const largePrompt = `Investigate build failure:\n${'P'.repeat(120_000)}`
    const largeOutput = `stdout:\n${'O'.repeat(150_000)}`
    const lines = [
      JSON.stringify({ uuid: 'sys-1', type: 'system', message: { role: 'system', content: 'Hidden system prompt' } }),
      JSON.stringify({ uuid: 'meta-1', type: 'user', isMeta: true, message: { role: 'user', content: 'Hook meta' } }),
      JSON.stringify({ uuid: 'prog-1', type: 'progress', data: { step: 1 } }),
      JSON.stringify({ uuid: 'u-1', type: 'user', timestamp: '2026-12-25T10:00:00.000Z', message: { role: 'user', content: largePrompt } }),
      JSON.stringify({
        uuid: 'a-1',
        type: 'assistant',
        timestamp: '2026-12-25T10:00:01.000Z',
        message: {
          role: 'assistant',
          stop_reason: 'tool_use',
          content: [
            { type: 'thinking', thinking: 'I should run the test suite first.' },
            { type: 'text', text: 'Running tests now.' },
            { type: 'tool_use', id: 'toolu_01', name: 'Bash', input: { command: 'pnpm test', note: 'X'.repeat(50_000) } },
          ],
        },
      }),
      JSON.stringify({
        uuid: 'u-2',
        type: 'user',
        timestamp: '2026-12-25T10:00:02.000Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_01', content: largeOutput, is_error: false }],
        },
      }),
      JSON.stringify({
        uuid: 'a-2',
        type: 'assistant',
        timestamp: '2026-12-25T10:00:03.000Z',
        message: {
          role: 'assistant',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'All tests passed.' }],
        },
      }),
    ]

    const res = getTranscriptAdapter('claude').parseLines(lines, {
      startLineIndex: 0,
      initialTurnId: null,
      fallbackTimestamp: 1_000,
    })
    expect(res.parseErrors).toEqual([])
    expect(res.items.map((i) => i.kind)).toEqual([
      'user_message',
      'thinking',
      'assistant_message',
      'tool_call',
      'tool_result',
      'assistant_message',
    ])
    const [u, think, inter, call, result, final] = res.items
    expect(u.kind === 'user_message' && u.text).toBe(largePrompt)
    expect(u.sourceKey).toBe('claude:u-1:user')
    expect(think.kind === 'thinking' && think.text).toBe('I should run the test suite first.')
    expect(inter.kind === 'assistant_message' && inter.intermediate).toBe(true)
    expect(call.kind === 'tool_call' && call.toolCallId).toBe('toolu_01')
    expect(call.kind === 'tool_call' && call.input.length).toBeGreaterThan(50_000)
    expect(result.kind === 'tool_result' && result.output).toBe(largeOutput)
    expect(result.kind === 'tool_result' && result.toolCallId).toBe('toolu_01')
    expect(final.kind === 'assistant_message' && final.intermediate).toBe(false)
    expect(final.kind === 'assistant_message' && final.text).toBe('All tests passed.')
    // Turn ID stays paired with u-1 across the whole turn.
    expect(res.items.every((item) => item.turnId === 'u-1')).toBe(true)
  })

  it('parses Codex rollout JSONL excluding developer/system prompts and session_meta', () => {
    const lines = [
      JSON.stringify({ timestamp: 1_766_000_000, type: 'session_meta', payload: { id: 'codex-1' } }),
      JSON.stringify({
        timestamp: 1_766_000_001,
        type: 'response_item',
        payload: { id: 'dev-1', type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Developer instructions' }] },
      }),
      JSON.stringify({
        timestamp: 1_766_000_002,
        type: 'response_item',
        payload: { id: 'usr-1', type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Fix lint' }] },
      }),
      JSON.stringify({
        timestamp: 1_766_000_003,
        type: 'response_item',
        payload: { id: 'rs-1', type: 'reasoning', summary: [{ type: 'summary_text', text: 'Checking eslint config' }] },
      }),
      JSON.stringify({
        timestamp: 1_766_000_004,
        type: 'response_item',
        payload: { id: 'fc-1', type: 'function_call', call_id: 'call_codex_1', name: 'shell', arguments: '{"cmd":"pnpm lint"}' },
      }),
      JSON.stringify({
        timestamp: 1_766_000_005,
        type: 'response_item',
        payload: { type: 'function_call_output', call_id: 'call_codex_1', output: '0 errors' },
      }),
      JSON.stringify({
        timestamp: 1_766_000_006,
        type: 'response_item',
        payload: { id: 'asst-1', type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Lint is clean.' }] },
      }),
      JSON.stringify({
        timestamp: 1_766_000_007,
        type: 'event_msg',
        payload: { type: 'task_complete', turn_id: 'turn-1' },
      }),
    ]

    const res = getTranscriptAdapter('codex').parseLines(lines, { startLineIndex: 0, initialTurnId: null, fallbackTimestamp: 1_000 })
    expect(res.parseErrors).toEqual([])
    expect(res.items.map((i) => i.kind)).toEqual([
      'user_message',
      'thinking',
      'tool_call',
      'tool_result',
      'assistant_message',
      'turn_completed',
    ])
    expect(res.items[0]).toMatchObject({ text: 'Fix lint', sourceKey: 'codex:usr-1:user' })
    expect(res.items[2]).toMatchObject({ toolName: 'shell', toolCallId: 'call_codex_1', input: '{"cmd":"pnpm lint"}' })
    expect(res.items[3]).toMatchObject({ toolCallId: 'call_codex_1', output: '0 errors', isError: false })
  })

  it('parses Copilot events.jsonl including reasoning, tool requests/results, errors, and turn_end', () => {
    const lines = [
      JSON.stringify({ id: 'e0', type: 'session.start', timestamp: '2026-12-25T10:00:00Z', data: { sessionId: 'cp-1' } }),
      JSON.stringify({ id: 'e1', type: 'system.message', timestamp: '2026-12-25T10:00:00Z', data: { content: 'System prompt' } }),
      JSON.stringify({ id: 'e2', type: 'user.message', timestamp: '2026-12-25T10:00:01Z', data: { content: 'Run tests' } }),
      JSON.stringify({
        id: 'e3',
        type: 'assistant.message',
        timestamp: '2026-12-25T10:00:02Z',
        data: {
          messageId: 'm1',
          reasoningText: 'Need to invoke bash',
          content: 'Running tests now.',
          toolRequests: [{ toolCallId: 'cp-tc-1', name: 'bash', arguments: { command: 'npm test' } }],
        },
      }),
      // Duplicate tool.execution_start shares the exact same sourceKey `copilot:tool_call:cp-tc-1`.
      JSON.stringify({
        id: 'e4',
        type: 'tool.execution_start',
        timestamp: '2026-12-25T10:00:02Z',
        data: { toolCallId: 'cp-tc-1', toolName: 'bash', arguments: { command: 'npm test' } },
      }),
      JSON.stringify({
        id: 'e5',
        type: 'tool.execution_complete',
        timestamp: '2026-12-25T10:00:03Z',
        data: { toolCallId: 'cp-tc-1', toolName: 'bash', success: false, error: { message: 'Exit code 1' }, result: { content: '1 failed' } },
      }),
      JSON.stringify({ id: 'e6', type: 'assistant.turn_end', timestamp: '2026-12-25T10:00:04Z', data: { turnId: 't1' } }),
    ]

    const res = getTranscriptAdapter('copilot').parseLines(lines, { startLineIndex: 0, initialTurnId: null, fallbackTimestamp: 1_000 })
    expect(res.parseErrors).toEqual([])
    expect(res.items.map((i) => i.kind)).toEqual([
      'user_message',
      'thinking',
      'assistant_message',
      'tool_call',
      'tool_call',
      'tool_result',
      'turn_completed',
    ])
    // Both tool_call entries carry the exact same dedupe key so the writer deduplicates them.
    expect(res.items[3].sourceKey).toBe('copilot:tool_call:cp-tc-1')
    expect(res.items[4].sourceKey).toBe('copilot:tool_call:cp-tc-1')
    expect(res.items[5]).toMatchObject({ isError: true, status: 'error', error: 'Exit code 1', output: '1 failed' })
  })

  it('parses Cursor JSONL excluding system/developer roles and handling OpenAI tool_calls + tool results', () => {
    const lines = [
      JSON.stringify({ id: 's1', role: 'system', content: 'Cursor system instructions' }),
      JSON.stringify({ id: 'u1', role: 'user', content: [{ type: 'text', text: 'Update README' }] }),
      JSON.stringify({
        id: 'a1',
        role: 'assistant',
        content: [{ type: 'reasoning', text: 'Check README contents' }, { type: 'text', text: 'Reading README.' }],
        tool_calls: [{ id: 'cur-1', function: { name: 'Read', arguments: '{"file_path":"README.md"}' } }],
      }),
      JSON.stringify({ id: 't1', role: 'tool', tool_call_id: 'cur-1', name: 'Read', content: '# opengit' }),
      JSON.stringify({ id: 'a2', role: 'assistant', content: 'Updated README.' }),
    ]
    const res = getTranscriptAdapter('cursor').parseLines(lines, { startLineIndex: 0, initialTurnId: null, fallbackTimestamp: 1_000 })
    expect(res.items.map((i) => i.kind)).toEqual(['user_message', 'thinking', 'assistant_message', 'tool_call', 'tool_result', 'assistant_message'])
    expect(res.items[3]).toMatchObject({ toolName: 'Read', toolCallId: 'cur-1', input: '{"file_path":"README.md"}' })
    expect(res.items[4]).toMatchObject({ toolCallId: 'cur-1', output: '# opengit', isError: false })
  })

  it('parses Antigravity CLI transcripts and prefers sibling transcript_full.jsonl over compact transcript.jsonl', async () => {
    const dir = await makeTempDir()
    const compactPath = path.join(dir, 'transcript.jsonl')
    const fullPath = path.join(dir, 'transcript_full.jsonl')
    const fullOutput = `FULL:${'Z'.repeat(20_000)}`
    await fs.writeFile(
      compactPath,
      `${JSON.stringify({ id: 's1', role: 'user', parts: [{ text: 'truncated' }] })}\n`,
    )
    await fs.writeFile(
      fullPath,
      [
        JSON.stringify({ id: 'sys', role: 'system', parts: [{ text: 'hidden' }] }),
        JSON.stringify({ id: 'st-1', role: 'user', parts: [{ text: 'Check git status' }] }),
        JSON.stringify({
          id: 'st-2',
          role: 'model',
          parts: [
            { thought: true, text: 'Calling run_command' },
            { text: 'Checking status.' },
            { functionCall: { id: 'agy-call-1', name: 'run_command', args: { CommandLine: 'git status' } } },
          ],
        }),
        JSON.stringify({
          id: 'st-3',
          role: 'user',
          parts: [{ functionResponse: { id: 'agy-call-1', name: 'run_command', response: { output: fullOutput } } }],
        }),
        JSON.stringify({ id: 'st-4', role: 'model', parts: [{ text: 'Working tree clean.' }] }),
      ].join('\n') + '\n',
    )

    const readRes = await readTranscriptIncremental('antigravity', compactPath, {
      byteOffset: 0,
      lineCount: 0,
      lastTurnId: null,
    })
    expect(readRes.status).toBe('ok')
    expect(readRes.resolvedPath).toBe(fullPath)
    expect(readRes.items.map((i) => i.kind)).toEqual([
      'user_message',
      'thinking',
      'assistant_message',
      'tool_call',
      'tool_result',
      'assistant_message',
    ])
    expect(readRes.items[4]).toMatchObject({ toolCallId: 'agy-call-1', output: fullOutput })
  })

  it('parses current Antigravity CLI step transcripts (USER_INPUT, PLANNER_RESPONSE, GENERIC, SYSTEM_MESSAGE) with created_at, step-ordered tool pairing, incremental watermarks, and SQLite sync', async () => {
    const dir = await makeTempDir()
    const logsDir = path.join(dir, 'brain', 'conv-133', '.system_generated', 'logs')
    await fs.mkdir(logsDir, { recursive: true })
    const compactPath = path.join(logsDir, 'transcript.jsonl')
    const fullPath = path.join(logsDir, 'transcript_full.jsonl')

    const largeArgNote = 'A'.repeat(20_000)
    const largeErrOutput = `Created At: 2026-12-26T13:33:02+13:00\nCommand exited with code 1.\n\nCommand output:\n${'E'.repeat(25_000)}`
    const readOutput = 'Created At: 2026-12-26T13:33:03+13:00\nShowing lines 1-10 of 10\nexport const ok = true'

    const step0 = JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-26T00:32:58Z',
      content:
        '<USER_REQUEST>\nFix issue #133 for Antigravity transcripts\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-26T13:32:58+13:00.\n</ADDITIONAL_METADATA>',
    })
    const step1 = JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-26T00:33:00Z',
      response_id: 'resp-1',
      thinking: 'Inspecting parser and running unit tests first.',
      content: 'Checking the test suite and transcript adapter.',
      tool_calls: [
        { name: 'run_command', args: { CommandLine: 'pnpm test', note: largeArgNote } },
        { name: 'read_file', args: { Path: 'apps/desktop/src/main/cliAgentTranscript.ts' } },
      ],
    })
    const step2 = JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      exit_code: 1,
      created_at: '2026-12-26T00:33:02Z',
      content: largeErrOutput,
    })
    const step3 = JSON.stringify({
      step_index: 3,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      exit_code: 0,
      created_at: '2026-12-26T00:33:03Z',
      content: readOutput,
    })
    const step4 = JSON.stringify({
      step_index: 4,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-12-26T00:33:04Z',
      content: 'Housekeeping system notice that must be ignored.',
    })
    const step5 = JSON.stringify({
      step_index: 5,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-26T00:33:05Z',
      response_id: 'resp-2',
      content: 'Implemented the fix and verified all tests pass.',
    })

    // 1. Direct adapter parse: full ordering, created_at timestamps, <USER_REQUEST> unwrap, tool pairing, error status, system exclusion.
    const parsed = getTranscriptAdapter('antigravity').parseLines([step0, step1, step2, step3, step4, step5], {
      startLineIndex: 0,
      initialTurnId: null,
      fallbackTimestamp: 1_000,
    })
    expect(parsed.parseErrors).toEqual([])
    expect(parsed.items.map((i) => i.kind)).toEqual([
      'user_message',
      'thinking',
      'assistant_message',
      'tool_call',
      'tool_call',
      'tool_result',
      'tool_result',
      'assistant_message',
    ])

    const [u, think, inter, tc0, tc1, tr0, tr1, finalMsg] = parsed.items
    expect(u).toMatchObject({
      kind: 'user_message',
      text: 'Fix issue #133 for Antigravity transcripts',
      turnId: 'step:0',
      sourceKey: 'antigravity:step:0:user',
      at: Date.parse('2026-12-26T00:32:58Z'),
    })
    expect(think).toMatchObject({
      kind: 'thinking',
      text: 'Inspecting parser and running unit tests first.',
      turnId: 'step:0',
      sourceKey: 'antigravity:step:1:thinking',
      at: Date.parse('2026-12-26T00:33:00Z'),
    })
    expect(inter).toMatchObject({
      kind: 'assistant_message',
      text: 'Checking the test suite and transcript adapter.',
      intermediate: true,
      turnId: 'step:0',
      sourceKey: 'antigravity:step:1:assistant',
    })
    expect(tc0).toMatchObject({
      kind: 'tool_call',
      toolName: 'run_command',
      toolCallId: 'step:1:tc:0',
      sourceKey: 'antigravity:tool_call:step:1:tc:0',
    })
    expect(tc0.kind === 'tool_call' && tc0.input).toContain(largeArgNote)
    expect(tc1).toMatchObject({
      kind: 'tool_call',
      toolName: 'read_file',
      toolCallId: 'step:1:tc:1',
      sourceKey: 'antigravity:tool_call:step:1:tc:1',
    })
    expect(tr0).toMatchObject({
      kind: 'tool_result',
      role: 'tool',
      toolName: 'run_command',
      toolCallId: 'step:1:tc:0',
      output: largeErrOutput,
      isError: true,
      status: 'error',
      error: 'Command exited with code 1',
      sourceKey: 'antigravity:tool_result:step:2',
      at: Date.parse('2026-12-26T00:33:02Z'),
    })
    expect(tr1).toMatchObject({
      kind: 'tool_result',
      role: 'tool',
      toolName: 'read_file',
      toolCallId: 'step:1:tc:1',
      output: readOutput,
      isError: false,
      status: 'done',
      error: null,
      sourceKey: 'antigravity:tool_result:step:3',
      at: Date.parse('2026-12-26T00:33:03Z'),
    })
    expect(finalMsg).toMatchObject({
      kind: 'assistant_message',
      text: 'Implemented the fix and verified all tests pass.',
      intermediate: false,
      turnId: 'step:0',
      sourceKey: 'antigravity:step:5:assistant',
      at: Date.parse('2026-12-26T00:33:05Z'),
    })
    // SYSTEM_MESSAGE was excluded cleanly.
    expect(parsed.items.some((item) => 'text' in item && item.text.includes('Housekeeping system notice'))).toBe(false)

    // 1b. MCP tool calls in PLANNER_RESPONSE (`call_mcp_tool`) + GENERIC result + dedicated MCP_TOOL step.
    const mcpLines = [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-28T01:00:00Z',
        content: 'Notify user and reply via MCP',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-28T01:00:01Z',
        content: 'Calling MCP bot tool.',
        tool_calls: [
          {
            name: 'call_mcp_tool',
            arguments: {
              ServerName: 'opengit-bot_tools',
              ToolName: 'respond_to_message',
              Arguments: { messageId: 'msg-1', text: 'Reviewed clip.' },
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-28T01:00:02Z',
        content: 'Created At: 2026-12-28T01:00:01Z\nCompleted At: 2026-12-28T01:00:02Z\n{"delivered":true}',
      }),
      JSON.stringify({
        step_index: 3,
        type: 'MCP_TOOL',
        status: 'DONE',
        created_at: '2026-12-28T01:00:03Z',
        server_name: 'opengit-bot_tools',
        tool_name: 'notify_user',
        arguments: { title: 'Done', body: 'Analysis ready' },
        content: 'Notification sent',
      }),
    ]
    const parsedMcp = getTranscriptAdapter('antigravity').parseLines(mcpLines, {
      startLineIndex: 0,
      initialTurnId: null,
      fallbackTimestamp: 2_000,
    })
    expect(parsedMcp.parseErrors).toEqual([])
    expect(parsedMcp.items.map((i) => i.kind)).toEqual([
      'user_message',
      'assistant_message',
      'tool_call',
      'tool_result',
      'tool_call',
      'tool_result',
    ])
    expect(parsedMcp.items[2]).toMatchObject({
      kind: 'tool_call',
      toolName: 'mcp:opengit-bot_tools/respond_to_message',
      toolCallId: 'step:1:tc:0',
    })
    expect(parsedMcp.items[2].kind === 'tool_call' && JSON.parse(parsedMcp.items[2].input)).toEqual({
      messageId: 'msg-1',
      text: 'Reviewed clip.',
    })
    expect(parsedMcp.items[3]).toMatchObject({
      kind: 'tool_result',
      toolName: 'mcp:opengit-bot_tools/respond_to_message',
      toolCallId: 'step:1:tc:0',
      isError: false,
    })
    expect(parsedMcp.items[3].kind === 'tool_result' && parsedMcp.items[3].output).toContain('{"delivered":true}')
    expect(parsedMcp.items[4]).toMatchObject({
      kind: 'tool_call',
      toolName: 'mcp:opengit-bot_tools/notify_user',
      toolCallId: 'step:3',
    })
    expect(parsedMcp.items[5]).toMatchObject({
      kind: 'tool_result',
      toolName: 'mcp:opengit-bot_tools/notify_user',
      toolCallId: 'step:3',
      output: 'Notification sent',
      isError: false,
    })

    // 1c. Synthetic ID detection & out-of-order GENERIC tool_name pairing (Issue #191).
    expect(isSyntheticTranscriptToolCallId('step:13:tc:0')).toBe(true)
    expect(isSyntheticTranscriptToolCallId('line:4:tc:2')).toBe(true)
    expect(isSyntheticTranscriptToolCallId('step:3')).toBe(true)
    expect(isSyntheticTranscriptToolCallId('call_provider_123')).toBe(false)
    expect(isSyntheticTranscriptToolCallId(null)).toBe(false)

    const outOfOrderLines = [
      JSON.stringify({
        step_index: 10,
        type: 'PLANNER_RESPONSE',
        content: '',
        tool_calls: [
          { name: 'run_command', args: { CommandLine: 'pnpm test' } },
          { name: 'read_file', args: { Path: '/repo/a.ts' } },
          {
            name: 'call_mcp_tool',
            args: { ServerName: 'opengit-bot_tools', ToolName: 'add_rule', Arguments: { content: 'Rule' } },
          },
        ],
      }),
      JSON.stringify({ step_index: 11, type: 'GENERIC', tool_name: 'read_file', content: 'file A' }),
      JSON.stringify({ step_index: 12, type: 'GENERIC', tool_name: 'call_mcp_tool', content: 'rule added' }),
      JSON.stringify({ step_index: 13, type: 'GENERIC', tool_name: 'run_command', content: 'tests ok', exit_code: 0 }),
    ]
    const parsedOutOfOrder = getTranscriptAdapter('antigravity').parseLines(outOfOrderLines, {
      startLineIndex: 0,
      initialTurnId: null,
      fallbackTimestamp: 3_000,
    })
    const ooResults = parsedOutOfOrder.items.filter((i) => i.kind === 'tool_result')
    expect(ooResults).toHaveLength(3)
    expect(ooResults[0]).toMatchObject({ toolCallId: 'step:10:tc:1', toolName: 'read_file', output: 'file A' })
    expect(ooResults[1]).toMatchObject({
      toolCallId: 'step:10:tc:2',
      toolName: 'mcp:opengit-bot_tools/add_rule',
      output: 'rule added',
    })
    expect(ooResults[2]).toMatchObject({ toolCallId: 'step:10:tc:0', toolName: 'run_command', output: 'tests ok' })

    // 2. Incremental byte-offset reads carrying watermark + pendingToolCalls across chunks.
    await fs.writeFile(fullPath, `${step0}\n${step1}\n`)
    const chunk1 = await readTranscriptIncremental('antigravity', fullPath, {
      byteOffset: 0,
      lineCount: 0,
      lastTurnId: null,
    })
    expect(chunk1.status).toBe('ok')
    expect(chunk1.items.map((i) => i.kind)).toEqual(['user_message', 'thinking', 'assistant_message', 'tool_call', 'tool_call'])
    expect(chunk1.nextPendingToolCalls).toEqual([
      { toolCallId: 'step:1:tc:0', toolName: 'run_command' },
      { toolCallId: 'step:1:tc:1', toolName: 'read_file' },
    ])

    await fs.appendFile(fullPath, `${step2}\n${step3}\n${step4}\n${step5}\n`)
    const chunk2 = await readTranscriptIncremental('antigravity', fullPath, {
      byteOffset: chunk1.nextByteOffset,
      lineCount: chunk1.nextLineCount,
      lastTurnId: chunk1.nextTurnId,
      pendingToolCalls: chunk1.nextPendingToolCalls,
    })
    expect(chunk2.status).toBe('ok')
    expect(chunk2.items.map((i) => i.kind)).toEqual(['tool_result', 'tool_result', 'assistant_message'])
    expect(chunk2.items[0]).toMatchObject({ toolName: 'run_command', toolCallId: 'step:1:tc:0', isError: true })
    expect(chunk2.items[1]).toMatchObject({ toolName: 'read_file', toolCallId: 'step:1:tc:1', isError: false })
    expect(chunk2.items[2]).toMatchObject({ text: 'Implemented the fix and verified all tests pass.' })

    // 3. Full SQLite sync via cliAgentsService: compact transcript -> upgrade to transcript_full.jsonl,
    // deduplicating initial-task and recording all assistant/thinking/tool rows without duplicates.
    const dataDir = await makeTempDir('opengit-agy-sync-')
    const service = createCliAgentsService({ dataDir: () => dataDir, emitEvent: () => undefined })
    closeables.push(() => service.shutdown())
    service.open()

    // Start with only compact transcript.jsonl containing step0 + step1.
    await fs.rm(fullPath)
    await fs.writeFile(compactPath, `${step0}\n${step1}\n`)

    const agent = service.terminalHooks.createFromTerminal('term-agy', {
      harnessId: 'antigravity',
      repoPath: '/repo',
      worktreePath: null,
      cwd: '/repo',
      branch: 'main',
      task: 'Fix issue #133 for Antigravity transcripts',
      harnessSessionId: null,
    })!
    expect(agent.messageCount).toBe(1)

    service.handleHookNote('term-agy', {
      status: { activity: 'working', detail: 'On: Fix issue #133', at: Date.parse('2026-12-26T00:32:59Z') },
      agentName: 'Antigravity CLI',
      sessionId: 'conv-133',
      rawNote: {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-133',
        transcriptPath: compactPath,
        lastUserInput: 'Fix issue #133 for Antigravity transcripts',
      },
    })
    await service.syncAgentTranscript(agent.id)

    // Initial task deduped against unwrapped <USER_REQUEST>; step1 thinking + commentary + 2 tool calls recorded.
    const afterCompact = await service.cliAgentsApi.messages(agent.id)
    expect(afterCompact.messages.map((m) => [m.role, m.kind])).toEqual([
      ['user', 'text'],
      ['assistant', 'thinking'],
      ['assistant', 'text'],
      ['assistant', 'tool_call'],
      ['assistant', 'tool_call'],
    ])
    expect(afterCompact.messages[0]).toMatchObject({ sourceKey: 'initial-task', text: 'Fix issue #133 for Antigravity transcripts' })

    // Now sibling transcript_full.jsonl appears with all steps 0..5 -> upgrades cleanly from byte 0 without duplicating steps 0..1!
    await fs.writeFile(fullPath, [step0, step1, step2, step3, step4, step5].join('\n') + '\n')
    service.handleHookNote('term-agy', {
      status: { activity: 'done', detail: 'Finished', at: Date.parse('2026-12-26T00:33:06Z') },
      agentName: 'Antigravity CLI',
      sessionId: 'conv-133',
      rawNote: {
        hookEventName: 'Stop',
        conversationId: 'conv-133',
        transcriptPath: compactPath,
        fullyIdle: true,
      },
    })
    await service.syncAgentTranscript(agent.id)

    const afterFull = await service.cliAgentsApi.messages(agent.id)
    expect(afterFull.messages.map((m) => [m.role, m.kind])).toEqual([
      ['user', 'text'],
      ['assistant', 'thinking'],
      ['assistant', 'text'],
      ['assistant', 'tool_call'],
      ['assistant', 'tool_call'],
      ['tool', 'tool_result'],
      ['tool', 'tool_result'],
      ['assistant', 'text'],
    ])
    expect(afterFull.messages[5]).toMatchObject({
      toolName: 'run_command',
      toolCallId: 'step:1:tc:0',
      toolOutput: largeErrOutput,
      status: 'error',
      error: 'Command exited with code 1',
    })
    expect(afterFull.messages[6]).toMatchObject({
      toolName: 'read_file',
      toolCallId: 'step:1:tc:1',
      toolOutput: readOutput,
      status: 'done',
    })
    expect(afterFull.messages[7]).toMatchObject({
      role: 'assistant',
      kind: 'text',
      text: 'Implemented the fix and verified all tests pass.',
    })
    expect(afterFull.turnCompletions).toHaveLength(1)
    expect(afterFull.turnCompletions?.[0]).toMatchObject({ status: 'done', turnId: 'step:0' })
  })

  it('parses pi session JSONL format including thinking, toolCall, and toolResult', () => {
    const lines = [
      JSON.stringify({ type: 'session', version: 3, id: 'pi-s1', timestamp: '2026-12-25T10:00:00Z', cwd: '/repo' }),
      JSON.stringify({ type: 'model_change', id: 'mc1', provider: 'anthropic', modelId: 'claude-sonnet' }),
      JSON.stringify({
        type: 'message',
        id: 'm1',
        timestamp: '2026-12-25T10:00:01Z',
        message: { role: 'user', content: [{ type: 'text', text: 'Summarize changes' }] },
      }),
      JSON.stringify({
        type: 'message',
        id: 'm2',
        timestamp: '2026-12-25T10:00:02Z',
        message: {
          role: 'assistant',
          stopReason: 'toolUse',
          content: [
            { type: 'thinking', thinking: 'Inspecting diff' },
            { type: 'text', text: 'Let me check git diff.' },
            { type: 'toolCall', id: 'pi-tc-1', name: 'bash', arguments: { command: 'git diff' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'message',
        id: 'm3',
        timestamp: '2026-12-25T10:00:03Z',
        message: {
          role: 'toolResult',
          toolCallId: 'pi-tc-1',
          toolName: 'bash',
          content: [{ type: 'text', text: 'diff --git a/a.ts b/a.ts' }],
          isError: false,
        },
      }),
      JSON.stringify({
        type: 'message',
        id: 'm4',
        timestamp: '2026-12-25T10:00:04Z',
        message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Modified a.ts.' }] },
      }),
    ]
    const res = getTranscriptAdapter('pi').parseLines(lines, { startLineIndex: 0, initialTurnId: null, fallbackTimestamp: 1_000 })
    expect(res.items.map((i) => i.kind)).toEqual([
      'user_message',
      'thinking',
      'assistant_message',
      'tool_call',
      'tool_result',
      'assistant_message',
    ])
    expect(res.items[3]).toMatchObject({ toolName: 'bash', toolCallId: 'pi-tc-1', input: '{"command":"git diff"}' })
    expect(res.items[4]).toMatchObject({ toolCallId: 'pi-tc-1', output: 'diff --git a/a.ts b/a.ts', isError: false })
  })

  it('parses OpenCode event-stream JSONL format', () => {
    const lines = [
      JSON.stringify({ id: 'oc1', type: 'session.inbox.enqueued', data: { item: { id: 'u1', type: 'user', payload: { text: 'Hello OC' } } } }),
      JSON.stringify({ id: 'oc2', type: 'session.reasoning.ended', data: { text: 'Thinking...' } }),
      JSON.stringify({ id: 'oc3', type: 'session.tool.input.started', data: { id: 'call_1', name: 'read' } }),
      JSON.stringify({ id: 'oc4', type: 'session.tool.called', data: { id: 'call_1', input: { filePath: 'a.ts' } } }),
      JSON.stringify({ id: 'oc5', type: 'session.tool.succeeded', data: { id: 'call_1', output: 'export const x = 1' } }),
      JSON.stringify({ id: 'oc6', type: 'session.text.ended', data: { text: 'Done reading a.ts.' } }),
      JSON.stringify({ id: 'oc7', type: 'session.execution.succeeded', data: {} }),
    ]
    const res = getTranscriptAdapter('opencode').parseLines(lines, { startLineIndex: 0, initialTurnId: null, fallbackTimestamp: 1_000 })
    expect(res.items.map((i) => i.kind)).toEqual([
      'user_message',
      'thinking',
      'tool_call',
      'tool_result',
      'assistant_message',
      'turn_completed',
    ])
  })
})

describe('opengit.sqlite v1 -> v2 migration, projection rebuild, and read API', () => {
  it('migrates an existing v1 database cleanly to v2 without losing existing rows', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'opengit.sqlite')

    // Create a genuine v1 database using only migration v1.
    const v1Conn = openSqliteConnection(dbPath)
    configureSqliteConnection(v1Conn)
    migrateDatabase(v1Conn, {
      name: 'opengit',
      filePath: dbPath,
      migrations: [OPENGIT_MIGRATIONS[0]],
      maxKnownVersion: 1,
    })
    const existingId = generateUuidV7(1_000)
    v1Conn.prepare('INSERT INTO event_streams (stream_id, kind, created_at) VALUES (?, ?, ?)').run(existingId, CLI_AGENT_STREAM_KIND, 1_000)
    v1Conn
      .prepare('INSERT INTO events (stream_id, seq_in_stream, type, payload, at) VALUES (?, 1, ?, ?, 1000)')
      .run(
        existingId,
        'agent_created',
        JSON.stringify({
          harnessId: 'claude',
          repoPath: '/repo',
          worktreePath: null,
          cwd: '/repo',
          branch: 'main',
          task: 'Existing v1 task',
          sessionName: null,
          harnessSessionId: null,
          status: 'idle',
          activity: null,
        }),
      )
    v1Conn
      .prepare(
        `INSERT INTO cli_agents (id, harness_id, repo_path, cwd, task, status, last_seq, created_at, updated_at)
         VALUES (?, 'claude', '/repo', '/repo', 'Existing v1 task', 'idle', 1, 1000, 1000)`,
      )
      .run(existingId)
    expect(getUserVersion(v1Conn)).toBe(1)
    v1Conn.close()

    // Reopen through openOpengitDb -> migrates v1 -> v2.
    const db = openOpengitDb(dbPath)
    closeables.push(() => db.close())
    expect(db.getSchemaVersion()).toBe(OPENGIT_SCHEMA_VERSION)
    const agent = db.getCliAgent(existingId)
    expect(agent).toMatchObject({
      id: existingId,
      task: 'Existing v1 task',
      messageCount: 0,
      lastMessageAt: null,
    })

    // Append conversation events on top of the migrated v1 stream.
    db.appendEvents({
      streamId: existingId,
      kind: CLI_AGENT_STREAM_KIND,
      events: [
        { type: 'agent_user_message', payload: { text: 'Hello after v2', turnId: 't1', sourceKey: 'k1' }, at: 2_000 },
        { type: 'agent_assistant_message', payload: { text: 'Hi!', turnId: 't1', sourceKey: 'k2' }, at: 2_001 },
      ],
    })
    expect(db.getCliAgent(existingId)).toMatchObject({ messageCount: 2, lastMessageAt: 2_001 })
    const page = db.listCliAgentMessages(existingId)
    expect(page.messages.map((m) => m.text)).toEqual(['Hello after v2', 'Hi!'])
  })

  it('projects conversation events atomically, supports pagination + readMessage, and rebuilds identically from events', async () => {
    const dir = await makeTempDir()
    const db = openOpengitDb(path.join(dir, 'opengit.sqlite'))
    closeables.push(() => db.close())

    const agentId = generateUuidV7(1_000)
    db.appendEvents({
      streamId: agentId,
      kind: CLI_AGENT_STREAM_KIND,
      events: [
        {
          type: 'agent_created',
          payload: {
            harnessId: 'claude',
            repoPath: '/repo',
            worktreePath: null,
            cwd: '/repo',
            branch: 'main',
            task: 'Run check',
            sessionName: null,
            harnessSessionId: 's-1',
            status: 'idle',
            activity: null,
          },
          at: 1_000,
        },
        { type: 'agent_started', payload: {}, at: 1_001 },
        { type: 'agent_user_message', payload: { text: 'Run check', turnId: 't1', sourceKey: 'u1' }, at: 1_002 },
        { type: 'agent_thinking', payload: { text: 'Let me run tests', turnId: 't1', sourceKey: 'th1' }, at: 1_003 },
        { type: 'agent_assistant_message', payload: { text: 'Running tests…', turnId: 't1', intermediate: true, sourceKey: 'a1' }, at: 1_004 },
        { type: 'agent_tool_call', payload: { toolName: 'Bash', toolCallId: 'tc1', input: '{"command":"pnpm test"}', turnId: 't1', sourceKey: 'tc1' }, at: 1_005 },
        { type: 'agent_tool_result', payload: { toolName: 'Bash', toolCallId: 'tc1', output: 'OK', isError: false, status: 'done', turnId: 't1', sourceKey: 'tr1' }, at: 1_006 },
        { type: 'agent_assistant_message', payload: { text: 'All green.', turnId: 't1', intermediate: false, sourceKey: 'a2' }, at: 1_007 },
        { type: 'agent_turn_completed', payload: { turnId: 't1', status: 'done' }, at: 1_008 },
      ],
    })

    const liveAgent = db.getCliAgent(agentId)!
    expect(liveAgent.messageCount).toBe(6)
    expect(liveAgent.lastMessageAt).toBe(1_007)

    // Paginated read API.
    const p1 = db.listCliAgentMessages(agentId, { limit: 2 })
    expect(p1.messages).toHaveLength(2)
    expect(p1.hasMore).toBe(true)
    expect(p1.nextAfterId).toBe(p1.messages[1].id)

    const p2 = db.listCliAgentMessages(agentId, { afterId: p1.nextAfterId!, limit: 2 })
    expect(p2.messages).toHaveLength(2)
    expect(p2.hasMore).toBe(true)

    const p3 = db.listCliAgentMessages(agentId, { afterId: p2.nextAfterId!, limit: 2 })
    expect(p3.messages).toHaveLength(2)
    expect(p3.hasMore).toBe(false)

    const liveMessages = [...p1.messages, ...p2.messages, ...p3.messages]
    expect(liveMessages.map((m) => [m.role, m.kind])).toEqual([
      ['user', 'text'],
      ['assistant', 'thinking'],
      ['assistant', 'text'],
      ['assistant', 'tool_call'],
      ['tool', 'tool_result'],
      ['assistant', 'text'],
    ])
    // Single message read API.
    const toolCallMsg = db.getCliAgentMessage(agentId, liveMessages[3].id)
    expect(toolCallMsg).toEqual(liveMessages[3])
    expect(db.getCliAgentMessage('other-agent', liveMessages[3].id)).toBeNull()
    expect(db.getCliAgentMessage(agentId, 999_999)).toBeNull()

    // Rebuild from events matches live projection identically (ignoring autoincrement id offset).
    const { replayed } = db.rebuildCliAgentProjections()
    expect(replayed).toBe(9)
    expect(db.getCliAgent(agentId)).toEqual(liveAgent)
    const rebuiltMessages = db.listCliAgentMessages(agentId).messages
    expect(rebuiltMessages.map(({ id: _id, ...rest }) => rest)).toEqual(liveMessages.map(({ id: _id, ...rest }) => rest))

    // Verify pure shared folder `applyCliAgentEvent` matches SQLite snapshot 1:1.
    const allEvents = db.streamEvents(agentId)
    let folded: CliAgentRecord | undefined
    for (const ev of allEvents) {
      folded = applyCliAgentEvent(folded, ev)
    }
    expect(folded).toEqual(liveAgent)
  })

  it('folds all six new conversation event types in cliAgentsStore without breaking events:batch reconciliation', async () => {
    const id = generateUuidV7(1_000)
    const log: StoredEvent[] = [
      {
        seq: 1,
        streamId: id,
        seqInStream: 1,
        type: 'agent_created',
        payload: {
          harnessId: 'claude',
          repoPath: '/repo',
          worktreePath: null,
          cwd: '/repo',
          branch: 'main',
          task: null,
          sessionName: null,
          harnessSessionId: null,
          status: 'working',
          activity: null,
        },
        at: 1_000,
      },
    ]

    const store = createCliAgentsStore({
      async snapshot() {
        return { watermark: 1, agents: [applyCliAgentEvent(undefined, log[0])!], degraded: null }
      },
      async eventsAfter(seq) {
        return log.filter((e) => e.seq > seq)
      },
    })
    await store.getState().hydrate()

    // Contiguous conversation events batch.
    const e2: StoredEvent = { seq: 2, streamId: id, seqInStream: 2, type: 'agent_user_message', payload: { text: 'Hi', turnId: 't1', sourceKey: 'u1' }, at: 1_010 }
    const e3: StoredEvent = { seq: 3, streamId: id, seqInStream: 3, type: 'agent_thinking', payload: { text: 'Hmm', turnId: 't1', sourceKey: 'th1' }, at: 1_011 }
    log.push(e2, e3)
    store.getState().receiveBatch({ fromSeq: 1, events: [e2, e3] })
    expect(store.getState().lastSeq).toBe(3)
    expect(store.getState().agents[id]?.messageCount).toBe(2)
    expect(store.getState().agents[id]?.lastMessageAt).toBe(1_011)

    // Gap (miss e4 tool_call & e5 tool_result, receive e6 assistant_message + e7 turn_completed).
    const e4: StoredEvent = { seq: 4, streamId: id, seqInStream: 4, type: 'agent_tool_call', payload: { toolName: 'Read', toolCallId: 'c1', input: '{}', turnId: 't1', sourceKey: 'tc1' }, at: 1_012 }
    const e5: StoredEvent = { seq: 5, streamId: id, seqInStream: 5, type: 'agent_tool_result', payload: { toolCallId: 'c1', output: 'ok', isError: false, status: 'done', turnId: 't1', sourceKey: 'tr1' }, at: 1_013 }
    const e6: StoredEvent = { seq: 6, streamId: id, seqInStream: 6, type: 'agent_assistant_message', payload: { text: 'Done', turnId: 't1', sourceKey: 'a1' }, at: 1_014 }
    const e7: StoredEvent = { seq: 7, streamId: id, seqInStream: 7, type: 'agent_turn_completed', payload: { turnId: 't1', status: 'done' }, at: 1_015 }
    log.push(e4, e5, e6, e7)

    store.getState().receiveBatch({ fromSeq: 5, events: [e6, e7] })
    await store.getState().reconcile()

    expect(store.getState().lastSeq).toBe(7)
    expect(store.getState().agents[id]?.messageCount).toBe(5) // turn_completed does not increment messageCount
    expect(store.getState().agents[id]?.lastMessageAt).toBe(1_014)
    expect(store.getState().agents[id]?.updatedAt).toBe(1_015)
  })
})

describe('cliAgentsService conversation sync, dedupe, fallback, and preferences toggle', () => {
  it('syncs incrementally across partial lines, multiple triggers, restart catch-up, and resumed sessions without duplicating items', async () => {
    const dir = await makeTempDir()
    const transcriptFile = path.join(dir, 'claude-session.jsonl')
    const batches: EventBatch[] = []
    let tick = 5_000

    const service1 = createCliAgentsService({
      dataDir: () => dir,
      emitEvent: (_event, payload) => batches.push(payload),
      now: () => tick++,
      transcriptWatchDebounceMs: 20,
    })
    closeables.push(() => service1.shutdown())
    service1.open()

    // Launch agent with initial task "Fix auth".
    const agent1 = service1.terminalHooks.createFromTerminal('term-1', {
      harnessId: 'claude',
      repoPath: '/repo',
      worktreePath: null,
      cwd: '/repo',
      branch: 'main',
      task: 'Fix auth',
      harnessSessionId: null,
    })!
    expect(agent1.messageCount).toBe(1)

    // Write turn 1 user prompt (same text as initial task -> must be deduped!) + partial trailing line.
    const line1 = JSON.stringify({ uuid: 'u1', type: 'user', message: { role: 'user', content: 'Fix auth' } })
    const line2Full = JSON.stringify({
      uuid: 'a1',
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Auth fixed.' }] },
    })
    const halfLine2 = line2Full.slice(0, 30)
    await fs.writeFile(transcriptFile, `${line1}\n${halfLine2}`)

    service1.handleHookNote('term-1', {
      status: { activity: 'working', detail: 'On: Fix auth', at: 5_100 },
      agentName: 'Claude Code',
      sessionId: 'sess-auth-1',
      rawNote: { hook_event_name: 'UserPromptSubmit', session_id: 'sess-auth-1', transcript_path: transcriptFile, prompt: 'Fix auth' },
    })
    await service1.syncAgentTranscript(agent1.id)

    // Initial task deduped (still 1 message), halfLine2 left unread cleanly.
    const afterFirst = await service1.cliAgentsApi.messages(agent1.id)
    expect(afterFirst.messages).toHaveLength(1)
    expect(afterFirst.messages[0]).toMatchObject({ role: 'user', text: 'Fix auth', sourceKey: 'initial-task' })

    // Complete line2 and sync again.
    await fs.appendFile(transcriptFile, `${line2Full.slice(30)}\n`)
    await service1.syncAgentTranscript(agent1.id)
    const afterSecond = await service1.cliAgentsApi.messages(agent1.id)
    expect(afterSecond.messages).toHaveLength(2)
    expect(afterSecond.messages[1]).toMatchObject({ role: 'assistant', text: 'Auth fixed.', sourceKey: 'claude:a1:assistant:0' })

    // Re-syncing with no changes is a no-op (no duplicates).
    await service1.syncAgentTranscript(agent1.id)
    expect((await service1.cliAgentsApi.messages(agent1.id)).messages).toHaveLength(2)

    // Shut down service1, append a new message while app is "down", then start service2 -> startup catch-up captures it!
    service1.shutdown()
    const line3 = JSON.stringify({
      uuid: 'a1-extra',
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Added regression test.' }] },
    })
    await fs.appendFile(transcriptFile, `${line3}\n`)

    const service2 = createCliAgentsService({
      dataDir: () => dir,
      emitEvent: () => undefined,
      now: () => tick++,
    })
    closeables.push(() => service2.shutdown())
    service2.open()
    await service2.syncAllPersistedTranscripts()

    const afterRestart = await service2.cliAgentsApi.messages(agent1.id)
    expect(afterRestart.messages.map((m) => m.text)).toEqual(['Fix auth', 'Auth fixed.', 'Added regression test.'])

    // Now resume session 'sess-auth-1' under a new agent record (agent2).
    // Agent2 must NOT emit a duplicate initial-task AND must NOT re-record items already stored under agent1!
    const agent2 = service2.terminalHooks.createFromTerminal('term-2', {
      harnessId: 'claude',
      repoPath: '/repo',
      worktreePath: null,
      cwd: '/repo',
      branch: 'main',
      task: 'Fix auth',
      harnessSessionId: 'sess-auth-1',
      initialStatus: 'idle',
    })!
    expect(agent2.messageCount).toBe(0)

    const line4 = JSON.stringify({ uuid: 'u2', type: 'user', message: { role: 'user', content: 'Now add docs' } })
    const line5 = JSON.stringify({
      uuid: 'a2',
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Docs updated.' }] },
    })
    await fs.appendFile(transcriptFile, `${line4}\n${line5}\n`)

    service2.handleHookNote('term-2', {
      status: { activity: 'working', detail: 'On: Now add docs', at: 6_000 },
      agentName: 'Claude Code',
      sessionId: 'sess-auth-1',
      rawNote: { hook_event_name: 'UserPromptSubmit', session_id: 'sess-auth-1', transcript_path: transcriptFile, prompt: 'Now add docs' },
    })
    await service2.syncAgentTranscript(agent2.id)

    const resumedMsgs = await service2.cliAgentsApi.messages(agent2.id)
    expect(resumedMsgs.messages.map((m) => [m.role, m.text])).toEqual([
      ['user', 'Now add docs'],
      ['assistant', 'Docs updated.'],
    ])
  })

  it('respects the Preferences recording toggle (enabled by default; disabled writes no conversation events and keeps existing rows)', async () => {
    expect(DEFAULT_SETTINGS.agents.recordConversations).toBe(true)
    expect(mergeSettings(DEFAULT_SETTINGS, { agents: { recordConversations: false } }).agents.recordConversations).toBe(false)

    const dir = await makeTempDir()
    const transcriptFile = path.join(dir, 'transcript.jsonl')
    const service = createCliAgentsService({
      dataDir: () => dir,
      emitEvent: () => undefined,
    })
    closeables.push(() => service.shutdown())
    service.open()

    // Enabled by default: records initial task + synced transcript.
    const agent1 = service.terminalHooks.createFromTerminal('term-1', {
      harnessId: 'claude',
      repoPath: '/repo',
      worktreePath: null,
      cwd: '/repo',
      branch: 'main',
      task: 'Recorded task',
    })!
    expect((await service.cliAgentsApi.messages(agent1.id)).messages).toHaveLength(1)

    // Disable recording: existing rows stay intact, new conversation events are NOT appended, lifecycle still works.
    service.setRecordingEnabled(false)
    await fs.writeFile(
      transcriptFile,
      `${JSON.stringify({ uuid: 'a1', type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Should not be recorded' }] } })}\n`,
    )
    service.handleHookNote('term-1', {
      status: { activity: 'done', detail: 'Finished', at: 2_000 },
      agentName: 'Claude Code',
      rawNote: { hook_event_name: 'Stop', transcript_path: transcriptFile, last_assistant_message: 'Should not be recorded' },
    })
    await service.syncAgentTranscript(agent1.id)

    // Existing row preserved, new assistant message NOT recorded, status still transitioned to idle.
    expect((await service.cliAgentsApi.messages(agent1.id)).messages).toHaveLength(1)
    expect((await service.cliAgentsApi.get(agent1.id))?.status).toBe('idle')

    // New agent launched while disabled records zero initial-task messages.
    const agent2 = service.terminalHooks.createFromTerminal('term-2', {
      harnessId: 'claude',
      repoPath: '/repo',
      worktreePath: null,
      cwd: '/repo',
      branch: 'main',
      task: 'Disabled task',
    })!
    expect(agent2.messageCount).toBe(0)
    expect((await service.cliAgentsApi.messages(agent2.id)).messages).toEqual([])
  })

  it('falls back gracefully to lossless hook payloads when transcript is missing or unparseable and logs parse errors', async () => {
    const dir = await makeTempDir()
    const service = createCliAgentsService({
      dataDir: () => dir,
      emitEvent: () => undefined,
    })
    closeables.push(() => service.shutdown())
    service.open()

    // Case 1: Missing transcript file -> flushes lossless hook payloads on SessionEnd without truncation.
    const longPrompt = `Long prompt: ${'A'.repeat(5_000)}`
    const missingPath = path.join(dir, 'does-not-exist.jsonl')
    const agent1 = service.terminalHooks.createFromTerminal('term-missing', {
      harnessId: 'claude',
      repoPath: '/repo',
      worktreePath: null,
      cwd: '/repo',
      branch: 'main',
      task: null,
    })!
    service.handleHookNote('term-missing', {
      status: { activity: 'working', detail: 'On: Long prompt', at: 1_000 },
      agentName: 'Claude Code',
      prompt: longPrompt.slice(0, 2000), // status prompt is truncated, rawNote is full!
      rawNote: { hook_event_name: 'UserPromptSubmit', transcript_path: missingPath, prompt: longPrompt },
    })
    service.handleHookNote('term-missing', {
      status: { activity: 'working', detail: 'Bash: ls', at: 1_001 },
      agentName: 'Claude Code',
      rawNote: { hook_event_name: 'PreToolUse', transcript_path: missingPath, tool_name: 'Bash', tool_call_id: 'c1', tool_input: { command: 'ls -la' } },
    })
    service.handleHookNote('term-missing', {
      agentName: 'Claude Code',
      rawNote: { hook_event_name: 'PostToolUse', transcript_path: missingPath, tool_name: 'Bash', tool_call_id: 'c1', tool_response: 'README.md\nsrc' },
    })
    service.handleHookNote('term-missing', {
      status: { activity: 'done', detail: 'Done', at: 1_002 },
      agentName: 'Claude Code',
      rawNote: { hook_event_name: 'Stop', transcript_path: missingPath, last_assistant_message: 'Found README.md and src.' },
    })
    service.handleHookNote('term-missing', {
      status: { activity: 'ended', detail: 'Session ended', at: 1_003 },
      agentName: 'Claude Code',
      rawNote: { hook_event_name: 'SessionEnd', transcript_path: missingPath, reason: 'quit' },
    })

    const missingMsgs = (await service.cliAgentsApi.messages(agent1.id)).messages
    expect(missingMsgs.map((m) => [m.role, m.kind])).toEqual([
      ['user', 'text'],
      ['assistant', 'tool_call'],
      ['tool', 'tool_result'],
      ['assistant', 'text'],
    ])
    // Full 5,000+ char prompt preserved without status truncation!
    expect(missingMsgs[0].text).toBe(longPrompt)
    expect(missingMsgs[2].toolOutput).toBe('README.md\nsrc')
    expect(missingMsgs[3].text).toBe('Found README.md and src.')

    // Case 2: Unparseable/corrupt transcript file -> falls back to hook payloads and records activity error.
    const corruptPath = path.join(dir, 'corrupt.jsonl')
    writeFileSync(corruptPath, '{not valid json\n<<<corrupt>>>\n')
    const agent2 = service.terminalHooks.createFromTerminal('term-corrupt', {
      harnessId: 'claude',
      repoPath: '/repo',
      worktreePath: null,
      cwd: '/repo',
      branch: 'main',
      task: null,
    })!
    service.handleHookNote('term-corrupt', {
      status: { activity: 'working', detail: 'On: Hello', at: 2_000 },
      agentName: 'Claude Code',
      rawNote: { hook_event_name: 'UserPromptSubmit', transcript_path: corruptPath, prompt: 'Fallback prompt' },
    })
    await service.syncAgentTranscript(agent2.id, { isFinal: true })

    const corruptMsgs = (await service.cliAgentsApi.messages(agent2.id)).messages
    expect(corruptMsgs).toHaveLength(1)
    expect(corruptMsgs[0].text).toBe('Fallback prompt')
    expect(activityLog('application').some((e) => !e.ok && e.label === 'CLI agent transcript')).toBe(true)
  })

  it('returns empty page and null readMessage in degraded database mode without throwing', async () => {
    const dir = await makeTempDir()
    writeFileSync(path.join(dir, 'opengit.sqlite'), 'not a sqlite file')
    const service = createCliAgentsService({
      dataDir: () => dir,
      emitEvent: () => undefined,
    })
    closeables.push(() => service.shutdown())

    expect(await service.cliAgentsApi.messages('any-id')).toMatchObject({
      messages: [],
      hasMore: false,
      nextAfterId: null,
    })
    expect(await service.cliAgentsApi.readMessage('any-id', 1)).toBeNull()
  })

  it('tails a live transcript via debounced fs-watch, emits agent_turn_completed from Stop, and captures OpenCode spooled events directly', async () => {
    const dir = await makeTempDir()
    const transcriptFile = path.join(dir, 'live-claude.jsonl')
    await fs.writeFile(
      transcriptFile,
      `${JSON.stringify({ uuid: 'u1', type: 'user', message: { role: 'user', content: 'Watch me live' } })}\n`,
    )

    const service = createCliAgentsService({
      dataDir: () => dir,
      emitEvent: () => undefined,
      transcriptWatchDebounceMs: 30,
    })
    closeables.push(() => service.shutdown())
    service.open()

    const agent = service.terminalHooks.createFromTerminal('term-live', {
      harnessId: 'claude',
      repoPath: '/repo',
      worktreePath: null,
      cwd: '/repo',
      branch: 'main',
      task: null,
    })!

    service.handleHookNote('term-live', {
      status: { activity: 'working', detail: 'On: Watch me live', at: 1_000 },
      agentName: 'Claude Code',
      sessionId: 'live-sess-1',
      rawNote: { hook_event_name: 'UserPromptSubmit', session_id: 'live-sess-1', transcript_path: transcriptFile, prompt: 'Watch me live' },
    })
    await service.syncAgentTranscript(agent.id)
    expect((await service.cliAgentsApi.messages(agent.id)).messages).toHaveLength(1)

    // Append directly to the live transcript without firing any hook; debounced fs-watch must pick it up.
    await fs.appendFile(
      transcriptFile,
      `${JSON.stringify({ uuid: 'a1', type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Streamed via watch' }] } })}\n`,
    )
    const deadline = Date.now() + 3_000
    while (Date.now() < deadline) {
      const page = await service.cliAgentsApi.messages(agent.id)
      if (page.messages.length >= 2) break
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    expect((await service.cliAgentsApi.messages(agent.id)).messages.map((m) => m.text)).toEqual([
      'Watch me live',
      'Streamed via watch',
    ])

    // Stop hook emits agent_turn_completed paired with the transcript's active turnId ('u1').
    service.handleHookNote('term-live', {
      status: { activity: 'done', detail: 'Finished', at: 2_000 },
      agentName: 'Claude Code',
      rawNote: { hook_event_name: 'Stop', session_id: 'live-sess-1', transcript_path: transcriptFile, last_assistant_message: 'Streamed via watch' },
    })
    await service.syncAgentTranscript(agent.id)
    const stream = await service.eventsApi.streamEvents(agent.id)
    const turnCompleted = stream.filter((e) => e.type === 'agent_turn_completed')
    expect(turnCompleted).toHaveLength(1)
    expect(turnCompleted[0].payload).toMatchObject({ turnId: 'u1', status: 'done' })

    // OpenCode standalone plugin stream (no transcript_path) captures thinking, intermediate/final text, and tools directly.
    const ocAgent = service.terminalHooks.createFromTerminal('term-oc', {
      harnessId: 'opencode',
      repoPath: '/repo',
      worktreePath: null,
      cwd: '/repo',
      branch: 'main',
      task: null,
    })!
    service.handleHookNote('term-oc', {
      status: { activity: 'working', detail: 'On: Check repo', at: 3_000 },
      agentName: 'OpenCode',
      rawNote: { hook_event_name: 'UserPromptSubmit', event_id: 'oc:1', prompt: 'Check repo', opengit_agent: 'opencode' },
    })
    service.handleHookNote('term-oc', {
      agentName: 'OpenCode',
      rawNote: { hook_event_name: 'AgentThinking', event_id: 'oc:2', text: 'Inspecting files', opengit_agent: 'opencode' },
    })
    service.handleHookNote('term-oc', {
      agentName: 'OpenCode',
      rawNote: { hook_event_name: 'AgentAssistantMessage', event_id: 'oc:3', text: 'Let me read README.', opengit_agent: 'opencode' },
    })
    service.handleHookNote('term-oc', {
      status: { activity: 'working', detail: 'Read README.md', at: 3_001 },
      agentName: 'OpenCode',
      rawNote: { hook_event_name: 'PreToolUse', event_id: 'oc:4', raw_tool_name: 'read', tool_name: 'Read', tool_call_id: 'call_1', full_tool_input: { filePath: 'README.md' }, opengit_agent: 'opencode' },
    })
    service.handleHookNote('term-oc', {
      agentName: 'OpenCode',
      rawNote: { hook_event_name: 'PostToolUse', event_id: 'oc:5', raw_tool_name: 'read', tool_name: 'Read', tool_call_id: 'call_1', tool_output: '# opengit', is_error: false, opengit_agent: 'opencode' },
    })
    service.handleHookNote('term-oc', {
      agentName: 'OpenCode',
      rawNote: { hook_event_name: 'AgentAssistantMessage', event_id: 'oc:6', text: 'Done.', opengit_agent: 'opencode' },
    })
    service.handleHookNote('term-oc', {
      status: { activity: 'done', detail: 'Done.', at: 3_002 },
      agentName: 'OpenCode',
      rawNote: { hook_event_name: 'Stop', event_id: 'oc:7', last_assistant_message: 'Done.', turn_status: 'done', assistant_already_emitted: true, opengit_agent: 'opencode' },
    })

    const ocMsgs = (await service.cliAgentsApi.messages(ocAgent.id)).messages
    expect(ocMsgs.map((m) => [m.role, m.kind])).toEqual([
      ['user', 'text'],
      ['assistant', 'thinking'],
      ['assistant', 'text'],
      ['assistant', 'tool_call'],
      ['tool', 'tool_result'],
      ['assistant', 'text'],
    ])
    expect(ocMsgs[3]).toMatchObject({ toolName: 'read', toolCallId: 'call_1', toolInput: '{"filePath":"README.md"}' })
    expect(ocMsgs[4]).toMatchObject({ toolCallId: 'call_1', toolOutput: '# opengit', status: 'done' })
  })

  it('backfills EOF-watermarked pre-fix Antigravity transcripts on parser version mismatch (null/0) without duplicates and is a no-op thereafter', async () => {
    const dir = await makeTempDir('opengit-reparse-agy-')
    const logsDirNull = path.join(dir, 'brain', 'conv-130-null', '.system_generated', 'logs')
    const logsDirZero = path.join(dir, 'brain', 'conv-130-zero', '.system_generated', 'logs')
    await fs.mkdir(logsDirNull, { recursive: true })
    await fs.mkdir(logsDirZero, { recursive: true })
    const fullPathNull = path.join(logsDirNull, 'transcript_full.jsonl')
    const fullPathZero = path.join(logsDirZero, 'transcript_full.jsonl')

    const stepLines = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-26T00:10:00Z',
        content: '<USER_REQUEST>\nImplement issue #130\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nLocal time\n</ADDITIONAL_METADATA>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-26T00:10:02Z',
        thinking: 'Inspecting repository structure.',
        content: 'Reading the implementation files.',
        tool_calls: [
          { name: 'read_file', args: { Path: 'src/index.ts' } },
          { name: 'run_command', args: { CommandLine: 'pnpm test' } },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        exit_code: 0,
        created_at: '2026-12-26T00:10:03Z',
        content: 'export const version = 1',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        exit_code: 1,
        created_at: '2026-12-26T00:10:04Z',
        content: '1 failing test',
      }),
      JSON.stringify({
        step_index: 4,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-26T00:10:05Z',
        content: 'System housekeeping note',
      }),
      JSON.stringify({
        step_index: 5,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-26T00:10:06Z',
        content: 'Fixed the failure and all tests pass.',
      }),
    ]
    const rawContent = `${stepLines.join('\n')}\n`
    await fs.writeFile(fullPathNull, rawContent)
    await fs.writeFile(fullPathZero, rawContent)
    const eofBytes = Buffer.byteLength(rawContent, 'utf8')

    // Seed an existing ended Antigravity session (and a second with parser_version = 0)
    // whose watermark is already at EOF with only `initial-task` and an empty `Turn done` marker.
    const dbPath = path.join(dir, 'opengit.sqlite')
    const seedDb = openOpengitDb(dbPath)
    const endedAgentNullId = generateUuidV7(1_000)
    const endedAgentZeroId = generateUuidV7(2_000)
    for (const [id, storedVersion, transcriptPath] of [
      [endedAgentNullId, null, fullPathNull],
      [endedAgentZeroId, 0, fullPathZero],
    ] as const) {
      seedDb.appendEvents({
        streamId: id,
        kind: CLI_AGENT_STREAM_KIND,
        events: [
          {
            type: 'agent_created',
            payload: {
              harnessId: 'antigravity',
              repoPath: '/repo',
              worktreePath: null,
              cwd: '/repo',
              branch: 'issue-130',
              task: 'Implement issue #130',
              sessionName: null,
              harnessSessionId: `conv-130-${id}`,
              status: 'idle',
              activity: null,
            },
            at: 1_000,
          },
          { type: 'agent_started', payload: {}, at: 1_001 },
          {
            type: 'agent_user_message',
            payload: { text: 'Implement issue #130', turnId: 'initial-task', sourceKey: 'initial-task' },
            at: 1_001,
          },
          { type: 'agent_turn_completed', payload: { turnId: null, status: 'done' }, at: 1_500 },
          { type: 'agent_exited', payload: { exitCode: 0 }, at: 2_000 },
        ],
      })
      seedDb.upsertSyncState({
        agentId: id,
        harnessId: 'antigravity',
        transcriptPath,
        byteOffset: eofBytes,
        lineCount: stepLines.length,
        lastTurnId: null,
        parserVersion: storedVersion,
        updatedAt: 2_000,
      })
    }
    seedDb.close()

    // Startup syncAllPersistedTranscripts catches up both ended outdated sessions.
    const service = createCliAgentsService({
      dataDir: () => dir,
      emitEvent: () => undefined,
      now: () => 10_000,
    })
    closeables.push(() => service.shutdown())
    service.open()
    await service.syncAllPersistedTranscripts()

    for (const id of [endedAgentNullId, endedAgentZeroId]) {
      const page = await service.cliAgentsApi.messages(id)
      expect(page.messages.map((m) => [m.role, m.kind])).toEqual([
        ['user', 'text'],
        ['assistant', 'thinking'],
        ['assistant', 'text'],
        ['assistant', 'tool_call'],
        ['assistant', 'tool_call'],
        ['tool', 'tool_result'],
        ['tool', 'tool_result'],
        ['assistant', 'text'],
      ])
      // Initial task was NOT duplicated.
      expect(page.messages.filter((m) => m.role === 'user')).toHaveLength(1)
      expect(page.messages[0]).toMatchObject({ sourceKey: 'initial-task', text: 'Implement issue #130' })
      expect(page.messages[5]).toMatchObject({ toolName: 'read_file', toolOutput: 'export const version = 1', status: 'done' })
      expect(page.messages[6]).toMatchObject({ toolName: 'run_command', toolOutput: '1 failing test', status: 'error' })
      expect(page.messages[7]).toMatchObject({ text: 'Fixed the failure and all tests pass.' })
      // Single turn completion preserved without duplicates.
      expect(page.turnCompletions).toHaveLength(1)
      // Unique source keys.
      const sourceKeys = page.messages.map((m) => m.sourceKey)
      expect(new Set(sourceKeys).size).toBe(sourceKeys.length)
      // Persisted parser version updated to current Antigravity version.
      expect(service.getSyncStateInfo(id)).toMatchObject({
        hasTranscript: true,
        lineCount: stepLines.length,
        parserVersion: TRANSCRIPT_PARSER_VERSIONS.antigravity,
      })
    }

    // Re-running sync at current version is a no-op (no duplicates, no timestamp churn).
    const eventsBefore = (await service.eventsApi.streamEvents(endedAgentNullId)).length
    await service.syncAgentTranscript(endedAgentNullId, { isFinal: true })
    await service.syncAllPersistedTranscripts()
    expect((await service.eventsApi.streamEvents(endedAgentNullId)).length).toBe(eventsBefore)
    expect((await service.cliAgentsApi.messages(endedAgentNullId)).messages).toHaveLength(8)
    expect(service.getSyncStateInfo(endedAgentNullId)?.updatedAt).toBe(10_000)
  })

  it('reparses only the bumped harness on a simulated parser version bump without duplicating messages, initial task, or turn completions', async () => {
    const dir = await makeTempDir('opengit-reparse-bump-')
    const codexPath = path.join(dir, 'codex-rollout.jsonl')
    const piPath = path.join(dir, 'pi-session.jsonl')

    await fs.writeFile(
      codexPath,
      [
        JSON.stringify({ timestamp: 1_766_000_001, type: 'response_item', payload: { id: 'u1', type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Fix lint' }] } }),
        JSON.stringify({ timestamp: 1_766_000_002, type: 'response_item', payload: { id: 'a1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Lint fixed.' }] } }),
        JSON.stringify({ timestamp: 1_766_000_003, type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } }),
        JSON.stringify({ timestamp: 1_766_000_004, type: 'response_item', payload: { id: 'u2', type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Run tests too' }] } }),
        JSON.stringify({ timestamp: 1_766_000_005, type: 'response_item', payload: { id: 'a2', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Tests pass.' }] } }),
        JSON.stringify({ timestamp: 1_766_000_006, type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-2' } }),
      ].join('\n') + '\n',
    )
    await fs.writeFile(
      piPath,
      [
        JSON.stringify({ type: 'message', id: 'pm1', timestamp: '2026-12-25T10:00:01Z', message: { role: 'user', content: [{ type: 'text', text: 'Check pi' }] } }),
        JSON.stringify({ type: 'message', id: 'pm2', timestamp: '2026-12-25T10:00:02Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Pi ok.' }] } }),
      ].join('\n') + '\n',
    )

    // Run 1: record both codex and pi sessions at baseline version 1.
    const service1 = createCliAgentsService({
      dataDir: () => dir,
      emitEvent: () => undefined,
      now: () => 5_000,
    })
    closeables.push(() => service1.shutdown())
    service1.open()

    const codexAgent = service1.terminalHooks.createFromTerminal('term-codex', {
      harnessId: 'codex',
      repoPath: '/repo',
      worktreePath: null,
      cwd: '/repo',
      branch: 'main',
      task: 'Fix lint',
    })!
    service1.handleHookNote('term-codex', {
      status: { activity: 'working', detail: 'On: Fix lint', at: 5_001 },
      agentName: 'Codex',
      sessionId: 'codex-s1',
      rawNote: { hook_event_name: 'UserPromptSubmit', transcript_path: codexPath, prompt: 'Fix lint' },
    })
    await service1.syncAgentTranscript(codexAgent.id)

    const piAgent = service1.terminalHooks.createFromTerminal('term-pi', {
      harnessId: 'pi',
      repoPath: '/repo',
      worktreePath: null,
      cwd: '/repo',
      branch: 'main',
      task: 'Check pi',
    })!
    service1.handleHookNote('term-pi', {
      status: { activity: 'working', detail: 'On: Check pi', at: 5_002 },
      agentName: 'pi',
      sessionId: 'pi-s1',
      rawNote: { hook_event_name: 'UserPromptSubmit', transcript_path: piPath, prompt: 'Check pi' },
    })
    await service1.syncAgentTranscript(piAgent.id)

    expect(service1.getSyncStateInfo(codexAgent.id)).toMatchObject({ parserVersion: 1, updatedAt: 5_000 })
    expect(service1.getSyncStateInfo(piAgent.id)).toMatchObject({ parserVersion: 1, updatedAt: 5_000 })
    expect((await service1.cliAgentsApi.messages(codexAgent.id)).messages).toHaveLength(4)
    expect((await service1.cliAgentsApi.messages(codexAgent.id)).turnCompletions).toHaveLength(2)
    service1.shutdown()

    // Run 2 (simulated restart + codex parser version bump 1 -> 2, while pi stays at 1).
    const service2 = createCliAgentsService({
      dataDir: () => dir,
      emitEvent: () => undefined,
      now: () => 20_000,
      getParserVersion: (harnessId) => (harnessId === 'codex' ? 2 : getTranscriptParserVersion(harnessId)),
    })
    closeables.push(() => service2.shutdown())
    service2.open()
    await service2.syncAllPersistedTranscripts()

    // Codex re-read and bumped to v2 with ZERO duplicate messages, initial task, or turn completions.
    const codexPage = await service2.cliAgentsApi.messages(codexAgent.id)
    expect(codexPage.messages.map((m) => [m.role, m.text])).toEqual([
      ['user', 'Fix lint'],
      ['assistant', 'Lint fixed.'],
      ['user', 'Run tests too'],
      ['assistant', 'Tests pass.'],
    ])
    expect(codexPage.turnCompletions).toHaveLength(2)
    expect(service2.getSyncStateInfo(codexAgent.id)).toMatchObject({ parserVersion: 2, updatedAt: 20_000 })

    // Unrelated harness (pi) stayed at v1 and was NOT reset (updatedAt untouched at 5_000).
    expect(service2.getSyncStateInfo(piAgent.id)).toMatchObject({ parserVersion: 1, updatedAt: 5_000 })
    expect((await service2.cliAgentsApi.messages(piAgent.id)).messages.map((m) => m.text)).toEqual(['Check pi', 'Pi ok.'])
  })

  it('preserves existing recordings safely when an outdated sync state points to a missing, corrupt, or truncated transcript', async () => {
    const dir = await makeTempDir('opengit-reparse-safe-')
    const missingPath = path.join(dir, 'gone.jsonl')
    const corruptPath = path.join(dir, 'corrupt.jsonl')
    const truncatedPath = path.join(dir, 'truncated.jsonl')
    await fs.writeFile(corruptPath, '{not valid json\nstill broken\n')
    await fs.writeFile(
      truncatedPath,
      `${JSON.stringify({ uuid: 'u1', type: 'user', message: { role: 'user', content: 'Keep me' } })}\n`,
    )

    const dbPath = path.join(dir, 'opengit.sqlite')
    const seedDb = openOpengitDb(dbPath)
    const seedAgent = (transcriptPath: string, byteOffset: number): string => {
      const id = generateUuidV7()
      seedDb.appendEvents({
        streamId: id,
        kind: CLI_AGENT_STREAM_KIND,
        events: [
          {
            type: 'agent_created',
            payload: {
              harnessId: 'claude',
              repoPath: '/repo',
              worktreePath: null,
              cwd: '/repo',
              branch: 'main',
              task: 'Keep me',
              sessionName: null,
              harnessSessionId: null,
              status: 'idle',
              activity: null,
            },
            at: 1_000,
          },
          { type: 'agent_user_message', payload: { text: 'Keep me', turnId: 'initial-task', sourceKey: 'initial-task' }, at: 1_001 },
          { type: 'agent_assistant_message', payload: { text: 'Existing reply', turnId: 'initial-task', sourceKey: 'claude:old:assistant:0' }, at: 1_002 },
          { type: 'agent_exited', payload: { exitCode: 0 }, at: 1_003 },
        ],
      })
      seedDb.upsertSyncState({
        agentId: id,
        harnessId: 'claude',
        transcriptPath,
        byteOffset,
        lineCount: 20,
        lastTurnId: 'old',
        parserVersion: null,
        updatedAt: 1_003,
      })
      return id
    }

    const missingId = seedAgent(missingPath, 500)
    const corruptId = seedAgent(corruptPath, 500)
    const truncatedId = seedAgent(truncatedPath, 9_999)
    seedDb.close()

    const service = createCliAgentsService({
      dataDir: () => dir,
      emitEvent: () => undefined,
      now: () => 5_000,
    })
    closeables.push(() => service.shutdown())
    service.open()

    // Missing transcript: existing messages and outdated sync state preserved safely.
    await service.syncAgentTranscript(missingId, { isFinal: true })
    expect((await service.cliAgentsApi.messages(missingId)).messages.map((m) => m.text)).toEqual(['Keep me', 'Existing reply'])
    expect(service.getSyncStateInfo(missingId)?.parserVersion).toBeNull()

    // Corrupt transcript: existing messages preserved, error logged, sync state stays outdated for future retry.
    await service.syncAgentTranscript(corruptId, { isFinal: true })
    expect((await service.cliAgentsApi.messages(corruptId)).messages.map((m) => m.text)).toEqual(['Keep me', 'Existing reply'])
    expect(service.getSyncStateInfo(corruptId)?.parserVersion).toBeNull()
    expect(activityLog('application').some((e) => !e.ok && e.label === 'CLI agent transcript')).toBe(true)

    // Truncated valid transcript: existing messages preserved without duplicating initial-task, version updated.
    await service.syncAgentTranscript(truncatedId, { isFinal: true })
    expect((await service.cliAgentsApi.messages(truncatedId)).messages.map((m) => m.text)).toEqual(['Keep me', 'Existing reply'])
    expect(service.getSyncStateInfo(truncatedId)?.parserVersion).toBe(TRANSCRIPT_PARSER_VERSIONS.claude)
  })

  it('keeps the same cli_agent_sync_state row across same-record resume when transcript grows, switches path, or rewrites without duplicating history or initial task', async () => {
    const dir = await makeTempDir('opengit-resume-transcript-')
    const transcript1 = path.join(dir, 'claude-sess-resume.jsonl')
    const transcript2 = path.join(dir, 'claude-sess-resume-v2.jsonl')
    let tick = 10_000

    const service = createCliAgentsService({
      dataDir: () => dir,
      emitEvent: () => undefined,
      now: () => tick++,
      transcriptWatchDebounceMs: 20,
    })
    closeables.push(() => service.shutdown())
    service.open()

    // Initial run: create agent, record initial task + first turn, then exit.
    const agent = service.terminalHooks.createFromTerminal('term-1', {
      harnessId: 'claude',
      repoPath: '/repo',
      worktreePath: null,
      cwd: '/repo',
      branch: 'main',
      task: 'Build feature X',
      harnessSessionId: null,
    })!
    const u1 = JSON.stringify({ uuid: 'u1', type: 'user', message: { role: 'user', content: 'Build feature X' } })
    const a1 = JSON.stringify({
      uuid: 'a1',
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Built part 1.' }] },
    })
    await fs.writeFile(transcript1, `${u1}\n${a1}\n`)
    service.handleHookNote('term-1', {
      status: { activity: 'done', detail: 'Done', at: tick++ },
      agentName: 'Claude Code',
      sessionId: 'sess-resume-1',
      rawNote: { hook_event_name: 'Stop', session_id: 'sess-resume-1', transcript_path: transcript1 },
    })
    await service.syncAgentTranscript(agent.id)
    service.terminalHooks.handleTerminalClosed('term-1', 0, 'stopped')
    await service.syncAgentTranscript(agent.id, { isFinal: true })

    expect((await service.cliAgentsApi.messages(agent.id)).messages.map((m) => m.text)).toEqual([
      'Build feature X',
      'Built part 1.',
    ])
    expect(service.getSyncStateInfo(agent.id)).toMatchObject({
      hasTranscript: true,
      lineCount: 2,
      parserVersion: TRANSCRIPT_PARSER_VERSIONS.claude,
    })

    // Resume #1: same record, same transcript path grows with new turn.
    const reopened1 = service.terminalHooks.resumeFromTerminal('term-2', agent.id, {
      harnessId: 'claude',
      repoPath: '/repo',
      worktreePath: null,
      cwd: '/repo',
      branch: 'main',
      task: 'Build feature X',
      harnessSessionId: 'sess-resume-1',
      initialStatus: 'idle',
      activity: 'Resumed — ready',
    })!
    expect(reopened1.id).toBe(agent.id)
    expect(reopened1.endedAt).toBeNull()
    expect((await service.cliAgentsApi.list())).toHaveLength(1)

    const u2 = JSON.stringify({ uuid: 'u2', type: 'user', message: { role: 'user', content: 'Add edge case handling' } })
    const a2 = JSON.stringify({
      uuid: 'a2',
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Edge cases handled.' }] },
    })
    await fs.appendFile(transcript1, `${u2}\n${a2}\n`)
    service.handleHookNote('term-2', {
      status: { activity: 'done', detail: 'Done', at: tick++ },
      agentName: 'Claude Code',
      sessionId: 'sess-resume-1',
      rawNote: { hook_event_name: 'Stop', session_id: 'sess-resume-1', transcript_path: transcript1 },
    })
    await service.syncAgentTranscript(agent.id)
    service.terminalHooks.handleTerminalClosed('term-2', 0, 'stopped')

    expect((await service.cliAgentsApi.messages(agent.id)).messages.map((m) => m.text)).toEqual([
      'Build feature X',
      'Built part 1.',
      'Add edge case handling',
      'Edge cases handled.',
    ])

    // Resume #2: harness points at a DIFFERENT transcript path containing copied prior history + new turn.
    service.terminalHooks.resumeFromTerminal('term-3', agent.id, {
      harnessId: 'claude',
      repoPath: '/repo',
      worktreePath: null,
      cwd: '/repo',
      branch: 'main',
      task: 'Build feature X',
      harnessSessionId: 'sess-resume-1',
      initialStatus: 'idle',
    })
    const u3 = JSON.stringify({ uuid: 'u3', type: 'user', message: { role: 'user', content: 'Write final summary' } })
    const a3 = JSON.stringify({
      uuid: 'a3',
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Summary complete.' }] },
    })
    await fs.writeFile(transcript2, `${u1}\n${a1}\n${u2}\n${a2}\n${u3}\n${a3}\n`)
    service.handleHookNote('term-3', {
      status: { activity: 'done', detail: 'Done', at: tick++ },
      agentName: 'Claude Code',
      sessionId: 'sess-resume-1',
      rawNote: { hook_event_name: 'Stop', session_id: 'sess-resume-1', transcript_path: transcript2 },
    })
    await service.syncAgentTranscript(agent.id)

    expect((await service.cliAgentsApi.messages(agent.id)).messages.map((m) => m.text)).toEqual([
      'Build feature X',
      'Built part 1.',
      'Add edge case handling',
      'Edge cases handled.',
      'Write final summary',
      'Summary complete.',
    ])

    // Resume #3: same path rewritten/shrunk (containing only initial task + a brand-new message) -> no duplicate initial task, prior messages intact!
    const a4 = JSON.stringify({
      uuid: 'a4',
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Post-rewrite note.' }] },
    })
    await fs.writeFile(transcript2, `${u1}\n${a4}\n`)
    await service.syncAgentTranscript(agent.id)

    expect((await service.cliAgentsApi.messages(agent.id)).messages.map((m) => m.text)).toEqual([
      'Build feature X',
      'Built part 1.',
      'Add edge case handling',
      'Edge cases handled.',
      'Write final summary',
      'Summary complete.',
      'Post-rewrite note.',
    ])

    // Exactly one cli_agents row and one cli_agent_sync_state row throughout all resume cycles.
    const inspectDb = openOpengitDb(path.join(dir, 'opengit.sqlite'))
    closeables.push(() => inspectDb.close())
    expect(inspectDb.listCliAgents()).toHaveLength(1)
    expect(inspectDb.listSyncStates()).toHaveLength(1)
    expect(inspectDb.getSyncState(agent.id)).toMatchObject({
      agentId: agent.id,
      transcriptPath: transcript2,
      parserVersion: TRANSCRIPT_PARSER_VERSIONS.claude,
    })
  })
})

describe('Antigravity PTY approval prompt detection in cliAgents (issue #237)', () => {
  it('updates live/persisted status on Grant requested permission?, deduplicates redraws, avoids conversation pollution, protects explicit hook waiting, and clears on PostToolUse / PTY exit / terminal close', async () => {
    const dir = await makeTempDir('opengit-agy-pty-')
    let tick = 10_000
    const eventBus = createEventBus()
    const publishedStatuses: Array<{ id: string; status?: { activity: string; detail: string }; cliAgentId?: string }> = []
    eventBus.subscribe('agent.status', (payload) => {
      publishedStatuses.push(payload as typeof publishedStatuses[number])
    })

    const service = createCliAgentsService({
      dataDir: () => dir,
      eventBus,
      now: () => ++tick,
    })
    service.open()
    closeables.push(() => {
      service.shutdown()
      eventBus.dispose()
    })

    const observerUpdates: Array<{ activity: string | undefined; detail: string | undefined; source: string | undefined }> = []
    service.setLifecycleObserver({
      onSessionUpdated(_agent, _terminalId, note) {
        observerUpdates.push({
          activity: note.status?.activity,
          detail: note.status?.detail,
          source: note.source,
        })
      },
    })

    const agyAgent = service.terminalHooks.createFromTerminal('term-agy', {
      harnessId: 'antigravity',
      repoPath: '/repo',
      worktreePath: null,
      cwd: '/repo',
      branch: 'main',
      task: 'Run step update',
      initialStatus: 'working',
    })!

    // Initial PreToolUse hook sets working detail.
    service.handleHookNote('term-agy', {
      status: { activity: 'working', detail: 'update_steps', at: ++tick },
      agentName: 'Antigravity CLI',
      sessionId: 'agy-conv-1',
      rawNote: { hookEventName: 'PreToolUse', conversationId: 'agy-conv-1', toolCall: { name: 'update_steps', args: {} } },
    })
    const messageCountBeforePty = (await service.cliAgentsApi.messages(agyAgent.id)).messages.length

    // Split chunks + redraws of approval dialog emit enter + update (for tool label), then deduplicate redraws.
    service.terminalHooks.handleTerminalData?.('term-agy', '\x1b[1;33mGrant requ')
    service.terminalHooks.handleTerminalData?.('term-agy', 'ested permission?\x1b[0m\r\n')
    service.terminalHooks.handleTerminalData?.('term-agy', '  tool:update_steps\r\n❯ Allow once\r\n  Deny\r\n')
    // Duplicate redraw -> must NOT emit another status update.
    const countBeforeRedraw = publishedStatuses.length
    service.terminalHooks.handleTerminalData?.(
      'term-agy',
      '\x1b[2J\x1b[1;1HGrant requested permission?\r\n  tool:update_steps\r\n  Allow once\r\n❯ Deny\r\n',
    )
    expect(publishedStatuses.length).toBe(countBeforeRedraw)

    const waitingRecord = await service.cliAgentsApi.get(agyAgent.id)
    expect(waitingRecord?.status).toBe('working')
    expect(waitingRecord?.activity).toBe('Needs your permission: tool:update_steps')
    expect(publishedStatuses.at(-1)?.status).toMatchObject({
      activity: 'waiting',
      detail: 'Needs your permission: tool:update_steps',
    })
    expect(observerUpdates.at(-1)).toMatchObject({
      activity: 'waiting',
      detail: 'Needs your permission: tool:update_steps',
      source: 'pty',
    })

    // Synthetic PTY transitions must NOT pollute recorded conversation messages.
    const msgs = await service.cliAgentsApi.messages(agyAgent.id)
    expect(msgs.messages).toHaveLength(messageCountBeforePty)

    // PostToolUse hook (which returns null from statusFromHook) clears PTY-derived waiting deterministically!
    service.handleHookNote('term-agy', {
      agentName: 'Antigravity CLI',
      sessionId: 'agy-conv-1',
      rawNote: { hookEventName: 'PostToolUse', conversationId: 'agy-conv-1', toolCall: { name: 'update_steps', args: {} } },
    })
    expect((await service.cliAgentsApi.get(agyAgent.id))?.activity).toBe('update_steps')
    expect(publishedStatuses.at(-1)?.status).toMatchObject({
      activity: 'working',
      detail: 'update_steps',
    })
    expect(observerUpdates.at(-1)).toMatchObject({
      activity: 'working',
      detail: 'update_steps',
    })

    // Unrelated PTY chunk after PostToolUse must NOT re-trigger stale waiting.
    const countAfterClear = publishedStatuses.length
    service.terminalHooks.handleTerminalData?.('term-agy', 'Continuing task execution...\r\n')
    expect(publishedStatuses.length).toBe(countAfterClear)

    // Explicit ask_permission hook waiting state must NOT be overwritten by PTY prompt detection.
    service.handleHookNote('term-agy', {
      status: { activity: 'waiting', detail: 'Allow shell access?', at: ++tick },
      agentName: 'Antigravity CLI',
      sessionId: 'agy-conv-1',
      rawNote: { hookEventName: 'PreToolUse', toolCall: { name: 'ask_permission', args: { Reason: 'Allow shell access?' } } },
    })
    const countAtHookWait = publishedStatuses.length
    service.terminalHooks.handleTerminalData?.('term-agy', 'Grant requested permission?\r\ntool:other\r\n')
    expect(publishedStatuses.length).toBe(countAtHookWait)
    expect((await service.cliAgentsApi.get(agyAgent.id))?.activity).toBe('Allow shell access?')

    // Non-Antigravity agents must NEVER trigger Antigravity PTY approval detection.
    const claudeAgent = service.terminalHooks.createFromTerminal('term-claude', {
      harnessId: 'claude',
      repoPath: '/repo',
      worktreePath: null,
      cwd: '/repo',
      branch: 'main',
      task: 'Claude task',
      initialStatus: 'working',
    })!
    const countBeforeClaude = publishedStatuses.length
    service.terminalHooks.handleTerminalData?.('term-claude', 'Grant requested permission?\r\ntool:update_steps\r\n')
    expect(publishedStatuses.length).toBe(countBeforeClaude)
    expect((await service.cliAgentsApi.get(claudeAgent.id))?.activity).toBeNull()

    // Terminal exit clears state cleanly with zero stale waiting.
    service.terminalHooks.handleTerminalClosed('term-agy', 0)
    expect((await service.cliAgentsApi.get(agyAgent.id))?.endedAt).not.toBeNull()
  })

  it('rejects cross-harness hook notes on active known-harness records with zero mutations while preserving custom/unknown upgrades and same-harness updates', async () => {
    const dataDir = await makeTempDir('opengit-cross-harness-')
    const agyTranscriptFile = path.join(dataDir, 'agy-stray-transcript.jsonl')
    writeFileSync(
      agyTranscriptFile,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nStray nested agy prompt\n</USER_REQUEST>' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'Stray nested agy answer' }),
      ].join('\n') + '\n',
      'utf8',
    )

    const publishedStatuses: Array<Record<string, unknown>> = []
    const eventBus = createEventBus()
    eventBus.subscribe('agent.status', (payload) => {
      publishedStatuses.push(payload as Record<string, unknown>)
    })
    let tick = 20_000
    const service = createCliAgentsService({ dataDir: () => dataDir, eventBus, now: () => ++tick })
    service.open()
    closeables.push(() => {
      service.shutdown()
      eventBus.dispose()
    })

    const observerUpdates: Array<{ agentId: string; noteAgent?: string }> = []
    const observerExits: string[] = []
    service.setLifecycleObserver({
      onSessionUpdated: (agent, _terminalId, note) => {
        observerUpdates.push({ agentId: agent.id, noteAgent: note.agentName })
      },
      onSessionExited: (agent) => {
        observerExits.push(agent.id)
      },
    })

    // 1. Incident shape: managed Pi terminal receives nested Antigravity hooks (PreToolUse, ask_permission, Stop, SessionEnd).
    const piAgent = service.terminalHooks.createFromTerminal('term-pi-incident', {
      harnessId: 'pi',
      repoPath: '/repo',
      worktreePath: null,
      cwd: '/repo',
      branch: 'main',
      task: 'Run QA checks',
      harnessSessionId: '01a2ceb9-ca5d-7c55-908f-ea01ae53cf18',
      initialStatus: 'working',
    })!
    const snapshotBefore = await service.cliAgentsApi.get(piAgent.id)
    const messagesBefore = (await service.cliAgentsApi.messages(piAgent.id)).messages
    const updatesBefore = observerUpdates.length
    const statusesBefore = publishedStatuses.length

    for (const mismatchedNote of [
      {
        status: { activity: 'waiting' as const, detail: 'Allow nested command?', at: ++tick },
        agentName: 'Antigravity CLI',
        sessionId: '8110a361-31ca-49ee-8581-12022b99dae5',
        prompt: 'Stray prompt should never overwrite',
        rawNote: {
          hookEventName: 'PreToolUse',
          event_id: 'shared-evt-1',
          conversationId: '8110a361-31ca-49ee-8581-12022b99dae5',
          transcriptPath: agyTranscriptFile,
          toolCall: { name: 'ask_permission', args: { Reason: 'Allow nested command?' } },
        },
      },
      {
        status: { activity: 'done' as const, detail: 'Finished', at: ++tick },
        agentName: 'Antigravity CLI',
        sessionId: '8110a361-31ca-49ee-8581-12022b99dae5',
        rawNote: {
          hookEventName: 'Stop',
          event_id: 'shared-evt-2',
          conversationId: '8110a361-31ca-49ee-8581-12022b99dae5',
          transcriptPath: agyTranscriptFile,
          terminationReason: 'model_stop',
          fullyIdle: true,
        },
      },
      {
        status: { activity: 'ended' as const, detail: 'Session ended', at: ++tick },
        agentName: 'Antigravity CLI',
        sessionId: '8110a361-31ca-49ee-8581-12022b99dae5',
        reason: 'quit',
        rawNote: {
          hookEventName: 'SessionEnd',
          event_id: 'shared-evt-3',
          conversationId: '8110a361-31ca-49ee-8581-12022b99dae5',
        },
      },
    ]) {
      expect(service.handleHookNote('term-pi-incident', mismatchedNote)).toBeUndefined()
    }

    // Verify ZERO mutations: record, seq, messages, PTY state, status broadcasts, lifecycle observer.
    expect(await service.cliAgentsApi.get(piAgent.id)).toEqual(snapshotBefore)
    expect((await service.cliAgentsApi.messages(piAgent.id)).messages).toEqual(messagesBefore)
    expect(observerUpdates).toHaveLength(updatesBefore)
    expect(observerExits).toEqual([])
    expect(publishedStatuses).toHaveLength(statusesBefore)

    // Antigravity PTY state must not have been initialized or activated for the Pi terminal.
    service.terminalHooks.handleTerminalData?.('term-pi-incident', 'Grant requested permission?\r\n  tool:run_command\r\n')
    expect(publishedStatuses).toHaveLength(statusesBefore)
    expect((await service.cliAgentsApi.get(piAgent.id))?.activity).toBeNull()

    // Legitimate same-harness Pi update (including session ID rotation and reusing event_id 'shared-evt-1') succeeds!
    const acceptedId = service.handleHookNote('term-pi-incident', {
      status: { activity: 'done', detail: 'Pi completed QA', at: ++tick },
      agentName: 'pi',
      sessionId: '01a2ceb9-ca5d-7c55-908f-pi-rotated-2',
      rawNote: {
        hook_event_name: 'Stop',
        event_id: 'shared-evt-1',
        session_id: '01a2ceb9-ca5d-7c55-908f-pi-rotated-2',
        opengit_agent: 'pi',
        last_assistant_message: 'Pi completed QA',
      },
    })
    expect(acceptedId).toBe(piAgent.id)
    const afterPiUpdate = await service.cliAgentsApi.get(piAgent.id)
    expect(afterPiUpdate?.harnessId).toBe('pi')
    expect(afterPiUpdate?.harnessSessionId).toBe('01a2ceb9-ca5d-7c55-908f-pi-rotated-2')
    expect(afterPiUpdate?.status).toBe('idle')
    expect(afterPiUpdate?.activity).toBe('Pi completed QA')

    // Hook notes without a conflicting agentName on the Pi terminal are still accepted.
    expect(
      service.handleHookNote('term-pi-incident', {
        status: { activity: 'working', detail: 'Bash: pnpm test', at: ++tick },
        rawNote: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'pnpm test' } },
      }),
    ).toBe(piAgent.id)
    expect((await service.cliAgentsApi.get(piAgent.id))?.activity).toBe('Bash: pnpm test')

    // 2. Existing custom/unknown records upgrade on first known harness note, then reject subsequent mismatches.
    for (const initialHarness of ['custom', 'unknown'] as const) {
      const termId = `term-${initialHarness}`
      const rec = service.terminalHooks.createFromTerminal(termId, {
        harnessId: initialHarness,
        repoPath: '/repo',
        worktreePath: null,
        cwd: '/repo',
        branch: 'main',
        initialStatus: 'idle',
      })!
      expect(
        service.handleHookNote(termId, {
          status: { activity: 'ready', detail: 'Waiting for a task', at: ++tick },
          agentName: 'Claude Code',
          sessionId: `claude-upgraded-${initialHarness}`,
          rawNote: { hook_event_name: 'SessionStart', session_id: `claude-upgraded-${initialHarness}` },
        }),
      ).toBe(rec.id)
      expect((await service.cliAgentsApi.get(rec.id))?.harnessId).toBe('claude')
      expect((await service.cliAgentsApi.get(rec.id))?.harnessSessionId).toBe(`claude-upgraded-${initialHarness}`)

      // Subsequent mismatched Codex note is rejected.
      expect(
        service.handleHookNote(termId, {
          status: { activity: 'working', detail: 'Codex stray', at: ++tick },
          agentName: 'Codex',
          sessionId: 'codex-stray-1',
          rawNote: { hook_event_name: 'UserPromptSubmit', session_id: 'codex-stray-1' },
        }),
      ).toBeUndefined()
      expect((await service.cliAgentsApi.get(rec.id))?.harnessId).toBe('claude')
      expect((await service.cliAgentsApi.get(rec.id))?.harnessSessionId).toBe(`claude-upgraded-${initialHarness}`)
    }

    // 3. Plain terminal manual discovery binds on first hook note, then rejects subsequent different-harness notes.
    service.terminalHooks.registerTerminalContext('term-plain-discovery', {
      repoPath: '/repo',
      worktreePath: null,
      cwd: '/repo',
      branch: 'main',
    })
    const plainId = service.handleHookNote('term-plain-discovery', {
      status: { activity: 'ready', detail: 'Waiting for a task', at: ++tick },
      agentName: 'Cursor',
      sessionId: 'cursor-plain-1',
      rawNote: { hook_event_name: 'sessionStart', conversation_id: 'cursor-plain-1', cursor_version: '2026.10.22' },
    })
    expect(plainId).toBeTruthy()
    expect((await service.cliAgentsApi.get(plainId!))?.harnessId).toBe('cursor')

    expect(
      service.handleHookNote('term-plain-discovery', {
        status: { activity: 'working', detail: 'Antigravity stray', at: ++tick },
        agentName: 'Antigravity CLI',
        sessionId: 'agy-plain-stray',
        rawNote: { hookEventName: 'PreInvocation', conversationId: 'agy-plain-stray' },
      }),
    ).toBeUndefined()
    expect((await service.cliAgentsApi.get(plainId!))?.harnessId).toBe('cursor')
    expect((await service.cliAgentsApi.get(plainId!))?.harnessSessionId).toBe('cursor-plain-1')
  })
})
