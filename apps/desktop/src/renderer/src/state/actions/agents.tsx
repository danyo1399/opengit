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
  buildResumeSessionCommand,
  buildSessionCommand,
  cleanSessionTitle,
  findAgentById,
  inlineAttachmentMode,
  normalizeSessionName,
  sessionNameError,
  taskSlug,
  validateAgentLaunchOverrides,
  validateSessionName,
  type SessionAttachment,
} from '@shared/agents'
import { generateWorkspaceName } from '@shared/agentNames'
import { resumedAgentStatus } from '@shared/agentStatus'
import { azureOrgName, sameAzureOrganization } from '@shared/azure'
import type { CliAgentLaunchResult } from '@shared/cliAgents'
import { defaultBranchName } from '@shared/defaultBranch'
import { hostOf } from '@shared/github'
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
import type { AgentSessionMeta, StagedSessionFiles } from '@shared/api'
import type { AgentInfo, Issue, IssueDetails, SavedAgentSession } from '@shared/types'
import { api, errorMessage } from '@renderer/api/client'
import { StartAgentSessionBody, type SessionDialogDraft } from '@renderer/panels/StartAgentSessionBody'
import { forgeInfoOf } from '@renderer/state/forge'
import { useApp } from '@renderer/state/appStore'
import type { RepoState } from '@renderer/state/repoStore'
import { toast } from '@renderer/state/uiStore'
import { useUi } from '@renderer/state/uiStore'
import { baseName, dirName } from '@renderer/util/format'
import { joinPath, samePath } from '@renderer/util/paths'
import { refNameError, refNameTaken } from '@renderer/util/refs'
import { prompt } from '@renderer/ui/prompt'
import { checkout } from './branch'
import { adoptCliAgentSession, setAgentSessionName } from './terminal'

export interface Session {
  /** What the agent is asked to do; empty when it is left to the user to tell it in the terminal. */
  task: string
  /** Optional short display name generated or chosen for the session. */
  sessionName?: string
  /** A known agent's id, or `CUSTOM_AGENT`. */
  agent: string
  /** The command for a custom agent; `{task}` stands for the task. */
  command: string
  /** Explicit per-launch model value; blank requests the agent default, while omission inherits Preferences. */
  model?: string
  /** Explicit per-launch reasoning/thinking effort. */
  reasoningEffort?: string
  /** Commands run one after another before the agent, e.g. `pnpm install`; one per line. */
  setup: string
  /** Files or images staged for the agent at startup. */
  attachments?: readonly SessionAttachment[]
  /** Path to a temp file holding the prompt when it is multi-line or long. */
  promptFile?: string
}

/**
 * What to type in the shell: the setup commands in turn, then the agent, given
 * the task unless there is none. `settings` are what an agent that can tell what
 * it is doing was given to make it; they go wherever that agent takes them.
 */
export function sessionCommand(
  session: Session,
  settings?: string,
  options?: {
    cwd?: string
    platform?: string
    allowAllTools?: boolean
    trustPaths?: readonly string[]
    antigravitySettingsFile?: string
    model?: string
    reasoningEffort?: string
  },
): string {
  return buildSessionCommand(session, settings, options)
}

/** What to type in the shell to resume a saved session for `agentId` on `sessionId`. */
export function resumeSessionCommand(
  agentId: string,
  sessionId: string,
  settings?: string,
  options?: {
    allowAllTools?: boolean
    trustPaths?: readonly string[]
    antigravitySettingsFile?: string
    platform?: string
  },
): string | null {
  return buildResumeSessionCommand(agentId, sessionId, settings, options)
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

/** What a new session's worktree branches from: Gitflow's develop, the remote's default branch, or the branch checked out. */
function defaultBase(state: RepoState): string {
  return defaultBranchName(state, { localOnly: true }) ?? ''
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

/** The agent the Start button starts: the one chosen last, if it is still installed and not blocked; else the first launchable. */
export function defaultAgent(agents: readonly AgentInfo[]): AgentInfo | undefined {
  const isLaunchable = (agent: AgentInfo): boolean => agent.available && agent.versionStatus !== 'blocked'
  const chosen = useApp.getState().settings.agents.defaultAgent
  return agents.find((agent) => agent.id === chosen && isLaunchable(agent)) ?? agents.find(isLaunchable)
}

/** Saved sessions currently being resumed, so rapid clicks cannot open two shells for one session. */
const resumingSaved = new Set<string>()

function showPluginNoticeToast(notice: CliAgentLaunchResult['pluginNotice']): void {
  if (!notice) return
  if (notice.status === 'installed') {
    toast(
      'success',
      `${notice.pluginName} plugin installed`,
      notice.agentId === 'codex'
        ? 'Codex asks you to trust new hooks once: run /hooks in Codex.'
        : 'You can manage or uninstall it from Agent plugins.',
    )
  } else if (notice.status === 'failed') {
    toast('error', `The ${notice.pluginName} plugin could not be installed`, notice.error ?? 'Unknown error')
  }
}

async function adoptLaunchedResult(
  store: StoreApi<RepoState>,
  result: CliAgentLaunchResult,
  options: { openCheckout?: boolean; onlyActivateIfTabId?: string | null } = {},
): Promise<void> {
  showPluginNoticeToast(result.pluginNotice)
  let targetStore = store
  if (!samePath(result.cwd, store.getState().path)) {
    if (options.openCheckout) {
      const opened = await useApp.getState().openRepo(
        result.cwd,
        options.onlyActivateIfTabId !== undefined
          ? { onlyActivateIfTabId: options.onlyActivateIfTabId }
          : undefined,
      )
      if (opened?.kind === 'repo') {
        targetStore = useApp.getState().repoStores[opened.repoPath] ?? store
      }
    } else {
      const existing = Object.entries(useApp.getState().repoStores).find(([repoPath]) =>
        samePath(repoPath, result.cwd),
      )?.[1]
      if (existing) targetStore = existing
    }
  }
  const known = AGENTS.find((item) => item.id === result.harnessId)
  adoptCliAgentSession(
    {
      terminalId: result.terminalId,
      cliAgentId: result.cliAgentId,
      shell: result.shell,
      cwd: result.cwd,
      repoPath: result.repoPath,
      worktreePath: result.worktreePath,
      branch: result.branch,
      harnessId: result.harnessId,
      agentName: result.agentName,
      task: result.task ?? '',
      ...(result.sessionName ? { sessionName: result.sessionName } : {}),
      ...(result.harnessSessionId ? { harnessSessionId: result.harnessSessionId } : {}),
      ...(known?.hooks ? { hooks: known.hooks } : {}),
      ...(result.agentStatus?.settings ? { agentStatusSettings: result.agentStatus.settings } : {}),
      ...(result.startupState ? { startupState: result.startupState } : {}),
      ...(result.pendingTurn !== undefined ? { pendingTurn: result.pendingTurn } : {}),
      ...(result.resumed && result.startupState === 'ready' && !result.pendingTurn
        ? { status: resumedAgentStatus() }
        : {}),
      origin: result.origin,
      ...(result.launchedByBotId !== null ? { launchedByBotId: result.launchedByBotId } : {}),
      resumed: result.resumed,
    },
    { preferredStore: targetStore, activate: true },
  )
}

/** Start the session's agent in the built-in terminal, in an existing checkout `cwd`, via the shared main-process runtime. */
async function run(store: StoreApi<RepoState>, session: Session, cwd: string): Promise<void> {
  let result: CliAgentLaunchResult
  try {
    result = await api.cliAgents.start({
      repoPath: mainCheckout(store.getState()),
      agent: session.agent,
      ...(session.agent === CUSTOM_AGENT ? { command: session.command.trim() } : {}),
      task: session.task.trim(),
      ...(session.sessionName ? { sessionName: session.sessionName } : {}),
      ...(session.model !== undefined ? { model: session.model } : {}),
      ...(session.reasoningEffort !== undefined ? { reasoningEffort: session.reasoningEffort } : {}),
      worktreePath: cwd,
      newWorktree: false,
      ...(session.attachments?.length ? { attachments: [...session.attachments] } : {}),
      ...(session.promptFile ? { promptFile: session.promptFile } : {}),
      origin: 'user',
    })
  } catch (cause) {
    toast('error', 'The terminal could not start', errorMessage(cause))
    return
  }
  await adoptLaunchedResult(store, result, {
    openCheckout: useApp.getState().settings.agents.switchWorktreeOnSessionStart,
  })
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
  const startingActiveTabId = useApp.getState().activeTabId
  resumingSaved.add(saved.id)
  try {
    let result: CliAgentLaunchResult
    try {
      result = await api.cliAgents.resume({
        savedSession: saved,
        origin: 'user',
      })
    } catch (cause) {
      toast('error', 'Cannot resume session', errorMessage(cause))
      return
    }
    await adoptLaunchedResult(store, result, {
      openCheckout: true,
      ...(startingActiveTabId !== undefined ? { onlyActivateIfTabId: startingActiveTabId } : {}),
    })
  } finally {
    resumingSaved.delete(saved.id)
  }
}

/** A new worktree on a new branch, then the session in it, via the shared main-process runtime. */
async function launch(store: StoreApi<RepoState>, session: Session, branch: string, base: string): Promise<void> {
  const state = store.getState()
  let result: CliAgentLaunchResult
  try {
    result = await api.cliAgents.start({
      repoPath: mainCheckout(state),
      agent: session.agent,
      ...(session.agent === CUSTOM_AGENT ? { command: session.command.trim() } : {}),
      task: session.task.trim(),
      ...(session.sessionName ? { sessionName: session.sessionName } : {}),
      ...(session.model !== undefined ? { model: session.model } : {}),
      ...(session.reasoningEffort !== undefined ? { reasoningEffort: session.reasoningEffort } : {}),
      newWorktree: true,
      ...(base ? { baseBranch: base } : {}),
      newBranch: branch,
      ...(session.attachments?.length ? { attachments: [...session.attachments] } : {}),
      ...(session.promptFile ? { promptFile: session.promptFile } : {}),
      origin: 'user',
    })
  } catch (cause) {
    toast('error', 'The worktree could not be created', errorMessage(cause))
    return
  }
  await store.getState().refresh('refs')
  await adoptLaunchedResult(store, result, {
    openCheckout: useApp.getState().settings.agents.switchWorktreeOnSessionStart,
  })
}

/** Start the default agent in a new worktree off the default branch, without asking anything. */
export async function quickAgentSession(store: StoreApi<RepoState>): Promise<void> {
  const state = store.getState()
  const agent = defaultAgent(await api.app.listAgents().catch(() => []))
  if (!agent) {
    toast('info', 'No coding agent is installed', 'Install one, such as Claude Code or OpenCode, or start a session with a command of your own.')
    return
  }
  const base = defaultBase(state)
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
  const base = defaultBase(state)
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
      sessionName: options.initialSessionName ? normalizeSessionName(options.initialSessionName) : '',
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
    model?: string
    reasoningEffort?: string
    meta: AgentSessionMeta
  }>({
    title: options.title ?? 'Start an Agent Session',
    width: 'lg',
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
        className: 'og-session-field--agent',
        value: chosen,
        options: [
          ...agents.map((agent) => ({
            value: agent.id,
            label: !agent.available
              ? `${agent.name} (not installed)`
              : agent.versionStatus === 'blocked'
                ? `${agent.name} (blocked${agent.version ? ` v${agent.version}` : ''})`
                : agent.name,
            disabled: !agent.available || agent.versionStatus === 'blocked',
          })),
          { value: CUSTOM_AGENT, label: 'Another command…' },
        ],
        onChange: (agent, setValue) => {
          setValue('model', agent === CUSTOM_AGENT ? '' : (defaultModelFor(agent) ?? ''))
          setValue('reasoningEffort', '')
        },
      },
      {
        name: 'model',
        type: 'text',
        label: 'Model',
        className: 'og-session-field--model',
        value: chosen === CUSTOM_AGENT ? '' : (defaultModelFor(chosen) ?? ''),
        placeholder: (values) =>
          values.agent === 'opencode'
            ? 'e.g. anthropic/claude-sonnet-4-5 or openai/gpt-5#high'
            : 'Leave blank for agent default',
        mono: true,
        shown: (values) => Boolean(findAgentById(String(values.agent))),
      },
      {
        name: 'reasoningEffort',
        type: 'select',
        label: 'Reasoning level',
        className: 'og-session-field--reasoning',
        value: '',
        options: (values) => {
          const effort = findAgentById(String(values.agent))?.templateCapabilities.reasoningEffort
          return [
            { value: '', label: 'Agent default' },
            ...(effort?.supported ? (effort.values ?? []).map((value) => ({ value, label: value })) : []),
          ]
        },
        shown: (values) => {
          const effort = findAgentById(String(values.agent))?.templateCapabilities.reasoningEffort
          return Boolean(effort?.supported && effort.mechanism !== 'model-suffix')
        },
      },
      {
        name: 'reasoningEffort',
        type: 'text',
        label: 'Reasoning level',
        className: 'og-session-field--reasoning',
        value: '',
        placeholder: 'e.g. high (blank keeps #variant)',
        mono: true,
        suggestions: (values) =>
          findAgentById(String(values.agent))?.templateCapabilities.reasoningEffort.suggestions ?? [],
        shown: (values) =>
          findAgentById(String(values.agent))?.templateCapabilities.reasoningEffort.mechanism === 'model-suffix',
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
      const launchOptions = validateAgentLaunchOverrides(String(values.agent), {
        model: values.model,
        reasoningEffort: values.reasoningEffort,
      })
      if (!launchOptions.ok) return launchOptions.error
      const nameError = sessionNameError(draftRef.current.sessionName)
      if (nameError) return nameError
      const customBranch = draftRef.current.newWorktree && local.length > 0 ? draftRef.current.newBranch.trim() : ''
      if (customBranch) {
        const branchError = refNameError(customBranch) ?? refNameTaken(customBranch, localNames)
        if (branchError) return branchError
      }
      return undefined
    },
    onSubmit: async (values) => {
      const { prompt: promptText, sessionName: rawSessionName, attachments, branch, newWorktree, newBranch } = draftRef.current
      const agent = String(values.agent)
      const command = String(values.command)
      const trimmedPrompt = promptText.trim()
      const attachmentNames = attachments.map((item) => item.name)
      const customBranch = newWorktree ? newBranch.trim() : ''
      const manualSessionName = validateSessionName(rawSessionName).value ?? ''
      const needGeneratedName = !manualSessionName
      const needGeneratedBranch = newWorktree && !customBranch
      let meta: AgentSessionMeta
      if (!needGeneratedName && !needGeneratedBranch) {
        meta = { sessionName: manualSessionName }
      } else if (trimmedPrompt || attachmentNames.length > 0) {
        meta = await api.ai
          .agentSessionMeta({
            prompt: trimmedPrompt,
            attachmentNames,
            existingBranches: localNames,
            needBranch: needGeneratedBranch,
            ...(needGeneratedName ? {} : { needSessionName: false }),
          })
          .catch(() => fallbackMetaClient(trimmedPrompt, attachmentNames, localNames, needGeneratedBranch))
      } else {
        meta = { sessionName: '', ...(needGeneratedBranch ? { branchName: fallbackBranch } : {}) }
      }
      if (manualSessionName) meta = { ...meta, sessionName: manualSessionName }
      if (customBranch) meta = { ...meta, branchName: customBranch }
      const model = agent === CUSTOM_AGENT ? undefined : String(values.model ?? '').trim()
      const reasoningEffort = String(values.reasoningEffort ?? '').trim() || undefined
      return {
        promptText: trimmedPrompt,
        attachments,
        branch,
        newWorktree,
        customBranch,
        agent,
        command,
        ...(model !== undefined ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        meta,
      }
    },
  })

  if (!submitted) return
  if (submitted.agent !== CUSTOM_AGENT) void useApp.getState().updateSettings({ agents: { defaultAgent: submitted.agent } })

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
    await launch(
      store,
      {
        task: staged.prompt,
        ...(submitted.meta.sessionName ? { sessionName: submitted.meta.sessionName } : {}),
        agent: submitted.agent,
        command: submitted.command,
        model: submitted.model,
        reasoningEffort: submitted.reasoningEffort,
        setup: setupCommandsFor(repoPath),
        attachments: staged.attachments,
        promptFile: staged.promptFile,
      },
      newBranch,
      submitted.branch,
    )
    return
  }

  let targetCwd = state.path
  const existing = store.getState().worktrees.find((wt) => !wt.isBare && wt.branch === submitted.branch)
  if (existing) {
    targetCwd = samePath(existing.path, state.path) ? state.path : existing.path
  } else if (submitted.branch) {
    const switched = await checkout(store, submitted.branch)
    if (!switched) return
    targetCwd = state.path
  }

  await run(
    store,
    {
      task: staged.prompt,
      ...(submitted.meta.sessionName ? { sessionName: submitted.meta.sessionName } : {}),
      agent: submitted.agent,
      command: submitted.command,
      model: submitted.model,
      reasoningEffort: submitted.reasoningEffort,
      setup: '',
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
