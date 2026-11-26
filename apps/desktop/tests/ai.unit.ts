import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAiApi, matchEndOf, unfence } from '../src/main/ai'
import { DEFAULT_SETTINGS } from '../src/shared/settings'

describe('a file a model resolved', () => {
  it('loses the fence a model adds around it, and keeps the line ending its last line ended with', () => {
    expect(unfence('```\nour line\ntheir line\n```')).toBe('our line\ntheir line\n')
    expect(unfence('```python\nprint(1)\n```')).toBe('print(1)\n')
    expect(unfence('```python\nprint(1)\n```\n\n')).toBe('print(1)\n')
    // Not fenced: as it is, whitespace and all, as a file's content is not a message to trim about.
    expect(unfence('\nour line\ntheir line\n')).toBe('\nour line\ntheir line\n')
    expect(unfence('no ending')).toBe('no ending')
  })

  it('ends as the file being resolved ends, where the answer does not say', () => {
    const withEnding = '<<<<<<< HEAD\nour line\n=======\ntheir line\n>>>>>>> feature\n'
    // The file ends with a line ending: so does what was made of it, fenced or not.
    expect(matchEndOf('our line\ntheir line', withEnding)).toBe('our line\ntheir line\n')
    expect(matchEndOf('our line\ntheir line\n', withEnding)).toBe('our line\ntheir line\n')
    expect(matchEndOf(unfence('```\nour line\ntheir line\n```'), withEnding)).toBe('our line\ntheir line\n')
    // The file has no final line ending: neither does what was made of it.
    const withoutEnding = '<<<<<<< HEAD\nour line\n=======\ntheir line\n>>>>>>> feature'
    expect(matchEndOf('our line\ntheir line\n', withoutEnding)).toBe('our line\ntheir line')
    expect(matchEndOf('our line\ntheir line', withoutEnding)).toBe('our line\ntheir line')
  })
})

describe('the connection test', () => {
  afterEach(() => vi.unstubAllGlobals())

  /** The AI of an OpenAI-compatible endpoint whose longest answer is `maxTokens` tokens, asking whatever `fetch` is replaced with. */
  const api = (maxTokens: number) =>
    createAiApi({
      loadSettings: async () => ({ ...DEFAULT_SETTINGS, ai: { provider: 'openai', baseUrl: 'https://endpoint.invalid/v1', model: 'stand-in', apiKey: '', maxTokens } }),
      saveSettings: async () => {},
    })

  /** A stand-in for an endpoint whose model reasons for `thought` tokens before it answers, and is cut off where the budget ends. */
  function reasoningEndpoint(thought: number, asked: Record<string, unknown>[]) {
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      asked.push(body)
      const answered = Number(body.max_tokens) > thought
      return Response.json({
        choices: [
          {
            finish_reason: answered ? 'stop' : 'length',
            message: { role: 'assistant', content: answered ? 'OK' : '', reasoning_content: answered ? '' : 'The user greets me, so ' },
          },
        ],
      })
    })
  }

  it('asks with the whole budget set as the longest answer, as a model that reasons before it answers needs', async () => {
    const asked: Record<string, unknown>[] = []
    // A budget of a few tokens is spent on the reasoning alone: the answer never comes.
    reasoningEndpoint(40, asked)
    const result = await api(1024).test()
    expect(result).toEqual({ ok: true, message: 'Connected to stand-in: OK' })
    expect(asked[0].max_tokens).toBe(1024)
  })

  it('says when the model spent its whole budget on reasoning, as the features ask with the same budget', async () => {
    reasoningEndpoint(40, [])
    const result = await api(16).test()
    expect(result).toEqual({ ok: false, message: 'The model spent all 16 tokens on reasoning and never answered. Raise "Longest answer".' })
  })

  it('finds the reasoning where a server names it `reasoning`', async () => {
    vi.stubGlobal('fetch', async () =>
      Response.json({ choices: [{ finish_reason: 'length', message: { role: 'assistant', content: null, reasoning: 'The user greets me, so ' } }] }),
    )
    const result = await api(16).test()
    expect(result).toEqual({ ok: false, message: 'The model spent all 16 tokens on reasoning and never answered. Raise "Longest answer".' })
  })

  it('names the reason the endpoint could not be reached', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND endpoint.invalid') })
    })
    const result = await api(1024).test()
    expect(result).toEqual({ ok: false, message: 'The AI endpoint could not be reached: getaddrinfo ENOTFOUND endpoint.invalid' })
  })
})
