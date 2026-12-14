import { promises as fs } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { listDiffTools, openDiffTool, parseToolHelp } from '../src/git/difftool'
import { createTempRepo, type TestRepo } from './helpers'

const HELP = `'git difftool --tool=<tool>' may be set to one of the following:
\t\taraxis           Use Araxis Merge (requires a graphical session)
\t\tnvimdiff         Use Neovim
\t\topendiff         Use FileMerge (requires a graphical session)
\t\tvscode           Use Visual Studio Code (requires a graphical session)

\tuser-defined:
\t\tfake.cmd echo hi > out.log

The following tools are valid, but not currently available:
\t\tbc               Use Beyond Compare (requires a graphical session)
\t\temerge           Use Emacs' Emerge
\t\tkdiff3           Use KDiff3 (requires a graphical session)

Some of the tools listed above only work in a windowed
environment. If run in a terminal-only session, they will fail.
`

/** A tool set up in the repository's config that writes down the two sides it was handed. */
async function recordingTool(r: TestRepo): Promise<string> {
  const out = path.join(r.dir, '..', `${path.basename(r.dir)}-tool.log`)
  await r.git(['config', 'difftool.record.cmd', `{ cat "$LOCAL"; echo "|"; cat "$REMOTE"; } > "${out}"`])
  return out
}

async function recorded(file: string): Promise<string> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const text = await fs.readFile(file, 'utf8').catch(() => null)
    if (text !== null) return text
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error('The tool did not run')
}

describe('parseToolHelp', () => {
  it('keeps the tools with a window, and those set up in the config', () => {
    expect(parseToolHelp(HELP)).toEqual([
      { id: 'araxis', name: 'Araxis Merge', available: true },
      { id: 'opendiff', name: 'FileMerge', available: true },
      { id: 'vscode', name: 'Visual Studio Code', available: true },
      { id: 'fake', name: 'fake', available: true },
      { id: 'bc', name: 'Beyond Compare', available: false },
      { id: 'kdiff3', name: 'KDiff3', available: false },
    ])
  })
})

describe('listDiffTools', () => {
  it('lists a tool set up in the repository', async () => {
    const r = await createTempRepo()
    await recordingTool(r)
    const tools = await listDiffTools(r.repo)
    expect(tools).toContainEqual({ id: 'record', name: 'record', available: true })
  })
})

describe('openDiffTool', () => {
  it('compares the index with the working tree, HEAD with the index, and two commits', async () => {
    const r = await createTempRepo()
    const out = await recordingTool(r)
    await r.write('a.txt', 'one\n')
    const first = await r.commit('First')
    await r.write('a.txt', 'two\n')
    const second = await r.commit('Second')
    await r.write('a.txt', 'three\n')
    await r.git(['add', 'a.txt'])
    await r.write('a.txt', 'four\n')

    await openDiffTool(r.repo, { path: 'a.txt', tool: 'record' })
    expect(await recorded(out)).toBe('three\n|\nfour\n')
    await fs.rm(out)
    await openDiffTool(r.repo, { path: 'a.txt', tool: 'record', cached: true })
    expect(await recorded(out)).toBe('two\n|\nthree\n')
    await fs.rm(out)
    await openDiffTool(r.repo, { path: 'a.txt', tool: 'record', from: first, to: second })
    expect(await recorded(out)).toBe('one\n|\ntwo\n')
  })

  it('compares a root commit with nothing', async () => {
    const r = await createTempRepo()
    const out = await recordingTool(r)
    await r.write('a.txt', 'one\n')
    const root = await r.commit('First')
    await openDiffTool(r.repo, { path: 'a.txt', tool: 'record', from: `${root}^1`, to: root })
    expect(await recorded(out)).toBe('|\none\n')
  })

  it("says why when git cannot start the tool, or none is chosen", async () => {
    const r = await createTempRepo()
    await r.write('a.txt', 'one\n')
    await r.commit('First')
    await r.write('a.txt', 'two\n')
    await expect(openDiffTool(r.repo, { path: 'a.txt', tool: 'no-such-tool' })).rejects.toThrow(/no-such-tool/)
    await expect(openDiffTool(r.repo, { path: 'a.txt', tool: '' })).rejects.toThrow(/No diff tool is chosen/)
  })

  it('opens the merge tool on a conflicted file', async () => {
    const r = await createTempRepo()
    await r.write('a.txt', 'base\n')
    await r.commit('Base')
    await r.git(['checkout', '-q', '-b', 'topic'])
    await r.write('a.txt', 'theirs\n')
    await r.commit('Theirs')
    await r.git(['checkout', '-q', 'main'])
    await r.write('a.txt', 'ours\n')
    await r.commit('Ours')
    await r.git(['merge', 'topic']).catch(() => undefined)
    await r.git(['config', 'mergetool.record.cmd', 'cat "$LOCAL" "$REMOTE" > "$MERGED"'])
    await r.git(['config', 'mergetool.record.trustExitCode', 'true'])
    await r.git(['config', 'mergetool.keepBackup', 'false'])

    await openDiffTool(r.repo, { path: 'a.txt', tool: 'record', merge: true })
    await expect.poll(() => r.read('a.txt'), { timeout: 5_000 }).toBe('ours\ntheirs\n')
    // git takes the file as resolved once the tool succeeds.
    await expect.poll(() => r.git(['diff', '--name-only', '--diff-filter=U']), { timeout: 5_000 }).toBe('')
  })
})
