import { describe, expect, it } from 'vitest'
import { addSubmodule, updateSubmodule } from '../src/git/plumbing'
import { listSubmodules } from '../src/git/refs'
import { createTempRepo, type TestRepo } from './helpers'

/** A repository with one commit, to be used as a submodule. */
async function library(): Promise<TestRepo> {
  const upstream = await createTempRepo()
  await upstream.write('lib.txt', 'one\n')
  await upstream.commit('Library one')
  return upstream
}

/** A repository with one commit, which may add one at a path on this computer as a submodule. */
async function parent(): Promise<TestRepo> {
  const r = await createTempRepo()
  await r.write('README.md', '# demo\n')
  await r.commit('First')
  // git takes a path on this computer as a submodule's address only when the user's own configuration
  // says so: a repository cannot allow it for itself.
  Object.assign(r.env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'protocol.file.allow', GIT_CONFIG_VALUE_0: 'always' })
  r.repo.setEnv(r.env)
  return r
}

const status = async (r: TestRepo): Promise<string> => (await r.git(['submodule', 'status'])).trim()

describe('submodules', () => {
  it('adds a repository as a submodule: declared, cloned at its tip, and staged', async () => {
    const upstream = await library()
    const r = await parent()

    await addSubmodule(r.repo, upstream.dir, 'vendor/lib')
    expect(await r.read('.gitmodules')).toContain('path = vendor/lib')
    expect(await r.read('vendor/lib/lib.txt')).toBe('one\n')
    // Staged, as the entry and as the commit it points at.
    expect((await r.git(['diff', '--cached', '--name-only'])).trim().split('\n').sort()).toEqual(['.gitmodules', 'vendor/lib'])
    const [submodule] = await listSubmodules(r.repo)
    expect(submodule).toMatchObject({ path: 'vendor/lib', initialized: true, modified: false })
    expect(submodule.sha).toBe((await upstream.git(['rev-parse', 'HEAD'])).trim())
  })

  it('updates a submodule to the commit the parent records, from another commit checked out in it', async () => {
    const upstream = await library()
    const r = await parent()
    await addSubmodule(r.repo, upstream.dir, 'vendor/lib')
    await r.commit('Add the submodule')
    const recorded = (await upstream.git(['rev-parse', 'HEAD'])).trim()
    // Another commit is checked out in the submodule, as one made there would leave it.
    await upstream.write('lib.txt', 'two\n')
    const later = await upstream.commit('Library two')
    await r.git(['-C', 'vendor/lib', 'fetch', '-q', 'origin'])
    await r.git(['-C', 'vendor/lib', 'checkout', '-q', '--detach', later])
    expect((await status(r)).startsWith('+')).toBe(true)

    await updateSubmodule(r.repo, 'vendor/lib')
    // In step with the recorded commit again: no marker before its id.
    expect((await status(r)).split(' ')[0]).toBe(recorded)
    expect(await r.read('vendor/lib/lib.txt')).toBe('one\n')
  })
})
