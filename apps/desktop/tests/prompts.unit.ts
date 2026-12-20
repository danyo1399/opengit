import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  defaultPromptLabel,
  normalizePromptBody,
  normalizePromptRepoKey,
  normalizePromptsDocument,
  promptsForRepo,
  resolvePromptLabel,
  serializePromptsDocument,
  terminalPromptPasteText,
  validatePromptInput,
  type PromptEntry,
} from '../src/shared/prompts'
import { createPromptStore, PROMPTS_FILE } from '../src/main/prompts'
import { buildPromptsSubmenu, insertTextIntoEditableTarget } from '../src/renderer/src/util/promptMenu'
import { filterMenuItems } from '../src/renderer/src/util/menuFilter'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'opengit-prompts-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('shared prompt helpers', () => {
  it('normalizes repository keys and line endings', () => {
    expect(normalizePromptRepoKey('C:\\repos\\app\\.git\\')).toBe('C:/repos/app/.git')
    expect(normalizePromptRepoKey('/repos/app/.git///')).toBe('/repos/app/.git')
    expect(normalizePromptRepoKey('/')).toBe('/')
    expect(normalizePromptBody('line1\r\nline2\rline3')).toBe('line1\nline2\nline3')
  })

  it('derives default label from the first non-empty trimmed line', () => {
    expect(defaultPromptLabel('\r\n  \n  Review changes carefully  \nMore details')).toBe('Review changes carefully')
    expect(defaultPromptLabel('   \n  ')).toBe('')
    expect(resolvePromptLabel('  Custom label  ', 'First line')).toBe('Custom label')
    expect(resolvePromptLabel('   ', 'First line\nSecond line')).toBe('First line')
  })

  it('validates prompt save input', () => {
    expect(validatePromptInput({ body: 'Hello', scope: 'profile' })).toBeUndefined()
    expect(validatePromptInput({ body: 'Hello', scope: 'repo', repoCommonDir: '/repo/.git' })).toBeUndefined()
    expect(validatePromptInput({ body: '   \n ', scope: 'profile' })).toBe('Enter prompt text.')
    expect(validatePromptInput({ body: 'Hello', scope: 'repo', repoCommonDir: '  ' })).toBe(
      'Repository scope requires a repository.',
    )
  })

  it('tolerantly normalizes malformed documents, collapses equivalent repo keys, and strips metadata on serialize', () => {
    expect(normalizePromptsDocument(null)).toEqual({ profile: [], repositories: {} })
    expect(normalizePromptsDocument([])).toEqual({ profile: [], repositories: {} })
    expect(normalizePromptsDocument('bad')).toEqual({ profile: [], repositories: {} })

    const parsed = normalizePromptsDocument({
      profile: [
        { id: 'p1', label: '  ', body: 'Line one\r\nLine two' },
        { id: 'p1', label: 'Duplicate id', body: 'Should be skipped' },
        { id: 'bad-empty', label: 'Empty', body: '   ' },
        null,
      ],
      repositories: {
        '/repo/alpha/.git/': [{ id: 'r1', label: 'Alpha check', body: 'Run tests' }],
        '/repo/alpha/.git': [{ id: 'r2', label: '', body: 'Second alpha prompt\nDetails' }],
        '/repo/empty/.git': [{ id: 'bad', body: '' }],
      },
    })

    expect(parsed).toEqual({
      profile: [{ id: 'p1', label: 'Line one', body: 'Line one\nLine two', scope: 'profile' }],
      repositories: {
        '/repo/alpha/.git': [
          { id: 'r1', label: 'Alpha check', body: 'Run tests', scope: 'repo', repoCommonDir: '/repo/alpha/.git' },
          { id: 'r2', label: 'Second alpha prompt', body: 'Second alpha prompt\nDetails', scope: 'repo', repoCommonDir: '/repo/alpha/.git' },
        ],
      },
    })

    expect(serializePromptsDocument(parsed)).toEqual({
      profile: [{ id: 'p1', label: 'Line one', body: 'Line one\nLine two' }],
      repositories: {
        '/repo/alpha/.git': [
          { id: 'r1', label: 'Alpha check', body: 'Run tests' },
          { id: 'r2', label: 'Second alpha prompt', body: 'Second alpha prompt\nDetails' },
        ],
      },
    })

    expect(promptsForRepo(parsed, '/repo/alpha/.git/')).toEqual({
      repo: parsed.repositories['/repo/alpha/.git'],
      profile: parsed.profile,
    })
    expect(promptsForRepo(parsed, '/repo/other/.git')).toEqual({
      repo: [],
      profile: parsed.profile,
    })
    expect(promptsForRepo(parsed, null)).toEqual({
      repo: [],
      profile: parsed.profile,
    })
  })

  it('strips trailing newlines for terminal paste while keeping internal newlines', () => {
    expect(terminalPromptPasteText('echo one\r\necho two\r\n\n')).toBe('echo one\necho two')
    expect(terminalPromptPasteText('git status\n')).toBe('git status')
  })
})

describe('createPromptStore', () => {
  it('returns empty lists when prompts.json does not exist and handles corrupt JSON gracefully', async () => {
    const dir = makeTempDir()
    const store = createPromptStore(() => dir)

    expect(await store.list('/repo/.git')).toEqual({ profile: [], repositories: {}, repo: [] })

    writeFileSync(join(dir, PROMPTS_FILE), '{not valid json', 'utf8')
    expect(await store.list('/repo/.git')).toEqual({ profile: [], repositories: {}, repo: [] })
  })

  it('supports create, default label, normalized repo lookup, edit in-place, scope move, and delete', async () => {
    const dir = makeTempDir()
    const onChanged = vi.fn()
    const store = createPromptStore(() => dir, onChanged)

    const p1 = await store.save({
      label: '',
      body: 'Summarize the diff\nInclude risks.',
      scope: 'profile',
    })
    expect(p1.prompt.label).toBe('Summarize the diff')
    expect(p1.prompt.scope).toBe('profile')
    expect(onChanged).toHaveBeenCalledTimes(1)

    const r1 = await store.save({
      label: 'Run unit tests',
      body: 'pnpm test\n',
      scope: 'repo',
      repoCommonDir: '/repos/alpha/.git/',
    })
    expect(r1.prompt.repoCommonDir).toBe('/repos/alpha/.git')

    const r2 = await store.save({
      label: 'Check lint',
      body: 'pnpm typecheck',
      scope: 'repo',
      repoCommonDir: '/repos/alpha/.git',
    })

    // Query with trailing slash variation returns both repo prompts.
    const listed = await store.list('/repos/alpha/.git///')
    expect(listed.repo.map((e) => e.id)).toEqual([r1.prompt.id, r2.prompt.id])
    expect(listed.profile.map((e) => e.id)).toEqual([p1.prompt.id])

    // Edit in-place preserves order.
    const edited = await store.save({
      id: r1.prompt.id,
      label: 'Run tests now',
      body: 'pnpm test',
      scope: 'repo',
      repoCommonDir: '/repos/alpha/.git',
    })
    expect(edited.repositories['/repos/alpha/.git'].map((e) => e.label)).toEqual(['Run tests now', 'Check lint'])

    // Moving the last prompt out of a repo cleans up the empty repo bucket.
    await store.save({
      id: r2.prompt.id,
      label: 'Check lint',
      body: 'pnpm typecheck',
      scope: 'profile',
    })
    const afterMove = await store.save({
      id: r1.prompt.id,
      label: 'Run tests now',
      body: 'pnpm test',
      scope: 'profile',
    })
    expect(afterMove.repositories).toEqual({})
    expect(afterMove.profile.map((e) => e.id)).toEqual([p1.prompt.id, r2.prompt.id, r1.prompt.id])

    // Delete removes prompt and persists clean JSON.
    const afterDelete = await store.delete(p1.prompt.id)
    expect(afterDelete.profile.map((e) => e.id)).toEqual([r2.prompt.id, r1.prompt.id])

    const onDisk = JSON.parse(readFileSync(join(dir, PROMPTS_FILE), 'utf8')) as {
      profile: Array<{ id: string; label: string; body: string; scope?: string }>
      repositories: Record<string, unknown>
    }
    expect(onDisk.repositories).toEqual({})
    expect(onDisk.profile).toHaveLength(2)
    expect(onDisk.profile[0].scope).toBeUndefined()
  })

  it('throws when editing a nonexistent id or saving invalid input', async () => {
    const dir = makeTempDir()
    const store = createPromptStore(() => dir)

    await expect(store.save({ body: '  ', scope: 'profile' })).rejects.toThrow('Enter prompt text.')
    await expect(store.save({ body: 'Hi', scope: 'repo' })).rejects.toThrow('Repository scope requires a repository.')
    await expect(store.save({ id: 'missing', body: 'Hi', scope: 'profile' })).rejects.toThrow(
      'That prompt no longer exists.',
    )
  })
})

describe('buildPromptsSubmenu and editable insertion', () => {
  const repoEntry: PromptEntry = {
    id: 'r1',
    label: 'Repo review',
    body: 'Review this repository change carefully',
    scope: 'repo',
    repoCommonDir: '/repo/.git',
  }
  const profileEntry: PromptEntry = {
    id: 'p1',
    label: 'Explain code',
    body: 'Explain the selected code in simple terms',
    scope: 'profile',
  }

  it('orders repository prompts, separator, profile prompts, separator, Manage prompts…', () => {
    const onInsert = vi.fn()
    const onManage = vi.fn()
    const items = buildPromptsSubmenu({
      repoPrompts: [repoEntry],
      profilePrompts: [profileEntry],
      onInsert,
      onManage,
    })

    expect(items.map((item) => (item.type === 'separator' ? '---' : item.label))).toEqual([
      'Repo review',
      '---',
      'Explain code',
      '---',
      'Manage prompts…',
    ])
    items[0].onSelect?.()
    expect(onInsert).toHaveBeenCalledWith(repoEntry)
    items[4].onSelect?.()
    expect(onManage).toHaveBeenCalledTimes(1)
  })

  it('omits inter-group separator when one scope is empty and shows placeholder when both are empty', () => {
    const repoOnly = buildPromptsSubmenu({
      repoPrompts: [repoEntry],
      profilePrompts: [],
      onInsert: vi.fn(),
      onManage: vi.fn(),
    })
    expect(repoOnly.map((item) => (item.type === 'separator' ? '---' : item.label))).toEqual([
      'Repo review',
      '---',
      'Manage prompts…',
    ])

    const empty = buildPromptsSubmenu({
      repoPrompts: [],
      profilePrompts: [],
      onInsert: vi.fn(),
      onManage: vi.fn(),
    })
    expect(empty.map((item) => (item.type === 'separator' ? '---' : `${item.label}${item.disabled ? ' (disabled)' : ''}`))).toEqual([
      'No saved prompts (disabled)',
      '---',
      'Manage prompts…',
    ])
  })

  it('supports menu filtering with highlight match indices and separator tidying', () => {
    const items = buildPromptsSubmenu({
      repoPrompts: [repoEntry],
      profilePrompts: [profileEntry],
      onInsert: vi.fn(),
      onManage: vi.fn(),
    })

    const filtered = filterMenuItems(items, 'explain')
    expect(filtered).toHaveLength(1)
    expect(filtered[0].item.label).toBe('Explain code')
    expect(filtered[0].matches).toEqual([0, 1, 2, 3, 4, 5, 6])
  })

  it('inserts at cursor and replaces selection on a textarea fallback path while dispatching input', () => {
    const dispatched: string[] = []
    const el = {
      tagName: 'TEXTAREA',
      isConnected: true,
      value: 'hello world',
      selectionStart: 6,
      selectionEnd: 11,
      focus: vi.fn(),
      setSelectionRange(start: number, end: number) {
        this.selectionStart = start
        this.selectionEnd = end
      },
      setRangeText(replacement: string, start: number, end: number) {
        this.value = this.value.slice(0, start) + replacement + this.value.slice(end)
        this.selectionStart = start + replacement.length
        this.selectionEnd = start + replacement.length
      },
      dispatchEvent(event: Event) {
        dispatched.push(event.type)
        return true
      },
    }

    expect(
      insertTextIntoEditableTarget(el as unknown as HTMLElement, 'opengit', {
        kind: 'input',
        start: 6,
        end: 11,
      }),
    ).toBe(true)
    expect(el.focus).toHaveBeenCalledTimes(1)
    expect(el.value).toBe('hello opengit')
    expect(el.selectionStart).toBe(13)
    expect(el.selectionEnd).toBe(13)
    expect(dispatched).toEqual(['input'])

    // Insert at caret without replacing surrounding characters.
    expect(
      insertTextIntoEditableTarget(el as unknown as HTMLElement, '!', {
        kind: 'input',
        start: 13,
        end: 13,
      }),
    ).toBe(true)
    expect(el.value).toBe('hello opengit!')
  })
})
