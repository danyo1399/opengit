import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import type { GitProgress } from '../src/types'
import { createTag, deleteTag, pushTags } from '../src/git/tag'
import { GitError } from '../src/git/repo'
import { createRepoTemplate, type RepoTemplate, type TestRepo } from './helpers'

/** Trimmed git output, for comparisons. */
const out = (r: TestRepo, args: string[]): Promise<string> => r.git(args).then((text) => text.trimEnd())

const head = (r: TestRepo): Promise<string> => out(r, ['rev-parse', 'HEAD'])

const tags = (r: TestRepo): Promise<string[]> => out(r, ['tag', '-l']).then((text) => text.split('\n').filter(Boolean))

let fixtureTemplate: RepoTemplate | null = null

beforeAll(async () => {
  fixtureTemplate = await createRepoTemplate(async (r) => {
    await r.write('a.txt', 'one\n')
    await r.commit('first')
    await r.write('a.txt', 'two\n')
    await r.commit('second')
  })
})

afterAll(async () => {
  await fixtureTemplate?.cleanup()
  fixtureTemplate = null
})

async function fixture(): Promise<TestRepo> {
  return fixtureTemplate!.clone()
}

/** A bare sibling repository added as a remote. No network involved. */
async function addRemote(r: TestRepo, name = 'origin'): Promise<string> {
  const url = path.join(r.dir, '..', `${path.basename(r.dir)}-${name}.git`)
  onTestFinished(() => fs.rm(url, { recursive: true, force: true }))
  await r.git(['init', '-q', '--bare', url])
  await r.git(['remote', 'add', name, url])
  return url
}

const remoteTags = async (r: TestRepo, url: string): Promise<string[]> =>
  (await r.git(['--git-dir', url, 'for-each-ref', '--format=%(refname:short) %(objecttype)', 'refs/tags'])).split('\n').filter(Boolean).sort()

describe('createTag', () => {
  it('creates a lightweight tag at HEAD', async () => {
    const r = await fixture()
    const tag = await createTag(r.repo, { name: 'v1' })
    expect(tag).toEqual({ name: 'v1', sha: await head(r), refSha: await head(r), annotated: false })
    expect(await out(r, ['cat-file', '-t', 'refs/tags/v1'])).toBe('commit')
  })

  it('creates an annotated tag and reads it back', async () => {
    const r = await fixture()
    // Tagger dates have second precision.
    const before = Math.floor(Date.now() / 1000)
    const tag = await createTag(r.repo, { name: 'v2', message: 'Release 2\n\nNotes here.' })
    expect(tag).toEqual({
      name: 'v2',
      sha: await head(r),
      refSha: expect.stringMatching(/^[0-9a-f]{40}$/),
      annotated: true,
      message: 'Release 2\n\nNotes here.',
      tagger: { name: 'Cal Committer', email: 'cal@example.com' },
      date: expect.any(Number),
    })
    expect(tag.refSha).not.toBe(tag.sha)
    // Tagger dates have second precision.
    const date = tag.date ?? Number.NaN
    expect(date % 1000).toBe(0)
    expect(date / 1000).toBeGreaterThanOrEqual(before)
    expect(date / 1000).toBeLessThanOrEqual(Math.ceil(Date.now() / 1000))
    expect(await out(r, ['cat-file', '-t', 'refs/tags/v2'])).toBe('tag')
    expect(await out(r, ['cat-file', '-p', 'refs/tags/v2'])).toContain('tagger Cal Committer <cal@example.com>')
  })

  it('tags another commit', async () => {
    const r = await fixture()
    const first = await out(r, ['rev-parse', 'HEAD~1'])
    const tag = await createTag(r.repo, { name: 'v1', sha: 'HEAD~1', message: 'The first one' })
    expect(tag.sha).toBe(first)
    expect(await out(r, ['rev-parse', 'v1^{commit}'])).toBe(first)
  })

  it('moves an existing tag only with force', async () => {
    const r = await fixture()
    await createTag(r.repo, { name: 'v1', sha: 'HEAD~1' })
    const first = await out(r, ['rev-parse', 'refs/tags/v1'])
    await expect(createTag(r.repo, { name: 'v1' })).rejects.toBeInstanceOf(GitError)
    await expect(createTag(r.repo, { name: 'v1' })).rejects.toThrow(/already exists/)
    expect(await out(r, ['rev-parse', 'refs/tags/v1'])).toBe(first)

    const moved = await createTag(r.repo, { name: 'v1', force: true, message: 'moved' })
    expect(moved).toMatchObject({ sha: await head(r), annotated: true })
  })

  it('rejects invalid names and unknown commits without creating anything', async () => {
    const r = await fixture()
    for (const name of ['bad..name', '-dash', '-h', '--list', 'with space', '']) {
      await expect(createTag(r.repo, { name })).rejects.toBeInstanceOf(GitError)
    }
    await expect(createTag(r.repo, { name: 'ok', sha: 'nope' })).rejects.toBeInstanceOf(GitError)
    expect(await tags(r)).toEqual([])
  })

  it('rejects with a GitError when the tag cannot be signed', async () => {
    const r = await fixture()
    // Never touch the machine's real keys: the "signing program" always fails.
    await r.git(['config', 'gpg.program', '/usr/bin/false'])
    await expect(createTag(r.repo, { name: 'signed', message: 'release', sign: true })).rejects.toBeInstanceOf(GitError)
    await expect(createTag(r.repo, { name: 'signed', message: 'release', sign: true })).rejects.toThrow(/sign/)
    expect(await tags(r)).toEqual([])
  })

  it('refuses to sign without a message, which would open an editor', async () => {
    const r = await fixture()
    await expect(createTag(r.repo, { name: 'signed', sign: true })).rejects.toBeInstanceOf(GitError)
    await expect(createTag(r.repo, { name: 'signed', sign: true })).rejects.toThrow(/requires a message/)
    expect(await tags(r)).toEqual([])
  })
})

describe('deleteTag', () => {
  it('deletes a tag and leaves the others', async () => {
    const r = await fixture()
    await createTag(r.repo, { name: 'v1' })
    await createTag(r.repo, { name: 'v2', message: 'kept' })
    await deleteTag(r.repo, 'v1')
    expect(await tags(r)).toEqual(['v2'])
  })

  it('rejects an unknown tag', async () => {
    const r = await fixture()
    await expect(deleteTag(r.repo, 'nope')).rejects.toBeInstanceOf(GitError)
    await expect(deleteTag(r.repo, 'nope')).rejects.toThrow(/not found/)
  })
})

describe('pushTags', () => {
  it('pushes the tags to origin and reports progress', async () => {
    const r = await fixture()
    const url = await addRemote(r)
    await createTag(r.repo, { name: 'v1' })
    await createTag(r.repo, { name: 'v2', message: 'annotated' })

    const events: GitProgress[] = []
    await pushTags(r.repo, ['v1', 'v2'], { onProgress: (event) => events.push(event) })
    expect(await remoteTags(r, url)).toEqual(['v1 commit', 'v2 tag'])
    expect(events.length).toBeGreaterThan(0)
    for (const event of events) {
      expect(typeof event.phase).toBe('string')
      expect(event.percent).toBeGreaterThanOrEqual(0)
      expect(event.percent).toBeLessThanOrEqual(100)
      expect(event.text).toContain(event.phase)
    }
    expect(events.at(-1)?.percent).toBe(100)
  })

  it('pushes the tag, not the branch of the same name', async () => {
    const r = await fixture()
    const url = await addRemote(r)
    await createTag(r.repo, { name: 'v1', sha: 'HEAD~1' })
    await r.git(['branch', 'v1', 'main'])
    await pushTags(r.repo, ['v1'])
    expect(await remoteTags(r, url)).toEqual(['v1 commit'])
    expect(await out(r, ['--git-dir', url, 'rev-parse', 'refs/tags/v1'])).toBe(await out(r, ['rev-parse', 'HEAD~1']))
    // No branch went along.
    expect(await out(r, ['--git-dir', url, 'for-each-ref', '--format=%(refname)', 'refs/heads'])).toBe('')
  })

  it('is a no-op when the tags are already on the remote', async () => {
    const r = await fixture()
    const url = await addRemote(r)
    await createTag(r.repo, { name: 'v1' })
    await pushTags(r.repo, ['v1'])
    await expect(pushTags(r.repo, ['v1'])).resolves.toBeUndefined()
    expect(await remoteTags(r, url)).toEqual(['v1 commit'])
  })

  it('pushes a moved tag only with force', async () => {
    const r = await fixture()
    const url = await addRemote(r)
    await createTag(r.repo, { name: 'v1', sha: 'HEAD~1' })
    await pushTags(r.repo, ['v1'])
    await createTag(r.repo, { name: 'v1', force: true })
    await expect(pushTags(r.repo, ['v1'])).rejects.toBeInstanceOf(GitError)
    expect(await out(r, ['--git-dir', url, 'rev-parse', 'refs/tags/v1'])).toBe(await out(r, ['rev-parse', 'HEAD~1']))

    await pushTags(r.repo, ['v1'], { force: true })
    expect(await out(r, ['--git-dir', url, 'rev-parse', 'refs/tags/v1'])).toBe(await head(r))
  })

  it('pushes to a named remote, or the only one there is', async () => {
    const r = await fixture()
    const upstream = await addRemote(r, 'upstream')
    await createTag(r.repo, { name: 'v1' })
    await pushTags(r.repo, ['v1'])
    expect(await remoteTags(r, upstream)).toEqual(['v1 commit'])

    const other = await addRemote(r, 'other')
    await pushTags(r.repo, ['v1'], { remote: 'other' })
    expect(await remoteTags(r, other)).toEqual(['v1 commit'])
  })

  it('rejects when several remotes need choosing, and when there is none', async () => {
    const r = await fixture()
    await createTag(r.repo, { name: 'v1' })
    await expect(pushTags(r.repo, ['v1'])).rejects.toBeInstanceOf(GitError)
    await expect(pushTags(r.repo, ['v1'])).rejects.toThrow(/no remotes/)

    await addRemote(r, 'one')
    await addRemote(r, 'two')
    await expect(pushTags(r.repo, ['v1'])).rejects.toBeInstanceOf(GitError)
    await expect(pushTags(r.repo, ['v1'])).rejects.toThrow(/several remotes/)
  })

  it('pushes nothing for an empty list', async () => {
    const r = await fixture()
    // Without tags to push, `git push` would push the current branch; here it must not even run.
    await expect(pushTags(r.repo, [])).resolves.toBeUndefined()
    expect(await out(r, ['remote'])).toBe('')
  })

  it('rejects a tag that does not exist', async () => {
    const r = await fixture()
    await addRemote(r)
    await expect(pushTags(r.repo, ['nope'])).rejects.toBeInstanceOf(GitError)
    await expect(pushTags(r.repo, ['nope'])).rejects.toThrow(/does not match any/)
  })
})
