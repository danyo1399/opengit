/**
 * Agent sessions: a coding agent in a worktree of its
 * own, on a branch of its own, so that it cannot touch the work at hand. The
 * session runs in this tab's terminal panel, in the worktree's folder; the
 * Agents view lists the worktrees and what each agent is doing.
 */
import type { StoreApi } from 'zustand'
import { Settings } from 'lucide-react'
import {
  AGENTS,
  CUSTOM_AGENT,
  agentCommand,
  agentResumeCommand,
  cleanSessionTitle,
  customAgentCommand,
  inlineAttachmentMode,
  taskSlug,
  type SessionAttachment,
} from '@shared/agents'
import { generateWorkspaceName } from '@shared/agentNames'
import { autoInstallAgentPlugin, type AutoInstallPluginResult } from '@shared/agentPluginAutoInstall'
import { agentStatusArgs, resumedAgentStatus, type AgentHooks } from '@shared/agentStatus'
import { azureOrgName, sameAzureOrganization } from '@shared/azure'
import { hostOf } from '@shared/github'
import {
  assignBranchForIssue,
  assignSessionName,
  buildIssueAssignPrompt,
  ISSUE_SUMMARY_FALLBACK_NOTICE,
} from '@shared/issueAssign'
import {
  buildIssueTriagePrompt,
  issueRefLabel,
  preferencesAuthHint,
  providerDisplayName,
  triageBranchForIssue,
  triageSessionName,
  uniqueBranchName,
  type IssueProviderKind,
} from '@shared/issueTriage'
import { isAiConfigured } from '@shared/settings'
import type { AgentSessionMeta, StagedSessionFiles, SummarizeIssueResult } from '@shared/api'
import type { AgentInfo, Issue, IssueDetails, SavedAgentSession } from '@shared/types'
import { api, errorMessage } from '@renderer/api/client'
import { StartAgentSessionBody, type SessionDialogDraft } from '@renderer/panels/StartAgentSessionBody'
import { forgeInfoOf } from '@renderer/state/forge'
import { syncSavedAgentSessions, useApp } from '@renderer/state/appStore'
import type { RepoState } from '@renderer/state/repoStore'
import { toast } from '@renderer/state/uiStore'
import { useUi } from '@renderer/state/uiStore'
import { baseName, dirName } from '@renderer/util/format'
import { joinPath, samePath } from '@renderer/util/paths'
import { refNameError, refNameTaken } from '@renderer/util/refs'
import { prompt } from '@renderer/ui/prompt'
import { checkout } from './branch'
import { addTerminal, setAgentSessionName } from './terminal'

export interface Session {
  /** What the agent is asked to do; empty when it is left to the user to tell it in the terminal. */
  task: string
  /** Optional short display name generated or chosen for the session. */
  sessionName?: string
  /** A known agent's id, or `CUSTOM_AGENT`. */
  agent: string
  /** The command for a custom agent; `{task}` stands for the task. */
  command: string
  /** Commands run one after another before the agent, e.g. `pnpm install`; one per line. */
  setup: string
  /** Files or images staged for the agent at startup. */
  attachments?: readonly SessionAttachment[]
  /** Path to a temp file holding the prompt when it is multi-line or long. */
  promptFile?: string
}

/** The first word of a custom command, which is what to call the agent on its tab. */
const agentName = (session: Session): string => {
  if (session.agent !== CUSTOM_AGENT) return AGENTS.find((agent) => agent.id === session.agent)?.name ?? session.agent
  return session.command.trim().split(/\s+/)[0].replace(/^.*[/\\]/, '') || 'agent'
}

/**
 * What to type in the shell: the setup commands in turn, then the agent, given
 * the task unless there is none. `settings` are what an agent that can tell what
 * it is doing was given to make it; they go wherever that agent takes them.
 */
export function sessionCommand(
  session: Session,
  settings?: string,
  options?: { cwd?: string; platform?: string; allowAllTools?: boolean; trustPaths?: readonly string[]; model?: string },
): string {
  const task = session.task.trim()
  const agent = AGENTS.find((item) => item.id === session.agent)
  const model = options?.model?.trim() || undefined
  const status = settings ? agentStatusArgs(agent?.hooks, settings, { model }) : { env: [], args: [] }
  const hasPromptOrFiles = Boolean(task || session.promptFile || session.attachments?.length)
  // Without a task or attachments the agent is started alone (still carrying `--name` when set), and waits for one in the terminal.
  const start = agent
    ? [...status.env, agentCommand(agent, task, status.args, {
        sessionName: session.sessionName,
        attachments: session.attachments,
        cwd: options?.cwd,
        promptFile: session.promptFile,
        platform: options?.platform,
        allowAllTools: options?.allowAllTools,
        trustPaths: options?.trustPaths,
        // OpenCode's model is already merged into OPENCODE_CONFIG_CONTENT by agentStatusArgs when status hooks are active.
        model: agent.hooks === 'opencode' && settings ? undefined : model,
      })].join(' ')
    : hasPromptOrFiles
      ? customAgentCommand(session.command.trim(), task, { promptFile: session.promptFile, platform: options?.platform })
      : session.command.trim().replace(/\s*\{task\}/, '')
  const setup = session.setup
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  // Each setup command must succeed for the next, and the agent, to run.
  return [...setup, start].filter(Boolean).join(' && ')
}

/** What to type in the shell to resume a saved session for `agentId` on `sessionId`. */
export function resumeSessionCommand(
  agentId: string,
  sessionId: string,
  settings?: string,
  options?: { allowAllTools?: boolean; trustPaths?: readonly string[]; platform?: string },
): string | null {
  const agent = AGENTS.find((item) => item.id === agentId)
  if (!agent) return null
  const status = settings ? agentStatusArgs(agent.hooks, settings) : { env: [], args: [] }
  return [
    ...status.env,
    agentResumeCommand(agent, sessionId, status.args, {
      allowAllTools: options?.allowAllTools,
      trustPaths: options?.trustPaths,
      platform: options?.platform,
    }),
  ].join(' ')
}

/** Run `command` in a terminal once its shell is up: a shell prints a prompt before it reads anything. */
function runWhenReady(id: string, command: string): void {
  let timer = 0
  let done = false
  const finish = () => {
    if (done) return
    done = true
    window.clearTimeout(timer)
    stop()
    // The prompt has been printed, but the line editor may be a moment behind it.
    window.setTimeout(() => api.terminal.write(id, `${command}\r`), 150)
  }
  const stop = window.opengit.on('terminal:data', ({ id: from }) => {
    if (from === id) finish()
  })
  // A shell that prints nothing still reads what is typed.
  timer = window.setTimeout(finish, 3000)
}

/** A memorable Docker-style branch and worktree name nobody uses yet, e.g. `bold-hopper`. */
export function nextBranchName(taken: readonly string[]): string {
  return generateWorkspaceName(taken)
}

/** Local branch names and linked worktree folder names already in use, to avoid collisions. */
function takenWorkspaceNames(state: RepoState): string[] {
  return [
    ...state.branches.filter((branch) => branch.isLocal).map((branch) => branch.name),
    ...state.worktrees.filter((wt) => !wt.isMain && !wt.isBare).map((wt) => wt.name),
  ]
}

/** What a new session's worktree branches from: `main`, or the branch checked out where there is no `main`. */
function defaultBase(local: readonly { name: string; isCurrent: boolean }[]): string {
  if (local.some((branch) => branch.name === 'main')) return 'main'
  return local.find((branch) => branch.isCurrent)?.name ?? ''
}

/** The main checkout's folder: the worktrees of every session go beside it, whichever checkout this tab shows. */
const mainCheckout = (state: RepoState): string => state.worktrees.find((worktree) => worktree.isMain)?.path ?? state.path

/** Where a session's worktree goes: `<repo>.worktrees/<branch>`, beside the repository. */
export function worktreeFolder(mainPath: string, branch: string): string {
  return joinPath(joinPath(dirName(mainPath), `${baseName(mainPath)}.worktrees`), branch.replace(/[\\/]+/g, '-'))
}

/** The setup commands of the repository, as Preferences keeps them. */
export const setupCommandsFor = (repoPath: string): string => useApp.getState().settings.agents.setupCommands[repoPath] ?? ''

/** Whether the user configured `agentId` to allow all tool calls without prompting. */
export const allowAllToolsFor = (agentId: string): boolean => Boolean(useApp.getState().settings.agents.configs[agentId]?.allowAllTools)

/** The configured default model for `agentId`, or undefined when using the agent's own default. */
export const defaultModelFor = (agentId: string): string | undefined =>
  useApp.getState().settings.agents.configs[agentId]?.defaultModel?.trim() || undefined

/** The agent the Start button starts: the one chosen last, if it is still installed; else the first installed. */
export function defaultAgent(agents: readonly AgentInfo[]): AgentInfo | undefined {
  const chosen = useApp.getState().settings.agents.defaultAgent
  return agents.find((agent) => agent.id === chosen && agent.available) ?? agents.find((agent) => agent.available)
}

/** In-flight and session-attempted plugin auto-install tracking, keyed by agent id. */
const pluginInFlight = new Map<string, Promise<AutoInstallPluginResult>>()
const pluginAttemptedThisSession = new Set<string>()

function markPluginAutoInstallHandled(agentId: string): void {
  const handled = useApp.getState().settings.agents.autoInstalledPlugins ?? []
  if (handled.includes(agentId)) return
  void useApp.getState().updateSettings({ agents: { autoInstalledPlugins: [...handled, agentId] } })
}

/**
 * Automatically install `agentId`'s status plugin the first time it is started or resumed
 * in the built-in terminal if supported and not yet installed. Explicit uninstalls are
 * remembered via `autoInstalledPlugins`, and failures never block starting the session.
 */
async function ensureAgentPlugin(agentId: string): Promise<void> {
  const result = await autoInstallAgentPlugin(agentId, {
    getHandled: () => useApp.getState().settings.agents.autoInstalledPlugins ?? [],
    markHandled: markPluginAutoInstallHandled,
    listPlugins: () => api.app.agentPlugins(),
    installPlugin: (id) => api.app.installAgentPlugin(id),
    attemptedThisSession: pluginAttemptedThisSession,
    inFlight: pluginInFlight,
  })
  if (result.status === 'installed') {
    toast(
      'success',
      `${result.plugin.name} plugin installed`,
      agentId === 'codex'
        ? 'Codex asks you to trust new hooks once: run /hooks in Codex.'
        : 'You can manage or uninstall it from Agent plugins.',
    )
  } else if (result.status === 'failed') {
    toast('error', `The ${result.plugin.name} plugin could not be installed`, errorMessage(result.error))
  }
}

/** Saved sessions currently being resumed, so rapid clicks cannot open two shells for one session. */
const resumingSaved = new Set<string>()

/** Start the session's agent in the built-in terminal, in `cwd`. */
async function run(store: StoreApi<RepoState>, session: Session, cwd: string): Promise<void> {
  const platform = useApp.getState().info?.platform
  let targetStore = store
  let resolvedCwd = cwd
  if (!samePath(cwd, store.getState().path)) {
    if (useApp.getState().settings.agents.switchWorktreeOnSessionStart) {
      const opened = await useApp.getState().openRepo(cwd)
      if (opened?.kind === 'repo') {
        resolvedCwd = opened.repoPath
        targetStore = useApp.getState().repoStores[opened.repoPath] ?? store
      }
    } else {
      const existing = Object.entries(useApp.getState().repoStores).find(([repoPath]) => samePath(repoPath, cwd))?.[1]
      if (existing) {
        targetStore = existing
        resolvedCwd = existing.getState().path
      }
    }
  }
  const trustPaths =
    session.agent !== CUSTOM_AGENT
      ? (await api.app.trustAgentWorkspace(session.agent, resolvedCwd).catch(() => ({ paths: [resolvedCwd] }))).paths
      : undefined
  if (session.agent !== CUSTOM_AGENT) await ensureAgentPlugin(session.agent)
  // Always a shell of its own, even when the panel has one open already.
  const known = AGENTS.find((item) => item.id === session.agent)
  const hooks: AgentHooks | undefined = known?.hooks
  const targetState = targetStore.getState()
  const tabCwd = targetState.info?.isLinkedWorktree || !samePath(resolvedCwd, targetState.path) ? resolvedCwd : undefined
  const terminalId = await addTerminal(
    targetStore,
    {
      id: known?.id,
      name: agentName(session),
      task: session.task.trim(),
      ...(session.sessionName ? { sessionName: session.sessionName } : {}),
      hooks,
    },
    tabCwd,
  )
  const terminal = terminalId ? targetStore.getState().terminals.find((tab) => tab.id === terminalId) : undefined
  // Told what it is doing by the agent where it can: its settings are part of what starts it.
  if (terminal) {
    runWhenReady(
      terminal.id,
      sessionCommand(session, terminal.agent?.live?.settings, {
        cwd: resolvedCwd,
        platform,
        allowAllTools: allowAllToolsFor(session.agent),
        trustPaths,
        model: defaultModelFor(session.agent),
      }),
    )
  }
}

/** Resume a paused agent session remembered from an earlier run in its worktree folder. */
export async function resumeAgentSession(store: StoreApi<RepoState>, saved: SavedAgentSession): Promise<void> {
  if (resumingSaved.has(saved.id)) return
  const agent = AGENTS.find((item) => item.id === saved.agentId)
  if (!agent) {
    useApp.getState().dismissSavedAgentSession(saved.id)
    toast('error', 'Cannot resume session', `Unknown agent "${saved.agentName}".`)
    return
  }
  resumingSaved.add(saved.id)
  try {
    let targetStore = store
    if (!samePath(saved.cwd, store.getState().path)) {
      const opened = await useApp.getState().openRepo(saved.cwd)
      if (opened?.kind === 'repo') {
        targetStore = useApp.getState().repoStores[opened.repoPath] ?? store
      }
    }
    const platform = useApp.getState().info?.platform
    const trustPaths = (await api.app.trustAgentWorkspace(agent.id, saved.cwd).catch(() => ({ paths: [saved.cwd] }))).paths
    await ensureAgentPlugin(agent.id)
    const targetState = targetStore.getState()
    const tabCwd = targetState.info?.isLinkedWorktree || !samePath(saved.cwd, targetState.path) ? saved.cwd : undefined
    const terminalId = await addTerminal(
      targetStore,
      {
        id: agent.id,
        name: saved.agentName || agent.name,
        task: saved.task,
        ...(saved.sessionName ? { sessionName: saved.sessionName } : {}),
        hooks: agent.hooks,
        sessionId: saved.sessionId,
        status: resumedAgentStatus(),
      },
      tabCwd,
    )
    if (!terminalId) return
    // Remove from the paused list now that the live terminal carries this session id.
    useApp.setState((state) => ({ savedAgentSessions: state.savedAgentSessions.filter((item) => item.id !== saved.id) }))
    syncSavedAgentSessions()
    const terminal = targetStore.getState().terminals.find((tab) => tab.id === terminalId)
    const command = terminal
      ? resumeSessionCommand(agent.id, saved.sessionId, terminal.agent?.live?.settings, {
          allowAllTools: allowAllToolsFor(agent.id),
          trustPaths,
          platform,
        })
      : null
    if (terminal && command) runWhenReady(terminal.id, command)
  } finally {
    resumingSaved.delete(saved.id)
  }
}

/** A new worktree on a new branch, then the session in it. */
async function launch(store: StoreApi<RepoState>, session: Session, branch: string, base: string): Promise<void> {
  const state = store.getState()
  const folder = worktreeFolder(mainCheckout(state), branch)
  let path: string
  try {
    path = (await api.git.addWorktree(state.path, { path: folder, newBranch: branch, ...(base ? { sha: base } : {}) })).path
  } catch (cause) {
    toast('error', 'The worktree could not be created', errorMessage(cause))
    return
  }
  await store.getState().refresh('refs')
  await run(store, session, path)
}

/** Start the default agent in a new worktree off `main`, without asking anything. */
export async function quickAgentSession(store: StoreApi<RepoState>): Promise<void> {
  const state = store.getState()
  const agent = defaultAgent(await api.app.listAgents().catch(() => []))
  if (!agent) {
    toast('info', 'No coding agent is installed', 'Install one, such as Claude Code or OpenCode, or start a session with a command of your own.')
    return
  }
  const local = state.branches.filter((branch) => branch.isLocal)
  const base = defaultBase(local)
  const branch = nextBranchName(takenWorkspaceNames(state))
  await launch(store, { task: '', agent: agent.id, command: '', setup: setupCommandsFor(state.path) }, branch, base)
}

/** Start `agent` in a checkout that exists, as the menu of a worktree's card does. */
export async function startAgentIn(store: StoreApi<RepoState>, cwd: string, agent: string): Promise<void> {
  await run(store, { task: '', agent, command: '', setup: '' }, cwd)
}

async function promptSessionName(currentName: string, agentName: string): Promise<string | null> {
  return prompt<string>({
    title: 'Rename session',
    fields: [
      {
        name: 'name',
        type: 'text',
        label: 'Session name',
        value: currentName,
        placeholder: agentName,
        autoFocus: true,
        selectOnFocus: true,
      },
    ],
    submitLabel: 'Rename session',
    onSubmit: (values) => String(values.name).trim(),
  })
}

/** Rename a live agent session in `store` via a modal prompt. */
export async function renameAgentSession(store: StoreApi<RepoState>, terminalId: string): Promise<void> {
  const tab = store.getState().terminals.find((item) => item.id === terminalId)
  if (!tab?.agent) return
  const next = await promptSessionName(tab.agent.sessionName ?? '', tab.agent.name)
  if (next === null) return
  setAgentSessionName(store, terminalId, next, { manual: true })
}

/** Rename a paused saved agent session via a modal prompt. */
export async function renameSavedAgentSession(saved: SavedAgentSession): Promise<void> {
  const next = await promptSessionName(saved.sessionName ?? '', saved.agentName)
  if (next === null) return
  useApp.getState().renameSavedAgentSession(saved.id, next)
}

function fallbackMetaClient(promptText: string, attachmentNames: readonly string[], taken: readonly string[], needBranch: boolean): AgentSessionMeta {
  const attachLabel = attachmentNames.length > 0 ? `Inspect ${attachmentNames[0]}${attachmentNames.length > 1 ? ` +${attachmentNames.length - 1}` : ''}` : ''
  const sessionName = cleanSessionTitle(promptText) || cleanSessionTitle(attachLabel)
  if (!needBranch) return { sessionName }
  const stem = taskSlug(promptText.trim() || attachmentNames[0] || '')
  const existing = new Set(taken.map((item) => item.toLowerCase()))
  let branchName = stem
  if (existing.has(branchName.toLowerCase())) {
    for (let attempt = 2; ; attempt++) {
      const candidate = `${stem}-${attempt}`
      if (!existing.has(candidate.toLowerCase())) {
        branchName = candidate
        break
      }
    }
  }
  return { sessionName, branchName }
}

export interface StartAgentSessionOptions {
  agent?: string
  title?: string
  submitLabel?: string
  initialPrompt?: string
  initialSessionName?: string
  initialBranch?: string
  initialNewWorktree?: boolean
  initialNewBranch?: string
  issueContext?: { ref: string; title: string; provider: string }
  contextNotice?: string
}

/** Ask for an optional prompt/attachments, branch, worktree choice, and agent; then start it. */
export async function startAgentSession(store: StoreApi<RepoState>, options: StartAgentSessionOptions = {}): Promise<void> {
  const state = store.getState()
  const repoPath = state.path
  const agents = await api.app.listAgents().catch(() => [])
  const local = state.branches.filter((branch) => branch.isLocal)
  const localNames = local.map((branch) => branch.name)
  const base = defaultBase(local)
  const chosen = options.agent ?? defaultAgent(agents)?.id ?? CUSTOM_AGENT
  const checkedOutBranches = new Set(
    state.worktrees.filter((wt) => !wt.isBare && wt.branch).map((wt) => wt.branch!),
  )
  const taken = takenWorkspaceNames(state)
  const fallbackBranch = nextBranchName(taken)
  const initialBranch = options.initialBranch && localNames.includes(options.initialBranch) ? options.initialBranch : base
  const initialNewWorktree = local.length > 0 ? (options.initialNewWorktree ?? true) : false
  const initialNewBranch = options.initialNewBranch?.trim() ? uniqueBranchName(options.initialNewBranch.trim(), taken) : ''
  const draftRef: { current: SessionDialogDraft } = {
    current: {
      prompt: options.initialPrompt ?? '',
      attachments: [],
      branch: initialBranch,
      newWorktree: initialNewWorktree,
      newBranch: initialNewBranch,
    },
  }

  const submitted = await prompt<{
    promptText: string
    attachments: SessionDialogDraft['attachments']
    branch: string
    newWorktree: boolean
    customBranch: string
    agent: string
    command: string
    meta: AgentSessionMeta
  }>({
    title: options.title ?? 'Start an Agent Session',
    width: 'md',
    body: (form) => (
      <StartAgentSessionBody
        form={form}
        draftRef={draftRef}
        branches={localNames}
        checkedOutBranches={checkedOutBranches}
        fallbackBranch={fallbackBranch}
        issueContext={options.issueContext}
        contextNotice={options.contextNotice}
      />
    ),
    fields: [
      {
        name: 'agent',
        type: 'select',
        label: 'Coding agent',
        value: chosen,
        options: [
          ...agents.map((agent) => ({
            value: agent.id,
            label: agent.available ? agent.name : `${agent.name} (not installed)`,
            disabled: !agent.available,
          })),
          { value: CUSTOM_AGENT, label: 'Another command…' },
        ],
      },
      {
        name: 'command',
        type: 'text',
        label: 'Command',
        mono: true,
        placeholder: 'my-agent --fast',
        shown: (values) => values.agent === CUSTOM_AGENT,
      },
    ],
    after: (
      <button
        type="button"
        className="og-link og-dialog__link"
        data-testid="configure-setup-commands"
        onClick={() => {
          useUi.getState().closeDialog(null)
          useApp.getState().showPreferences('agents')
        }}
      >
        <Settings className="og-btn__icon" aria-hidden />
        Configure setup commands
      </button>
    ),
    submitLabel: options.submitLabel ?? 'Start an Agent Session',
    validate: (values) => {
      if (values.agent === CUSTOM_AGENT && !String(values.command).trim()) {
        return 'Enter the command that starts the agent.'
      }
      const customBranch = draftRef.current.newWorktree && local.length > 0 ? draftRef.current.newBranch.trim() : ''
      if (customBranch) {
        const branchError = refNameError(customBranch) ?? refNameTaken(customBranch, localNames)
        if (branchError) return branchError
      }
      return undefined
    },
    onSubmit: async (values) => {
      const { prompt: promptText, attachments, branch, newWorktree, newBranch } = draftRef.current
      const agent = String(values.agent)
      const command = String(values.command)
      const trimmedPrompt = promptText.trim()
      const attachmentNames = attachments.map((item) => item.name)
      const customBranch = newWorktree ? newBranch.trim() : ''
      const needGeneratedBranch = newWorktree && !customBranch
      const presetSessionName = options.initialSessionName?.trim()
      let meta: AgentSessionMeta =
        presetSessionName && !needGeneratedBranch
          ? { sessionName: presetSessionName }
          : trimmedPrompt || attachmentNames.length > 0
            ? await api.ai
                .agentSessionMeta({
                  prompt: trimmedPrompt,
                  attachmentNames,
                  existingBranches: localNames,
                  needBranch: needGeneratedBranch,
                })
                .catch(() => fallbackMetaClient(trimmedPrompt, attachmentNames, localNames, needGeneratedBranch))
            : { sessionName: '', ...(needGeneratedBranch ? { branchName: fallbackBranch } : {}) }
      if (presetSessionName && !meta.sessionName) meta = { ...meta, sessionName: presetSessionName }
      if (customBranch) meta = { ...meta, branchName: customBranch }
      return { promptText: trimmedPrompt, attachments, branch, newWorktree, customBranch, agent, command, meta }
    },
  })

  if (!submitted) return
  if (submitted.agent !== CUSTOM_AGENT) void useApp.getState().updateSettings({ agents: { defaultAgent: submitted.agent } })

  let targetCwd = state.path
  let setup = ''

  if (submitted.newWorktree) {
    const latestState = store.getState()
    const latestTaken = takenWorkspaceNames(latestState)
    const taken = new Set(latestTaken.map((item) => item.toLowerCase()))
    const hasPromptOrFiles = Boolean(submitted.promptText || submitted.attachments.length > 0)
    let newBranch = submitted.customBranch || submitted.meta.branchName?.trim() || nextBranchName(latestTaken)
    if (!submitted.customBranch && taken.has(newBranch.toLowerCase())) {
      if (!hasPromptOrFiles) {
        newBranch = nextBranchName(latestTaken)
      } else {
        for (let attempt = 2; ; attempt++) {
          const candidate = `${newBranch}-${attempt}`
          if (!taken.has(candidate.toLowerCase())) {
            newBranch = candidate
            break
          }
        }
      }
    }
    const folder = worktreeFolder(mainCheckout(latestState), newBranch)
    try {
      const created = await api.git.addWorktree(state.path, {
        path: folder,
        newBranch,
        ...(submitted.branch ? { sha: submitted.branch } : {}),
      })
      targetCwd = created.path
    } catch (cause) {
      toast('error', 'The worktree could not be created', errorMessage(cause))
      return
    }
    await store.getState().refresh('refs')
    setup = setupCommandsFor(repoPath)
  } else {
    const existing = store.getState().worktrees.find((wt) => !wt.isBare && wt.branch === submitted.branch)
    if (existing) {
      targetCwd = samePath(existing.path, state.path) ? state.path : existing.path
    } else if (submitted.branch) {
      const switched = await checkout(store, submitted.branch)
      if (!switched) return
      targetCwd = state.path
    }
  }

  let staged: StagedSessionFiles = { attachments: [], prompt: submitted.promptText }
  if (submitted.promptText || submitted.attachments.length > 0) {
    try {
      staged = await api.terminal.stageSessionFiles({
        prompt: submitted.promptText,
        attachments: submitted.attachments.map((item) => item.input),
        inlinePaths: inlineAttachmentMode(submitted.agent),
      })
    } catch (cause) {
      toast('error', 'The attachments could not be prepared', errorMessage(cause))
      return
    }
  }

  await run(
    store,
    {
      task: staged.prompt,
      ...(submitted.meta.sessionName ? { sessionName: submitted.meta.sessionName } : {}),
      agent: submitted.agent,
      command: submitted.command,
      setup,
      attachments: staged.attachments,
      promptFile: staged.promptFile,
    },
    targetCwd,
  )
}

export interface TriageIssueOptions {
  issue: Issue
  provider: IssueProviderKind
  repoSlug?: string
  details?: IssueDetails
}

/** Check whether `provider` currently relies on a Preferences token (not exposed to terminal PTYs). */
async function usesPreferencesAuth(provider: IssueProviderKind, repoSlug?: string, issueUrl?: string): Promise<boolean> {
  if (provider === 'jira') {
    const account = await api.jira.account().catch(() => null)
    return Boolean(account && !account.refused)
  }
  if (provider === 'github') {
    const accounts = await api.github.accounts().catch(() => null)
    if (!accounts) return false
    const host = (repoSlug ? hostOf(repoSlug) : 'github.com').toLowerCase()
    return accounts.accounts.some((account) => !account.refused && account.host.toLowerCase() === host)
  }
  if (provider === 'azure') {
    const accounts = await api.azure.accounts().catch(() => null)
    if (!accounts) return false
    const org = (repoSlug ? azureOrgName(repoSlug) : null) ?? (issueUrl ? azureOrgName(issueUrl) : null)
    return accounts.accounts.some(
      (account) => !account.refused && (!org || sameAzureOrganization(account.organization, org)),
    )
  }
  return false
}

/** Open the agent session dialog pre-filled to triage and refine `options.issue`. */
export async function triageIssueWithAgent(store: StoreApi<RepoState>, options: TriageIssueOptions): Promise<void> {
  let repoSlug = options.repoSlug?.trim() || undefined
  if (!repoSlug && (options.provider === 'github' || options.provider === 'gitlab' || options.provider === 'azure')) {
    const info = await forgeInfoOf(store.getState().path).catch(() => null)
    repoSlug = info?.slug || undefined
  }
  const hasPrefsToken = await usesPreferencesAuth(options.provider, repoSlug, options.issue.url)
  const ref = issueRefLabel(options.issue)
  const initialPrompt = buildIssueTriagePrompt({
    issue: options.issue,
    details: options.details,
    provider: options.provider,
    repoSlug,
  })
  const initialNewBranch = triageBranchForIssue(options.issue)
  const initialSessionName = triageSessionName(options.issue)
  const contextNotice = preferencesAuthHint(options.provider, hasPrefsToken)

  await startAgentSession(store, {
    title: `Triage ${ref}`,
    submitLabel: 'Start Triage Session',
    initialPrompt,
    initialSessionName,
    initialNewBranch,
    issueContext: {
      ref,
      title: options.issue.title,
      provider: providerDisplayName(options.provider),
    },
    contextNotice,
  })
}

export type AssignIssueOptions = TriageIssueOptions

let preparingIssueAssign = false

/** Load full issue description and comments when an entry point only has list-level data. Non-fatal on failure. */
async function fetchIssueDetails(
  repoPath: string,
  provider: IssueProviderKind,
  issue: Issue,
  repoSlug?: string,
): Promise<IssueDetails | undefined> {
  try {
    if (provider === 'jira') {
      const key = issue.key?.trim() || issue.id?.trim()
      return key ? await api.jira.viewWorkItem(key) : undefined
    }
    if (provider === 'trello') {
      const id = issue.id?.trim() || issue.key?.trim()
      return id ? await api.trello.viewCard(id) : undefined
    }
    if (issue.number <= 0) return undefined
    if (repoSlug) {
      const info = await forgeInfoOf(repoPath).catch(() => null)
      if (info?.slug && info.slug.toLowerCase() !== repoSlug.toLowerCase()) return undefined
    }
    if (provider === 'github') return await api.github.viewIssue(repoPath, issue.number)
    if (provider === 'gitlab') return await api.gitlab.viewIssue(repoPath, issue.number)
    if (provider === 'azure') return await api.azure.viewIssue(repoPath, issue.number)
    return undefined
  } catch {
    return undefined
  }
}

/** Open the agent session dialog pre-filled to implement the work described in `options.issue`. */
export async function assignIssueToAgent(store: StoreApi<RepoState>, options: AssignIssueOptions): Promise<void> {
  if (preparingIssueAssign) return
  preparingIssueAssign = true

  let dialogOptions: StartAgentSessionOptions | null = null
  try {
    const repoPath = store.getState().path
    let repoSlug = options.repoSlug?.trim() || undefined
    if (!repoSlug && (options.provider === 'github' || options.provider === 'gitlab' || options.provider === 'azure')) {
      const info = await forgeInfoOf(repoPath).catch(() => null)
      repoSlug = info?.slug || undefined
    }

    const [details, hasPrefsToken] = await Promise.all([
      options.details ? Promise.resolve(options.details) : fetchIssueDetails(repoPath, options.provider, options.issue, repoSlug),
      usesPreferencesAuth(options.provider, repoSlug, options.issue.url),
    ])

    const ref = issueRefLabel(options.issue)
    let aiSummary: string | undefined
    if (details !== undefined && isAiConfigured(useApp.getState().settings.ai)) {
      let progressToastId: number | null = null
      const progressTimer = window.setTimeout(() => {
        progressToastId = useUi.getState().pushToast({
          kind: 'info',
          message: `Summarizing ${ref}…`,
          sticky: true,
        })
      }, 250)
      try {
        const result = await api.ai
          .summarizeIssue({
            provider: providerDisplayName(options.provider),
            ref,
            title: options.issue.title,
            labels: options.issue.labels,
            body: details.body,
            comments: details.comments.map((comment) => ({
              author: comment.author,
              createdAt: comment.createdAt,
              body: comment.body,
            })),
          })
          .catch((error): SummarizeIssueResult => ({ status: 'failed', reason: errorMessage(error) }))
        if (result.status === 'ok') {
          aiSummary = result.summary
        } else if (result.status === 'failed') {
          toast('warning', ISSUE_SUMMARY_FALLBACK_NOTICE)
        }
      } finally {
        window.clearTimeout(progressTimer)
        if (progressToastId !== null) useUi.getState().dismissToast(progressToastId)
      }
    }

    const initialPrompt = buildIssueAssignPrompt(
      {
        issue: options.issue,
        details,
        provider: options.provider,
        repoSlug,
      },
      aiSummary,
    )
    const initialNewBranch = assignBranchForIssue(options.issue)
    const initialSessionName = assignSessionName(options.issue)
    const contextNotice = preferencesAuthHint(options.provider, hasPrefsToken)

    dialogOptions = {
      title: `Assign ${ref} to agent`,
      submitLabel: 'Start Session',
      initialPrompt,
      initialSessionName,
      initialNewBranch,
      issueContext: {
        ref,
        title: options.issue.title,
        provider: providerDisplayName(options.provider),
      },
      contextNotice,
    }
  } finally {
    preparingIssueAssign = false
  }

  if (dialogOptions) {
    await startAgentSession(store, dialogOptions)
  }
}
