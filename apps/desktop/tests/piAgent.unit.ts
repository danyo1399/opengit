import { describe, expect, it } from 'vitest'
import { applyPiEvent, EMPTY_TRANSCRIPT, fileBlock, looksBinary, needsApproval, toolOutput, toolSummary, type PiAgentEvent, type PiTranscript } from '../src/shared/piAgent'

const fold = (events: PiAgentEvent[], start: PiTranscript = EMPTY_TRANSCRIPT) => events.reduce(applyPiEvent, start)

describe('the built-in agent transcript', () => {
  it('joins the pieces of a message as they stream in', () => {
    const transcript = fold([
      { type: 'user', text: 'hi' },
      { type: 'thinking', delta: 'hm' },
      { type: 'text', delta: 'Hel' },
      { type: 'text', delta: 'lo' },
      { type: 'message_end' },
      { type: 'settled', aborted: false },
    ])
    expect(transcript).toEqual({
      busy: false,
      items: [
        { kind: 'user', text: 'hi' },
        { kind: 'assistant', text: 'Hello', thinking: 'hm', streaming: false, error: undefined },
      ],
    })
  })

  it('starts a new message after a tool call', () => {
    const transcript = fold([
      { type: 'user', text: 'status?' },
      { type: 'text', delta: 'Looking.' },
      { type: 'message_end' },
      { type: 'tool_start', id: 't1', name: 'bash', summary: 'git status' },
      { type: 'tool_end', id: 't1', isError: false, output: 'clean' },
      { type: 'text', delta: 'Clean.' },
    ])
    expect(transcript.busy).toBe(true)
    expect(transcript.items.map((item) => item.kind)).toEqual(['user', 'assistant', 'tool', 'assistant'])
    expect(transcript.items[2]).toMatchObject({ status: 'done', output: 'clean' })
  })

  it('shows why a message failed, even one that said nothing', () => {
    const transcript = fold([{ type: 'user', text: 'x' }, { type: 'message_end', error: 'No API key' }])
    expect(transcript.items[1]).toMatchObject({ kind: 'assistant', text: '', error: 'No API key' })
  })

  it('asks about a tool call where the call is shown, and records the answer', () => {
    const transcript = fold([
      { type: 'tool_start', id: 't1', name: 'bash', summary: 'rm -rf build' },
      { type: 'approval', requestId: 'r1', toolCallId: 't1', tool: 'bash', summary: 'rm -rf build' },
      { type: 'approval_done', requestId: 'r1', allowed: false },
    ])
    expect(transcript.items).toHaveLength(1)
    expect(transcript.items[0]).toMatchObject({ kind: 'tool', approval: { requestId: 'r1', answer: 'denied' } })
  })

  it('asks on its own line about a call not shown yet', () => {
    const transcript = fold([
      { type: 'approval', requestId: 'r1', toolCallId: 't9', tool: 'write', summary: 'a.txt' },
      { type: 'approval_done', requestId: 'r1', allowed: true },
    ])
    expect(transcript.items[0]).toMatchObject({ kind: 'approval', tool: 'write', answer: 'allowed' })
  })

  it('closes whatever was still going when a run is stopped', () => {
    const transcript = fold([
      { type: 'user', text: 'go' },
      { type: 'text', delta: 'Running' },
      { type: 'tool_start', id: 't1', name: 'bash', summary: 'sleep 100' },
      { type: 'settled', aborted: true },
    ])
    expect(transcript.busy).toBe(false)
    expect(transcript.items[1]).toMatchObject({ kind: 'assistant', streaming: false })
    expect(transcript.items[2]).toMatchObject({ kind: 'tool', status: 'error', output: 'Stopped.' })
    expect(transcript.items.at(-1)).toEqual({ kind: 'notice', text: 'Stopped.', tone: 'info' })
  })

  it('never changes the transcript it is given', () => {
    const before = fold([{ type: 'user', text: 'a' }, { type: 'text', delta: 'b' }])
    const copy = structuredClone(before)
    applyPiEvent(before, { type: 'text', delta: 'c' })
    expect(before).toEqual(copy)
  })
})

describe('tool calls of the built-in agent', () => {
  it('runs the tools that only look without asking', () => {
    expect(['read', 'grep', 'find', 'ls'].map(needsApproval)).toEqual([false, false, false, false])
    expect(['bash', 'edit', 'write', 'mcp__github__merge'].map(needsApproval)).toEqual([true, true, true, true])
  })

  it('says in a line what a call does', () => {
    expect(toolSummary('bash', { command: 'git log -1' })).toBe('git log -1')
    expect(toolSummary('edit', { path: 'src/a.ts', oldText: 'x', newText: 'y' })).toBe('src/a.ts')
    expect(toolSummary('grep', { pattern: 'TODO', path: 'src' })).toBe('TODO in src')
    expect(toolSummary('ls', {})).toBe('.')
    expect(toolSummary('custom', { a: 1 })).toBe('{"a":1}')
  })

  it('reads the text of a result and cuts a long one short', () => {
    expect(toolOutput({ content: [{ type: 'text', text: 'one' }, { type: 'image' }, { type: 'text', text: 'two' }] })).toBe('one\ntwo')
    const long = toolOutput({ content: [{ type: 'text', text: 'x'.repeat(5000) }] })
    expect(long).toMatch(/^x{4000}\n… \(1000 more characters\)$/)
    expect(toolOutput(undefined)).toBe('')
  })

  it('keeps the files and images a message went with', () => {
    const attachments = [{ name: 'notes.md', path: '/tmp/notes.md' }, { name: 'shot.png', image: 'data:image/png;base64,AA==' }]
    const transcript = fold([{ type: 'user', text: 'look', attachments }])
    expect(transcript.items).toEqual([{ kind: 'user', text: 'look', attachments }])
    // A message with none has none.
    expect(fold([{ type: 'user', text: 'x', attachments: [] }]).items).toEqual([{ kind: 'user', text: 'x' }])
  })

  it('puts a file in a message as pi does', () => {
    expect(fileBlock('/a/b.txt', 'hello')).toBe('<file name="/a/b.txt">\nhello\n</file>\n')
    expect(fileBlock('shot.png', '')).toBe('<file name="shot.png"></file>\n')
    expect(fileBlock('a"b', 'x')).toContain('name="a&quot;b"')
  })

  it('tells text from what is not', () => {
    expect(looksBinary(new TextEncoder().encode('plain text\n'))).toBe(false)
    expect(looksBinary(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1]))).toBe(true)
  })
})
