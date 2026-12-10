import { describe, expect, it } from 'vitest'
import {
  buildFileTree,
  comparePaths,
  countChanges,
  diffStatusBucket,
  filePathTip,
  itemsUnder,
  joinCommitMessage,
  mergeDiffFiles,
  splitCommitMessage,
  statusCodeBucket,
  type FileTreeNode,
} from '@renderer/util/fileTree'

/** The tree as indented lines: folders end in a slash. */
function outline(nodes: FileTreeNode<string>[], depth = 0): string[] {
  return nodes.flatMap((node) =>
    node.kind === 'file' ? [`${'  '.repeat(depth)}${node.name}`] : [`${'  '.repeat(depth)}${node.name}/`, ...outline(node.children, depth + 1)],
  )
}

describe('buildFileTree', () => {
  const paths = ['src/b.ts', 'README.md', 'src/app/z.ts', 'src/a.ts', 'docs/guide.md', 'src/app/a.ts']

  it('groups files under their folders, folders first and each level by name', () => {
    expect(outline(buildFileTree(paths, (path) => path))).toEqual([
      'docs/',
      '  guide.md',
      'src/',
      '  app/',
      '    a.ts',
      '    z.ts',
      '  a.ts',
      '  b.ts',
      'README.md',
    ])
  })

  it('reverses both orders when descending, keeping folders first', () => {
    expect(outline(buildFileTree(paths, (path) => path, true))).toEqual([
      'src/',
      '  app/',
      '    z.ts',
      '    a.ts',
      '  b.ts',
      '  a.ts',
      'docs/',
      '  guide.md',
      'README.md',
    ])
  })

  it('lists every item under a folder, for its bulk actions', () => {
    const src = buildFileTree(paths, (path) => path).find((node) => node.name === 'src')!
    expect(itemsUnder(src)).toEqual(['src/app/a.ts', 'src/app/z.ts', 'src/a.ts', 'src/b.ts'])
  })

  it('compares paths ignoring case, numbers by value', () => {
    expect(['b.txt', 'A.txt', 'file10', 'file2'].sort((a, b) => comparePaths(a, b))).toEqual(['A.txt', 'b.txt', 'file2', 'file10'])
  })
})

describe('filePathTip', () => {
  it('returns the full git path for plain and nested files', () => {
    expect(filePathTip('README.md')).toBe('README.md')
    expect(filePathTip('src/utils/format.ts')).toBe('src/utils/format.ts')
  })

  it('includes the previous path for renames and copies when it differs', () => {
    expect(filePathTip('src/new.ts', 'src/old.ts')).toBe('src/old.ts → src/new.ts')
    expect(filePathTip('src/a.ts', 'src/a.ts')).toBe('src/a.ts')
  })
})

describe('mergeDiffFiles', () => {
  it('merges changed files with unchanged tree paths without duplicates and keeps deleted files', () => {
    const changed = [
      { path: 'src/app.ts', status: 'modified' },
      { path: 'old.txt', status: 'deleted' },
    ]
    const tree = ['README.md', 'src/app.ts', 'src/util.ts']
    expect(mergeDiffFiles(changed, tree)).toEqual([
      { path: 'src/app.ts', diff: changed[0] },
      { path: 'old.txt', diff: changed[1] },
      { path: 'README.md' },
      { path: 'src/util.ts' },
    ])
  })

  it('returns all tree paths when the commit changed no files', () => {
    expect(mergeDiffFiles([], ['a.txt', 'dir/b.txt'])).toEqual([{ path: 'a.txt' }, { path: 'dir/b.txt' }])
  })
})

describe('commit summary and description', () => {
  it('splits a message at its first line, dropping the blank line between', () => {
    expect(splitCommitMessage('Add b\n\nwith a body\n\nAdd c')).toEqual({ summary: 'Add b', description: 'with a body\n\nAdd c' })
    expect(splitCommitMessage('Only a summary')).toEqual({ summary: 'Only a summary', description: '' })
    expect(splitCommitMessage('Summary\nno blank line')).toEqual({ summary: 'Summary', description: 'no blank line' })
  })

  it('joins them back to the same message, whatever is typed in the description', () => {
    for (const [summary, description] of [
      ['Add b', ''],
      ['Add b', 'body'],
      ['Add b', '\nstarts with a newline'],
      ['', 'only a description'],
      ['Add b', 'ends with newlines\n\n'],
    ]) {
      expect(splitCommitMessage(joinCommitMessage(summary, description))).toEqual({ summary, description })
    }
  })
})

describe('statusCodeBucket', () => {
  it('maps working tree and index status codes to count buckets', () => {
    expect(statusCodeBucket('A')).toBe('added')
    expect(statusCodeBucket('?')).toBe('added')
    expect(statusCodeBucket('C')).toBe('added')
    expect(statusCodeBucket('D')).toBe('deleted')
    expect(statusCodeBucket('M')).toBe('modified')
    expect(statusCodeBucket('T')).toBe('modified')
    expect(statusCodeBucket('R')).toBe('modified')
    expect(statusCodeBucket('U')).toBe('conflicted')
    expect(statusCodeBucket(' ')).toBeNull()
    expect(statusCodeBucket('')).toBeNull()
  })
})

describe('diffStatusBucket', () => {
  it('maps FileDiffStatus values to count buckets', () => {
    expect(diffStatusBucket('added')).toBe('added')
    expect(diffStatusBucket('copied')).toBe('added')
    expect(diffStatusBucket('deleted')).toBe('deleted')
    expect(diffStatusBucket('modified')).toBe('modified')
    expect(diffStatusBucket('renamed')).toBe('modified')
    expect(diffStatusBucket('typechange')).toBe('modified')
    expect(diffStatusBucket('unmerged')).toBe('conflicted')
  })
})

describe('countChanges', () => {
  it('aggregates counts across nested tree folders and ignores null buckets', () => {
    const entries = mergeDiffFiles(
      [
        { path: 'src/a.ts', status: 'modified' as const },
        { path: 'src/nested/b.ts', status: 'added' as const },
        { path: 'src/nested/c.ts', status: 'deleted' as const },
        { path: 'src/nested/deep/d.ts', status: 'renamed' as const },
      ],
      ['src/a.ts', 'src/unchanged.ts', 'src/nested/b.ts', 'docs/readme.md'],
    )
    const tree = buildFileTree(entries, (entry) => entry.path)
    const src = tree.find((node) => node.name === 'src')!
    const docs = tree.find((node) => node.name === 'docs')!

    expect(countChanges(itemsUnder(src), (entry) => (entry.diff ? diffStatusBucket(entry.diff.status) : null))).toEqual({
      modified: 2,
      added: 1,
      deleted: 1,
      conflicted: 0,
    })
    expect(countChanges(itemsUnder(docs), (entry) => (entry.diff ? diffStatusBucket(entry.diff.status) : null))).toEqual({
      modified: 0,
      added: 0,
      deleted: 0,
      conflicted: 0,
    })
  })
})
