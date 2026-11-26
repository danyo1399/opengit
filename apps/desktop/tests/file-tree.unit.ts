import { describe, expect, it } from 'vitest'
import { buildFileTree, comparePaths, itemsUnder, joinCommitMessage, splitCommitMessage, type FileTreeNode } from '@renderer/util/fileTree'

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
