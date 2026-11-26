import { getConfig } from './config'
import { runGit, type Repo, type RunResult } from './repo'
import type { DiffToolInfo, DiffToolRequest } from '../types'

/** git's tree with nothing in it, which a root commit is compared with. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

/** How long a tool gets to fail before it is taken to have started. */
const START_GRACE_MS = 1500

/**
 * The tools of `git difftool --tool-help`. Only those with a window of their own are kept, and
 * those set up in git's config: one that runs in a terminal would wait for keys no one can press.
 */
export function parseToolHelp(text: string): DiffToolInfo[] {
  const tools: DiffToolInfo[] = []
  let available = true
  let userDefined = false
  for (const line of text.split('\n')) {
    if (/not currently available/.test(line)) {
      available = false
      userDefined = false
      continue
    }
    if (/^\s*user-defined:\s*$/.test(line)) {
      userDefined = true
      continue
    }
    if (!/^\t/.test(line)) {
      userDefined = false
      continue
    }
    if (userDefined) {
      const match = /^\s+([^\s.]+)\.cmd\b/.exec(line)
      if (match && !tools.some((tool) => tool.id === match[1])) tools.push({ id: match[1], name: match[1], available: true })
      continue
    }
    const match = /^\s+(\S+)\s+Use (.+?) \(requires a graphical session\)\s*$/.exec(line)
    if (match && !tools.some((tool) => tool.id === match[1])) tools.push({ id: match[1], name: match[2], available })
  }
  return tools
}

/** The diff tools git can start from here, those installed first. */
export async function listDiffTools(repo?: Repo): Promise<DiffToolInfo[]> {
  const args = ['difftool', '--tool-help']
  const result = repo ? await repo.run(args, { allowFailure: true }) : await runGit(args, { allowFailure: true })
  const tools = parseToolHelp(result.stdout)
  return [...tools.filter((tool) => tool.available), ...tools.filter((tool) => !tool.available)]
}

/**
 * Open a file in the diff tool, or a conflicted file in the merge tool. Resolves once the tool
 * has started, and rejects with git's words when it does not.
 */
export async function openDiffTool(repo: Repo, request: DiffToolRequest): Promise<void> {
  if (!request.tool) {
    // Without a tool of its own, git would guess one, and may guess one that runs in a terminal.
    const keys = request.merge ? ['merge.guitool', 'merge.tool'] : ['diff.guitool', 'diff.tool', 'merge.tool']
    const configured = (await Promise.all(keys.map((key) => getConfig(repo, key)))).some(Boolean)
    if (!configured) throw new Error(`No ${request.merge ? 'merge' : 'diff'} tool is chosen. Choose one in the preferences, or set git's ${request.merge ? 'merge.tool' : 'diff.tool'}.`)
  }
  const tool = request.tool ? [`--tool=${request.tool}`] : []
  let args: string[]
  if (request.merge) {
    args = ['mergetool', '--no-prompt', ...tool, '--', request.path]
  } else {
    const from = request.from && !(await resolves(repo, request.from)) ? EMPTY_TREE : request.from
    const revisions = [from, request.to].filter((rev): rev is string => !!rev)
    args = ['difftool', '--no-prompt', ...tool, ...(request.cached ? ['--cached'] : []), ...revisions, '--', request.path]
  }
  // The tool runs until it is closed, and git with it: only a quick failure is waited for.
  const running = repo.run(args, { allowFailure: true })
  const early = await Promise.race([running, delay(START_GRACE_MS)])
  if (early && early.exitCode !== 0) {
    throw new Error(early.stderr.trim() || early.stdout.trim() || `git ${args[0]} exited with code ${early.exitCode}`)
  }
}

async function resolves(repo: Repo, rev: string): Promise<boolean> {
  const result = await repo.run(['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], { allowFailure: true })
  return result.exitCode === 0
}

function delay(ms: number): Promise<RunResult | null> {
  return new Promise((resolve) => setTimeout(() => resolve(null), ms))
}
