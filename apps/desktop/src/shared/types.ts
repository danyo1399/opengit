/**
 * Types shared by the main process, the preload script and the renderer.
 * This module must stay free of Node and DOM APIs.
 */
import type { GitProgress } from '@opengit/core'
import type { AgentStatus, CliAgentStartupState } from './agentStatus'
import type { AgentVersionStatus } from './antigravityVersion'
import type { CliAgentLaunchEvent, EventBatch, WorktreeRemovedEvent } from './cliAgents'
import type { CliAgentTemplatesChangedEvent } from './cliAgentTemplates'
import type { BotTemplatesChangedEvent } from './botTemplates'
import type { ActivityEntry } from './activity'
import type { RepoLink } from './links'
import type { AgentAccessMode, AgentChatEvent, AgentModelInfo, AgentSessionSummary } from './agentChat'
import type {
  BotAttachmentRecord,
  BotBuiltinGroupCollapseState,
  BotTeamCardsLiveEventPayload,
  BotTeamLiveEventPayload,
  BotCliHarnessInfo,
  BotConversationClearedEvent,
  BotGroup,
  BotKnowledgeItem,
  BotMemoryTagItem,
  BotMessagePin,
  BotSummary,
  BotsDatabaseDegradedInfo,
  CliBotTerminalStateEvent,
} from './bots'
import type { AppNotification, DatabaseAlert, NotificationCategorySettings, NotificationsChangedEvent } from './notifications'
import type { OpenBotsWindowOptions, PrimaryWindowNavigationTarget } from './botsWindow'
import type { GitHubIssueFilter, GitHubIssueFilterInput } from './githubIssueFilters'
import type {
  PromptEntry,
  PromptLibrary,
  PromptListResult,
  PromptSaveInput,
  PromptSaveResult,
  PromptScope,
  StoredPrompt,
} from './prompts'
import type {
  SecretMetadata,
  SecretMutationResult,
  SecretReference,
  SecretReplaceValueInput,
  SecretSetInput,
  SecretsListResult,
  SecretUpdateDescriptionInput,
} from './secrets'
import type { McpListResult } from './mcp'
import type { JobsChangedPayload } from './jobs'
import type { RepoPinsChangedPayload, RepoPinsStoreData } from './repoPins'
import type {
  RemoteWebPushDevicesListResult,
  RemoteWebPushDeviceSummary,
  RemoteWebSettings,
  RemoteWebStatus,
} from './remoteWeb'
import type { BotRoutineFailureNotification, BotRoutinesChangedPayload } from './routines'
import type { BotTasksChangedPayload } from './botTasks'
import type { WorkflowHostActionEvent, WorkflowsChangedPayload } from './workflows'
import type { SkillLibraryChangedEvent } from './skillLibrary'

export type {
  NotificationCategorySettings,
  RemoteWebPushDevicesListResult,
  RemoteWebPushDeviceSummary,
  RemoteWebSettings,
  RemoteWebStatus,
  RepoPinsChangedPayload,
  RepoPinsStoreData,
}

export type {
  GitHubIssueFilter,
  GitHubIssueFilterInput,
  PromptEntry,
  PromptLibrary,
  PromptListResult,
  PromptSaveInput,
  PromptSaveResult,
  PromptScope,
  StoredPrompt,
  SecretMetadata,
  SecretMutationResult,
  SecretReference,
  SecretReplaceValueInput,
  SecretSetInput,
  SecretsListResult,
  SecretUpdateDescriptionInput,
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export type ThemeId = 'dark' | 'light'

export type UiScale = 'sm' | 'md' | 'lg'

/**
 * How a diff is shown: only the changes with the lines around them (`hunk`),
 * or the whole file with the changes in place (`inline`) or side by side (`split`).
 */
export type DiffLayout = 'hunk' | 'inline' | 'split'

/** Whether the left-panel Issues section lists only issues assigned to the user or all issues. */
export type IssuesFilterScope = 'mine' | 'all'

export interface GraphSettings {
  showRemoteBranches: boolean
  showTags: boolean
  showStashes: boolean
  showHeadRefs: boolean
  /** Colour graph lanes, branches and tags by lane index with tip/follower shades instead of by branch name. */
  colorByLane: boolean
  showRefs: boolean
  showGraph: boolean
  showMessage: boolean
  showAuthor: boolean
  showDate: boolean
  showSha: boolean
  /** Draw commit nodes as compact dots on narrower lanes instead of author avatars. */
  compactGraph: boolean
  /** Show author dates instead of committer dates. */
  useAuthorDate: boolean
  /** Show "2 hours ago" instead of an absolute date. */
  relativeDates: boolean
  /** Commits loaded per page of the graph. */
  pageSize: number
}

/** Wire protocol spoken by a custom AI endpoint. */
export type AiApiProtocol = 'openai-completions' | 'openai-responses' | 'anthropic-messages'

/** Reference to a specific model on a configured provider. */
export interface AiModelRef {
  provider: string
  id: string
}

/** A user-defined model entry for a custom endpoint or a built-in provider override. */
export interface AiCustomModel {
  id: string
  name?: string
  /** Whether the model accepts image inputs. */
  images?: boolean
  /** Whether the model supports reasoning / extended thinking. */
  reasoning?: boolean
  /**
   * Optional explicit reasoning effort levels supported by this custom model.
   * Omitted when `reasoning` is not `true` or when using the default `off..high` set.
   */
  reasoningLevels?: AiReasoningEffort[]
  contextWindow?: number
  maxTokens?: number
}

/** Prompt-cache session affinity routing mode for OpenAI-compatible provider APIs. */
export type AiPromptCacheAffinity = 'auto' | 'openai' | 'openrouter' | 'off'

/** An AI provider configured inside opengit: either a built-in catalog provider or a custom endpoint. */
export interface AiProviderConfig {
  /** Unique provider identifier (built-in catalog id, or custom slug). */
  id: string
  /** Display name shown in Preferences and model pickers. */
  name: string
  kind: 'builtin' | 'custom'
  enabled: boolean
  /** Wire protocol for custom endpoints. */
  api?: AiApiProtocol
  /** Endpoint URL: required for custom endpoints; optional override for built-in providers. */
  baseUrl?: string
  /** API key; stored encrypted in the OS keychain when available. Optional for keyless local servers. */
  apiKey: string
  /** Optional extra HTTP headers sent with requests. */
  headers?: Record<string, string>
  /** Optional prompt-cache session affinity mode (`'auto'` default, `'openai'`, `'openrouter'`, or `'off'`). */
  promptCacheAffinity?: AiPromptCacheAffinity
  /** Custom models (required for custom endpoints; optional additions for built-in providers). */
  models: AiCustomModel[]
}

/** A built-in provider available in the model catalog. */
export interface AiCatalogProvider {
  id: string
  name: string
  defaultBaseUrl?: string
  /** True when at least one model on this built-in provider uses an OpenAI-compatible API supporting prompt-cache affinity. */
  supportsPromptCacheAffinity?: boolean
  models: AgentModelInfo[]
}

/** Lifecycle state of built-in Pi SDK model catalog refresh. */
export type AiCatalogRefreshState = 'idle' | 'refreshing' | 'ready' | 'error'

/** Per-provider non-blocking failure detail from a built-in model catalog refresh attempt. */
export interface AiCatalogRefreshProviderError {
  providerId: string
  providerName: string
  message: string
}

/** Non-blocking status snapshot for Pi SDK built-in model catalog refreshes. */
export interface AiCatalogRefreshStatus {
  state: AiCatalogRefreshState
  refreshing: boolean
  /** Epoch ms when the latest refresh attempt completed (success or failure), or null before any attempt. */
  lastAttemptAt: number | null
  /** Epoch ms when a built-in catalog was last verified or updated (including persisted cache), or null. */
  lastSuccessAt: number | null
  /** Whether a persisted cached built-in catalog is present for this profile. */
  hasCachedCatalog: boolean
  /** Concise non-blocking status message for Preferences › AI, or null when idle with nothing to report. */
  message: string | null
  /** Non-blocking error summary from the latest failed/timed-out attempt, or null when healthy. */
  error: string | null
  /** Per-provider error details from the latest failed attempt, if any. */
  providerErrors?: AiCatalogRefreshProviderError[]
}

/** Event emitted when Pi SDK built-in model catalog refresh status or available built-in models change. */
export interface AiCatalogChangedEvent {
  status: AiCatalogRefreshStatus
  catalogChanged: boolean
}

/** Per-agent configuration settings, keyed by known agent id from `AGENTS`. */
export interface AgentConfig {
  /** Start the agent with CLI arguments that allow all tool calls without prompting. */
  allowAllTools: boolean
  /** Default model passed to the agent when starting a new session; omitted to use the agent's own default. */
  defaultModel?: string
}

/** Agent sessions, as the Agents view starts and shows them. */
export interface AgentSettings {
  /** The graph shows a WIP row for each worktree with uncommitted changes. */
  showWorktreeWip: boolean
  /** Switch to the target worktree and show its terminal when starting an agent session in another worktree. */
  switchWorktreeOnSessionStart: boolean
  /** Record CLI agent conversations (prompts, assistant responses, thinking, and tool calls/results) in `opengit.sqlite`. */
  recordConversations: boolean
  /** Commands run one after another in a new session's worktree before its agent starts, one per line; by repository path. */
  setupCommands: Record<string, string>
  /** The agent the Start button starts, by id; empty for the first one installed. */
  defaultAgent: string
  /** Whether agent chat is read-only, asks before commands and edits, or runs with full access. */
  chatAccess: AgentAccessMode
  /** Hide completed thinking blocks and tool calls in agent chat, showing only the currently active step. */
  chatMinimalView: boolean
  /** Show the sessions list beside the active conversation in agent chat. */
  chatSessionsSidebar?: boolean
  /** Untracked directory or glob patterns excluded from worktree change counts by default. */
  ignoredArtifactPatterns: string[]
  /** Per-agent configuration settings, keyed by known agent id. */
  configs: Record<string, AgentConfig>
  /** Agent ids whose plugin opengit has already handled for first-start auto-install, so uninstalling one keeps it uninstalled. */
  autoInstalledPlugins: string[]
}

/** User-defined terminal emulator executable and argument templates. */
export interface CustomTerminalConfig {
  /** Path or command name of the terminal executable (or `.app` bundle on macOS). */
  command: string
  /** Argument template when opening a folder; supports `{cwd}`. */
  args: string
  /** Argument template when launching a command; supports `{cwd}` and `{command}`. */
  commandArgs: string
}

/** Feature keys that accept custom AI system prompt instructions in Preferences › AI. */
export type AiPromptOverrideKey =
  | 'global'
  | 'commitMessage'
  | 'explainChanges'
  | 'stashMessage'
  | 'pullRequest'
  | 'conflictResolution'
  | 'agentChat'

/** Per-feature AI prompt override keys (all keys except `global`). */
export type AiPromptFeatureKey = Exclude<AiPromptOverrideKey, 'global'>

/** Custom system prompt instructions configured globally and per AI feature. */
export type AiPromptOverrides = Partial<Record<AiPromptOverrideKey, string>>

/** Reasoning / thinking effort level for reasoning-capable AI models. */
export type AiReasoningEffort = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/** Pi SDK coding shell tool exposed on Windows (`'powershell'` default, or `'bash'`). */
export type AiWindowsShellTool = 'powershell' | 'bash'

/** Profile-level reasoning effort preference for Agent chat: an explicit level, or `null` (inherit default AI reasoning effort). */
export type AiChatReasoningEffortSetting = AiReasoningEffort | null

/** Default model preference for Agent chat: an explicit model, `'last'` (last model used), or `null` (same as default). */
export type AiChatModelSetting = AiModelRef | 'last' | null

export interface AiSettings {
  providers: AiProviderConfig[]
  /** Default model for AI tasks (commit messages, explanations, conflict resolution) and chat fallback. */
  defaultModel: AiModelRef | null
  /** Optional default model specifically for agent chat (`AiModelRef`), `'last'` for last model used, or `null` to fall back to `defaultModel`. */
  chatModel: AiChatModelSetting
  /** Default reasoning effort for AI tasks (and Agent chat fallback); omitted uses `'medium'`. */
  reasoningEffort?: AiReasoningEffort
  /** Optional profile-level reasoning effort specifically for Agent chat: an explicit level, or `null`/omitted to match `reasoningEffort`. */
  chatReasoningEffort?: AiChatReasoningEffortSetting
  /** Windows-only Pi SDK coding shell tool (`'powershell'` default, or `'bash'`). Ignored on macOS/Linux while preserved in stored settings. */
  windowsShellTool?: AiWindowsShellTool
  /** Models turned off globally across all pickers and automatic resolution, as `provider/modelId` keys. */
  disabledModels?: string[]
  /**
   * Persisted baseline of built-in Pi catalog models already known to this profile, as `provider/modelId` keys.
   * `undefined` indicates a pre-feature profile needing one-time rollout seeding; `[]` indicates an initialized
   * empty baseline (zero built-in models seen yet) and must be preserved across load and merge.
   */
  knownBuiltinModels?: string[]
  /** Models turned off for agent chat, as `provider/modelId` keys. They stay usable for other AI tasks. */
  chatDisabledModels?: string[]
  /** Optional global and per-feature custom instructions appended to AI system prompts. */
  promptOverrides?: AiPromptOverrides
}

/** Profile-level user context shared by all bots in the profile (written into generated `AGENTS.md`). */
export interface UserContextSettings {
  /** Optional trimmed single-line display name for how bots address the user (blank allowed). */
  name: string
  /** Required valid IANA timezone identifier (defaults to resolved system timezone or `'UTC'`). */
  timezone: string
  /** Optional free-form Markdown/plain text about the user shared with all bots in the profile (blank allowed). */
  aboutMe: string
}

/** Profile-level configuration for persistent AI bots. */
export interface BotsSettings {
  /**
   * Idle threshold in milliseconds after which an idle bot compacts its session (defaults to 60 minutes).
   * Set to `0` to disable idle compaction (both proactive and compact-on-resume).
   */
  resumeCompactIdleMs: number
  /**
   * Estimated active context token floor below which idle compaction is skipped
   * (defaults to 100,000 tokens).
   */
  resumeCompactMinTokens: number
  /**
   * Whether live idle bot sessions compact proactively in the background once the idle threshold elapses
   * (defaults to `true`). When disabled, falls back to lazy compact-on-resume on the next prompt.
   */
  proactiveIdleCompact: boolean
  /**
   * Whether full AI provider requests and responses made on behalf of bots are recorded locally
   * in `bots.sqlite` and surfaced in the Bots activity log for diagnostics (defaults to `true`).
   */
  recordAiExchanges: boolean
  /**
   * Whether lightweight AI usage, cost, latency, and delegation metrics are recorded locally
   * in `bots.sqlite` for the Bots Dashboard independently of full request/response capture (defaults to `true`).
   */
  recordAiMetrics: boolean
  /**
   * Maximum hops allowed per bot-to-bot message chain across the profile (defaults to `5`).
   * Any non-negative safe integer is accepted; `0` disables the hop-depth cap (unlimited chain depth)
   * while keeping cycle detection, hourly budgets, and team fan-out limits enforced.
   */
  messageMaxHops: number
  /**
   * Visual line threshold after which completed bot chat message bodies collapse behind a
   * Show more / Show less toggle (defaults to `30`).
   * Any non-negative safe integer is accepted; `0` disables message collapsing (unlimited).
   */
  messageCollapseMaxLines: number
}

/** Opt-in experimental feature toggles; every toggle defaults to off. */
export interface PreviewFeatureSettings {
  /** Warn when sibling worktrees or active branches touch overlapping files or line ranges. */
  overlappingLinesWarning: boolean
  /** Download and install updates directly inside opengit instead of linking to GitHub Releases. */
  oneClickUpdates: boolean
}

/** Customization of the left side panel's sections (visibility, order, collapse states, and heights). */
export interface LeftPanelSettings {
  /** Section ids hidden by the user (e.g. `'submodules'`, `'tags'`). */
  hiddenSections: string[]
  /** Preferred ordering of section ids; sections not listed follow in their default order. */
  sectionOrder: string[]
  /** Explicit open/collapsed state per section id (absent falls back to the section's default). */
  sectionOpen: Record<string, boolean>
  /** Preferred body height in pixels per section id, from dragging section splitters. */
  sectionHeights: Record<string, number>
}

/** Per-repository configuration for proactive target-branch conflict detection. */
export interface ConflictPreventionRepoSettings {
  /** Whether proactive conflict detection is enabled for this repository (default true). */
  enabled: boolean
  /** Glob patterns (1 per line, `!` prefix excludes) limiting candidate base branches (default `['**']`). */
  baseBranches: string[]
}

export interface AppSettings {
  theme: ThemeId
  uiScale: UiScale
  /** The window's zoom, in percent: one of `ZOOM_LEVELS`. */
  zoom: number
  diffLayout: DiffLayout
  wordDiff: boolean
  ignoreWhitespace: boolean
  /** Wrap long lines of a diff instead of scrolling sideways. */
  diffWordWrap: boolean
  /** Wrap long lines in the file viewer and editor instead of scrolling sideways. */
  editorWordWrap: boolean
  contextLines: number
  defaultPull: 'merge' | 'rebase'
  autoFetch: boolean
  /** Minutes between automatic fetches; one of the choices the preferences offer. */
  autoFetchInterval: number
  /** Add `--prune` to fetches that consult this setting, removing remote-tracking refs gone from the server. */
  pruneOnFetch: boolean
  graph: GraphSettings
  /** Id of the terminal app to open, empty for the system default, or `custom`. */
  terminal: string
  /** Open terminals in opengit's own panel; otherwise in that app. */
  terminalInApp: boolean
  /** Configuration for the `custom` terminal emulator option. */
  customTerminal: CustomTerminalConfig
  /** Id of the editor to open files in, empty for the system default. */
  editor: string
  /** The tool git's `difftool` and `mergetool` start, by git's name for it; empty for the one git's config names. */
  diffTool: string
  /** Path to the git executable; empty to find `git` on PATH. */
  gitPath: string
  confirmDiscardAll: boolean
  confirmForcePush: boolean
  /** How the file lists show changed files: by full path, or as a tree of folders. */
  changesView: 'path' | 'tree'
  /** Scope selected in the left-panel Issues section (`mine` for Assigned to me, `all` for All). */
  issuesScope: IssuesFilterScope
  /** Preferred merge method remembered for GitHub pull requests in this profile. */
  pullRequestMergeMethod: MergeMethod
  /** Push the branch after each commit made from the commit panel. */
  pushAfterCommit: boolean
  /** Pre-check Amend in the commit panel when HEAD is the user's own most recent unpushed commit. */
  smartAmendHint: boolean
  startInLaunchpad: boolean
  reopenLastTabs: boolean
  /** Log every git call the app makes in the activity log, not only its operations. */
  extendedActivityLog: boolean
  /** Send operating system notifications when an AI agent or agent chat completes. */
  systemNotifications: boolean
  /** Per-profile category filter controlling which events produce in-app bell entries, OS alerts, and `notify_user` Web Push. */
  notificationCategories: NotificationCategorySettings
  /** Scan sequentially from port 5500 for Live Server instead of binding an ephemeral port (risks reusing browser origin state across projects). */
  liveServerUsePreferredPort: boolean
  /** Known Live Server repo-relative root folders per repository, keyed by normalized repository common dir. */
  liveServerRoots: Record<string, string[]>
  /** Check the current branch against its target branch for potential merge conflicts. */
  predictTargetConflicts: boolean
  /** Per-repository Conflict Prevention overrides (enabled toggle and base-branch glob patterns). */
  conflictPrevention: Record<string, ConflictPreventionRepoSettings>
  /** Per-repository display aliases, keyed by normalized repository common dir. */
  repoAliases: Record<string, string>
  /** Experimental feature toggles (all off by default). */
  previewFeatures: PreviewFeatureSettings
  /** Customization of the left side panel's section visibility and order. */
  leftPanel: LeftPanelSettings
  ai: AiSettings
  agents: AgentSettings
  bots: BotsSettings
  userContext: UserContextSettings
  remoteWeb: RemoteWebSettings
}

// ---------------------------------------------------------------------------
// Repos, workspaces, tooling
// ---------------------------------------------------------------------------

export interface RepoInfo {
  /** Canonical working tree root, or the git directory for bare repositories. */
  path: string
  name: string
  gitDir: string
  commonDir: string
  isBare: boolean
  isLinkedWorktree: boolean
  /** Root of the main worktree when this is a linked worktree. */
  mainWorktreePath?: string
  isShallow: boolean
  usesLfs: boolean
  /** Hosting web page URL derived from the default remote, or null when unavailable. */
  webUrl?: string | null
}

export interface RecentRepo {
  path: string
  name: string
  lastOpened: number
}

export interface Workspace {
  id: string
  name: string
  repoPaths: string[]
}

/** The tab that was selected when the app last ran, when it is one that can be restored. */
export type SavedActiveTab = { kind: 'repo'; repoPath: string } | { kind: 'launchpad' } | { kind: 'repo-management' } | { kind: 'database' }

/** The open repository tabs written down for the next launch, and which tab was selected. */
export interface OpenTabs {
  repoPaths: string[]
  activeTab: SavedActiveTab | null
}

export interface TerminalInfo {
  id: string
  name: string
  available: boolean
}

export interface EditorInfo {
  id: string
  name: string
  available: boolean
}

/** Counts of uncommitted file changes in a checkout, by kind. */
export interface ChangeCounts {
  modified: number
  added: number
  deleted: number
  conflicted: number
}

/** A checkout as the Agents view and graph show it: a worktree, with what is going on in it. */
export interface CheckoutSummary {
  path: string
  /** The folder's name. */
  name: string
  /** The branch checked out there, when it is on one. */
  branch?: string
  /** HEAD is detached at this commit, or the branch has no commits yet and points here. */
  sha: string
  isMain: boolean
  locked: boolean
  /** Git remembers the checkout, but its folder is gone. */
  missing: boolean
  /** Files changed there, staged or not, and untracked ones. */
  changed: number
  /** Tracked files changed (modified, staged, added, deleted, renamed, conflicted). */
  trackedChanged: number
  /** Non-ignored untracked files (excluding configured regenerable artifact patterns). */
  untrackedChanged: number
  /** Untracked files excluded by the configured ignored-artifact patterns. */
  ignoredUntrackedCount: number
  /** Commits not present on the branch's upstream (or on the repo's default branch when there is no upstream). */
  unpushed: number
  /** True when the checkout's branch/HEAD has no commits missing from (or is) the repo's default branch, including branches squashed or rebased into it. */
  mergedIntoDefault: boolean
  /**
   * True when a non-default checkout actually has commits of its own that were merged into the default branch.
   * False for the default branch itself, unmerged branches, and untouched branches with no commits of their own.
   */
  hasMergedCommits: boolean
  /** Name of the repository's resolved default branch when known. */
  defaultBranch?: string
  /** Breakdown of `changed` by kind, for WIP rows and tooltips. */
  changes?: ChangeCounts
  ahead: number
  behind: number
}

/** A coding agent that can be started on a task in the terminal. */
export interface AgentInfo {
  id: string
  name: string
  /** Its command is installed. */
  available: boolean
  /** Detected CLI version when probed (e.g. `1.6.7`), or `null` when unavailable/unparseable. */
  version?: string | null
  /** Compatibility status against OpenGit's tested version policy. */
  versionStatus?: AgentVersionStatus
  /** Non-blocking or blocking compatibility warning message, when applicable. */
  versionWarning?: string | null
}

/** A coding agent's plugin: the hook in its own settings that makes it tell opengit what it is doing. */
export interface AgentPluginInfo {
  id: string
  name: string
  /** opengit has a plugin for it. */
  supported: boolean
  /** The agent's command is installed. */
  agentInstalled: boolean
  /** opengit's hook is in its settings. */
  installed: boolean
  /** The settings file the hook goes in. */
  file: string
  /** Why there is no plugin, or why its settings could not be read. */
  note: string
}

/** An agent session remembered across app restarts so the user can resume it on demand. */
export interface SavedAgentSession {
  /** Stable identifier for this saved entry. */
  id: string
  /** Optional canonical `cli_agents` record id for authoritative resume and guard lookup. */
  cliAgentId?: string
  /** The repository tab that owned the terminal. */
  repoPath: string
  /** The working directory (worktree folder) where the agent ran. */
  cwd: string
  /** Known agent id from `AGENTS`. */
  agentId: string
  /** Display name of the agent. */
  agentName: string
  /** The agent's own session or conversation id passed to its resume CLI flag. */
  sessionId: string
  /** Optional task label originally given to the session. */
  task: string
  /** Optional short display name generated or chosen for the session. */
  sessionName?: string
  /** Epoch milliseconds when this session was saved. */
  savedAt: number
}

export type Platform = 'darwin' | 'win32' | 'linux'

/** Component shown by the development gallery instead of the app. */
export type Gallery = 'graph' | 'diff' | 'merge'

export interface SystemInfo {
  /** Human-readable operating system name and version, e.g. "macOS 15.4.1 (Darwin 24.4.0)". */
  os: string
  /** CPU architecture (with translation note if running under Rosetta), e.g. "arm64". */
  arch: string
  /** CPU model and logical core count, e.g. "Apple M3 Max (16 cores)". */
  cpu: string
  /** Total physical memory in bytes. */
  memoryBytes: number
  /** Default shell executable name (basename only, no personal paths), if known. */
  shell?: string
  /** Linux desktop environment / display server (e.g. "GNOME (wayland)"), if known. */
  desktop?: string
}

export type GitStatusKind = 'ok' | 'missing' | 'invalid-custom-path' | 'unsupported-version' | 'error'

export interface ParsedGitVersion {
  major: number
  minor: number
  patch: number
}

export interface GitStatus {
  status: GitStatusKind
  /** Resolved executable path when available; empty when unresolved. */
  path: string
  /** Configured custom `gitPath` setting, if any. */
  configuredPath?: string
  /** Raw `git --version` output when available; empty otherwise. */
  version: string
  /** Parsed semantic version from `git --version` output. */
  parsedVersion?: ParsedGitVersion
  /** Minimum supported Git version required by opengit (e.g. `'2.31.0'`). */
  minVersion: string
  /** Optional diagnostic detail (e.g. stderr, missing macOS Xcode CLT, or invalid custom path reason). */
  detail?: string
}

export interface AppInfo {
  appName?: string
  version: string
  electron: string
  node: string
  chrome: string
  v8: string
  git: string
  gitPath: string
  gitStatus: GitStatus
  platform: Platform
  installKind: string
  locale: string
  packaged: boolean
  /** The user's home folder, for default locations. */
  homeDir: string
  /** System and hardware information for diagnostics and bug reports. */
  system: SystemInfo
  /** Set when the app was launched into the development gallery. */
  gallery?: Gallery
}

// ---------------------------------------------------------------------------
// GitHub
// ---------------------------------------------------------------------------

export type PullRequestState = 'open' | 'closed' | 'merged'

export interface PullRequestRef {
  label: string
  ref: string
  sha: string
  repo: string
}

export interface PullRequestCollaborator {
  login: string
  avatarUrl: string
}

export interface PullRequest {
  number: number
  title: string
  body: string
  state: PullRequestState
  draft: boolean
  author: string
  authorAvatarUrl: string
  head: PullRequestRef
  base: PullRequestRef
  url: string
  createdAt: number
  updatedAt: number
  isAuthor: boolean
  /** The signed-in user was asked to review. */
  isReviewer: boolean
  reviewDecision: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | ''
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'
  checks: 'SUCCESS' | 'FAILURE' | 'PENDING' | 'NONE'
  additions: number
  deletions: number
  changedFiles: number
  labels?: string[]
  /** 6-digit hex colors without `#`, keyed by label name, when provided by the forge. */
  labelColors?: Record<string, string>
  milestone?: string
  assignees?: string[]
  /** Reviewers, requested reviewers, and assignees, excluding the author. */
  collaborators?: PullRequestCollaborator[]
  /** True when any reviewer or review request exists; false when known to have none. */
  hasReviewers?: boolean
}

/** A run of a GitHub Actions workflow, as `gh run list` reports it. */
export interface WorkflowRun {
  id: number
  /** Run number within the workflow, e.g. 48 for `CI #48`; 0 when unavailable. */
  runNumber: number
  /** Attempt number of the workflow run; defaults to 1. */
  attempt: number
  /** The workflow's name. */
  name: string
  /** The first line of the commit's message. */
  title: string
  /** A run that is waiting to start counts as queued. */
  status: 'queued' | 'in_progress' | 'completed'
  /** Only a finished run has an outcome. */
  conclusion: 'success' | 'failure' | 'cancelled' | 'skipped' | 'neutral' | 'timed_out' | 'other' | null
  /** What started the run, e.g. `push` or `pull_request`. */
  event: string
  branch: string
  /** The commit the run is of. */
  sha: string
  /** GitHub login of who triggered the run; empty when unavailable. */
  actor: string
  /** Avatar URL of who triggered the run; empty when unavailable. */
  actorAvatarUrl: string
  /** Epoch milliseconds when execution started; 0 when unavailable. */
  startedAt: number
  createdAt: number
  updatedAt: number
  url: string
}

export interface WorkflowStep {
  name: string
  number: number
  status: 'queued' | 'in_progress' | 'completed'
  conclusion: WorkflowRun['conclusion']
  startedAt: number
  completedAt: number
}

export interface WorkflowJob {
  id: number
  name: string
  status: 'queued' | 'in_progress' | 'completed'
  conclusion: WorkflowRun['conclusion']
  startedAt: number
  completedAt: number
  runnerName: string
  url: string
  steps: WorkflowStep[]
}

export interface WorkflowRunDetails extends WorkflowRun {
  jobs: WorkflowJob[]
}

export interface Issue {
  number: number
  /** The service's own name for it, where it has one besides a number: Jira's `TEAM-123`, a Trello card's short link. */
  key?: string
  /** What the service calls it where that is not its name, for what is asked of the service: a Trello card's id. */
  id?: string
  title: string
  state: 'open' | 'closed'
  /** Why GitHub says a closed issue was closed; null while it is open, or when it does not say. */
  stateReason: 'completed' | 'not planned' | null
  author: string
  authorAvatarUrl: string
  url: string
  createdAt: number
  updatedAt: number
  labels: string[]
  /** 6-digit hex color (without `#`) keyed by label name, when provided by the service. */
  labelColors?: Record<string, string>
  assignees: string[]
  /** Avatar URLs keyed by assignee login/display name, when provided by the service. */
  assigneeAvatars?: Record<string, string>
  /** Number of comments on the issue, when the service reports it in list responses. */
  commentCount?: number
  /** Number of positive reactions / upvotes on the issue, when the service reports it in list responses. */
  reactionCount?: number
}

/** A comment made on an issue. */
export interface IssueComment {
  author: string
  createdAt: number
  body: string
  url: string
}

/** An issue with its text: what it says, and what was said about it. */
export interface IssueDetails extends Issue {
  body: string
  comments: IssueComment[]
  /** The signed-in user opened it. */
  isAuthor: boolean
  /** The signed-in user is among those it is assigned to. */
  isAssignee: boolean
  /** Why the comments could not be read, when the rest of it could; unset when they were. */
  commentsUnavailable?: string
  /** Service-specific status or list name (e.g. "In Progress", "Doing") when distinct from generic open/closed. */
  statusName?: string
  /** The other states it may be moved to, where the service tells of them for its type; unset where it does not. */
  states?: string[]
}

/** Fields that can be updated on an issue or work item. Only defined fields are applied. */
export interface UpdateIssueInput {
  title?: string
  body?: string
  labels?: string[]
  assignees?: string[]
}

/** An image staged in the Create New Issue view to upload when creating the issue. */
export interface IssueImageAttachment {
  /** Client-generated identifier referenced by `attachment:<id>` placeholders in the issue body. */
  id: string
  /** Filename (including extension, e.g. `screenshot.png`). */
  name: string
  /** Image MIME type (`image/png`, `image/jpeg`, `image/gif`, `image/webp`, `image/svg+xml`). */
  mimeType: string
  /** Base64-encoded image bytes (without a `data:...;base64,` prefix). */
  data: string
  /** Optional alt text for the rendered Markdown image link. */
  alt?: string
}

/** Progress emitted while uploading staged images and creating an issue. */
export interface IssueCreateProgress {
  repoPath: string
  phase: 'uploading' | 'creating'
  current: number
  total: number
  fileName?: string
}

export interface CreateIssueInput {
  title: string
  body: string
  /** Label names to apply to the new issue; supported on GitHub and GitLab. */
  labels?: string[]
  /** User logins to assign to the new issue; supported on GitHub and GitLab. */
  assignees?: string[]
  /** Staged images to upload and embed inline; supported on GitHub and GitLab. */
  images?: IssueImageAttachment[]
}

/** One label option offered when creating or editing an issue's labels. */
export interface IssueLabelOption {
  name: string
  /** 6-digit hex color without `#`, when provided by the forge. */
  color?: string
  description?: string
}

/** One assignee option offered when creating or editing an issue's assignees. */
export interface IssueAssigneeOption {
  id: string
  label: string
  secondary?: string
  avatarUrl?: string
}

/** Available labels and assignees for creating or editing an issue, plus provider-specific constraints. */
export interface IssueEditOptions {
  labels: IssueLabelOption[]
  assignees: IssueAssigneeOption[]
  /** True when the service allows at most one assignee (e.g. Jira, Azure DevOps). */
  singleAssignee?: boolean
  /** True when users can type new label names not yet in `labels`. */
  allowCustomLabels?: boolean
  /** True when users can enter an assignee string manually if not listed. */
  allowCustomAssignees?: boolean
}

/** One GitHub host that may be used, and the account in use there: null where `gh` is signed out, or unsure. */
export interface GitHubHost {
  host: string
  login: string | null
}

export interface GitHubConnection {
  /** Signed in to the repository's host: in Preferences, or else through the `gh` CLI. */
  ready: boolean
  /** Reason it is not ready, phrased for the user. */
  reason: string
  /** `owner/repo` when the repository is hosted on GitHub, otherwise null. */
  slug: string | null
  login: string
}

/**
 * A GitHub account opengit holds a token for, signed in from Preferences. One
 * per host. The token itself never leaves the main process.
 */
export interface GitHubAccount {
  host: string
  login: string
  /** How the token was got: approved in the browser (the device flow), or pasted. */
  method: 'oauth' | 'token'
  /** The token is encrypted with the OS keychain; else it is kept in plain text, as no keychain could be used. */
  encrypted: boolean
  /** The OAuth scopes GitHub reports for the token; empty for a fine-grained token, which reports none. */
  scopes: string[]
  /** GitHub refused the token (revoked, or no longer valid): until a new sign-in, `gh` and the user's own git credentials are used instead. */
  refused?: boolean
}

/** The accounts opengit is signed in to, and whether signing in through the browser can be offered. */
export interface GitHubAccounts {
  accounts: GitHubAccount[]
  /** An OAuth App's client ID is set, so the device flow can be used for github.com. */
  deviceFlow: boolean
}

/**
 * A Jira account opengit holds a token for, signed in from Preferences. The
 * token itself never leaves the main process.
 */
export interface JiraAccount {
  baseUrl: string
  displayName: string
  email: string
  authType: 'basic' | 'bearer'
  apiVersion: 2 | 3
  /** The token is encrypted with the OS keychain; else it is kept in plain text, as no keychain could be used. */
  encrypted: boolean
  /** Jira refused the token (revoked, or no longer valid): until a new sign-in, `acli` is used if present. */
  refused?: boolean
}

export interface JiraSignInInput {
  baseUrl: string
  email?: string
  token: string
}

/** A sign-in through the browser under way: the code the user enters at the address. */
export interface GitHubDeviceSignIn {
  userCode: string
  verificationUri: string
  /** Epoch milliseconds when the code stops working. */
  expiresAt: number
}

/** A repository the signed-in user can reach on a GitHub host, to clone. */
export interface GitHubRepository {
  /** `owner/name`. */
  fullName: string
  owner: string
  name: string
  description: string
  private: boolean
  fork: boolean
  archived: boolean
  /** Epoch milliseconds of the last push; 0 when never pushed to. */
  pushedAt: number
  httpsUrl: string
  sshUrl: string
}

/** Whether a repository is hosted on a service, and whether its command-line tool can be used for it. The same for GitLab, where `slug` is the repository's full address. */
export type ForgeConnection = GitHubConnection

/**
 * An Azure DevOps account opengit holds a token for, signed in from Preferences.
 * A Microsoft OAuth account is keyed as `'dev.azure.com'` and covers its organizations;
 * a personal access token is scoped to one organization. The token itself never leaves the main process.
 */
export interface AzureAccount {
  /** Unique key: `'dev.azure.com'` for a Microsoft OAuth account, or `'https://dev.azure.com/{org}'` (lowercased) for an org-scoped account. */
  id: string
  /** Organization URL for an org-scoped account (e.g. `'https://dev.azure.com/acme'`), or empty for a Microsoft account spanning multiple organizations. */
  organization: string
  /** Organizations accessible to this account (canonical `'https://dev.azure.com/{org}'` URLs). */
  organizations: string[]
  login: string
  /** How the token was got: approved in the browser (Entra ID device flow), or pasted as a PAT. */
  method: 'oauth' | 'token'
  /** The token is encrypted with the OS keychain; else it is kept in plain text, as no keychain could be used. */
  encrypted: boolean
  /** Azure DevOps refused the token (revoked, or no longer valid): until a new sign-in, `az` and the user's own git credentials are used instead. */
  refused?: boolean
}

/** The Azure DevOps accounts opengit is signed in to, and whether signing in through the browser can be offered. */
export interface AzureAccounts {
  accounts: AzureAccount[]
  deviceFlow: boolean
}

/** A Microsoft sign-in through the browser under way: the code the user enters at the address. */
export interface AzureDeviceSignIn {
  userCode: string
  verificationUri: string
  /** Epoch milliseconds when the code stops working. */
  expiresAt: number
}

/** An Azure DevOps organization reachable by a signed-in account, for listing repositories. */
export interface AzureOrganization {
  organization: string
  name: string
  login: string
}

export interface CreatePullRequestInput {
  base: string
  head: string
  title: string
  body: string
  draft: boolean
  /** Logins asked to review; GitHub only. */
  reviewers?: string[]
  /** Logins it is assigned to; GitHub only. */
  assignees?: string[]
  /** Labels put on it; GitHub only. */
  labels?: string[]
}

/** How a pull request is merged on GitHub. */
export type MergeMethod = 'merge' | 'squash' | 'rebase'

/** What a review said of a pull request. */
export interface PullRequestReview {
  author: string
  authorAvatarUrl: string
  state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED' | 'PENDING'
  body: string
  /** Epoch milliseconds; 0 for a review not yet submitted. */
  submittedAt: number
  url: string
}

/** One check of a pull request's last commit: a run of GitHub Actions or another service's status. */
export interface PullRequestCheck {
  name: string
  status: 'success' | 'failure' | 'pending' | 'neutral' | 'skipped'
  url: string
}

/** A pull request read on its own: its conversation, its reviews and checks, and how it may be merged. */
export interface PullRequestDetails extends PullRequest {
  comments: (IssueComment & { authorAvatarUrl: string })[]
  reviews: PullRequestReview[]
  checkRuns: PullRequestCheck[]
  /** Who is asked to review and has not yet: logins, or team names. */
  requestedReviewers: string[]
  assignees: string[]
  labels: string[]
  /** The merge methods the repository allows, in GitHub's order. */
  mergeMethods: MergeMethod[]
}

/** An account a repository can be made under on GitHub: the signed-in user, or an organisation they belong to. */
export interface GitHubOwner {
  login: string
  kind: 'user' | 'organization'
}

// ---------------------------------------------------------------------------
// AI
// ---------------------------------------------------------------------------

export interface AiStatus {
  configured: boolean
  model: AiModelRef | null
}

export type AiConfidence = 'high' | 'medium' | 'low'

export interface AiHunkProposal {
  /** 0-based conflict index in the file. */
  index: number
  /** Proposed replacement lines for this conflict block. */
  lines: string[]
  /** Plain-English reasoning for why this merge resolution was chosen. */
  explanation: string
  confidence: AiConfidence
}

export interface AiConflictProposal {
  /** Per-hunk structured proposals; empty when the model returned plain file text instead of JSON. */
  hunks: AiHunkProposal[]
  /** Full resolved file text (with unproposed blocks kept if only a subset was proposed). */
  resolvedText: string
  summary?: string
}

/** What the application menu asks the interface to do. */
export type MenuAction =
  | 'new-tab'
  | 'open-repo'
  | 'clone-repo'
  | 'init-repo'
  | 'close-tab'
  | 'preferences'
  | 'activity'
  | 'jobs'
  | 'cli-sessions'
  | 'bots'
  | 'bots-dashboard'
  | 'workflows'
  | 'launchpad'
  | 'repo-management'
  | 'database'
  | 'toggle-theme'
  | 'shortcuts'
  | 'about'
  | 'undo'
  | 'redo'
  | 'select-all'
  | 'fuzzy'
  | 'terminal'
  | 'toggle-graph'
  | 'agent-session'
  | 'new-file'
  | 'zoom-in'
  | 'zoom-out'
  | 'zoom-reset'
  | 'check-updates'

// ---------------------------------------------------------------------------
// Auto-update
// ---------------------------------------------------------------------------

export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'up-to-date'
  | 'downloading'
  | 'downloaded'
  | 'installing'
  | 'rolled-back'
  | 'error'
  | 'disabled'

export type UpdateDisabledReason = 'dev' | 'env'

export interface UpdateState {
  status: UpdateStatus
  autoUpdate: boolean
  receiveReleaseCandidates: boolean
  disabledReason?: UpdateDisabledReason
  version?: string
  /** Previous installed version restored after a failed auto-update. */
  previousVersion?: string
  /** Update version that failed to install or start and was rolled back from. */
  failedVersion?: string
  releaseNotes?: string
  releaseUrl?: string
  percent?: number
  error?: string
  manualOnly?: boolean
  userInitiated?: boolean
}

/** A running built-in Live Server bound to a repository worktree (or subfolder) on `127.0.0.1`. */
export interface LiveServerInfo {
  repoPath: string
  /** Normalized repo-relative POSIX path of the served folder (`""` for the repository root). */
  root: string
  host: string
  port: number
  url: string
  startedAt: number
}

// ---------------------------------------------------------------------------
// Events pushed from the main process to the renderer
// ---------------------------------------------------------------------------

export interface WorktreeEntry {
  path: string
  kind: 'file' | 'dir'
  /** True when ignored by git (.gitignore, .git/info/exclude, or global excludes). */
  ignored?: boolean
  /** True for directories not eagerly walked (ignored or symlinked); load direct children on expand. */
  lazy?: boolean
  /** True when this entry is a symbolic link. */
  symlink?: boolean
  /** True when `symlink` is true and the link target cannot be resolved (missing or cyclic). */
  brokenSymlink?: boolean
  /** Raw link target path returned by `readlink`, when `symlink` is true. */
  symlinkTarget?: string
}

export type TextEditCommand = 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'selectAll'

export interface EditableContextMenuPayload {
  /** Pointer or caret position in CSS viewport coordinates (adjusted for zoom). */
  x: number
  y: number
  isEditable: boolean
  selectionText: string
  misspelledWord: string
  dictionarySuggestions: string[]
  editFlags: {
    canUndo: boolean
    canRedo: boolean
    canCut: boolean
    canCopy: boolean
    canPaste: boolean
    canSelectAll: boolean
  }
}

export type FormatterId = 'prettier'

export type FormatterSource = 'repo-local' | 'bundled'

export type FormatDocumentResult =
  | { status: 'formatted'; text: string; formatter: FormatterId; source: FormatterSource }
  | { status: 'no-formatter' }
  | { status: 'error'; message: string }

export type RepoChangeReason = 'refs' | 'head' | 'index' | 'worktree' | 'operation'

export interface AppEvents {
  'repo:changed': { repoPath: string; reason: RepoChangeReason; commonDir?: string }
  /** Profile-scoped pinned refs or pinned worktrees changed in the main store. */
  'repo:pins': RepoPinsChangedPayload
  'git:checkouts': { commonDir: string; checkouts: CheckoutSummary[] }
  'git:status': GitStatus
  'git:progress': { repoPath: string; progress: GitProgress }
  'op:busy': { repoPath: string; busy: boolean; label: string }
  /** A line was added to the activity log. */
  'activity:entry': { entry: ActivityEntry }
  /** A managed SQLite database reported a migration, auto-restore, or degraded-mode alert. */
  'app:database-alert': DatabaseAlert
  /** The system asked the app to open a link. */
  'app:link': { link: RepoLink }
  'settings:changed': AppSettings
  'menu:action': { action: MenuAction }
  /** Output of a terminal of the built-in panel; batches of what its shell printed. */
  'terminal:data': { id: string; data: string }
  /** A terminal's shell has ended. */
  'terminal:exit': { id: string; exitCode: number }
  /** An agent in a terminal told what it is doing, reported its session id, or submitted a prompt. */
  /** `agent` names the agent where the note tells which it is: one started in a plain terminal is known by it. */
  'agent:status': { id: string; status?: AgentStatus; agent?: string; sessionId?: string; prompt?: string; cliAgentId?: string; startupState?: CliAgentStartupState; pendingTurn?: boolean }
  /** Committed event-stream batch appended to `opengit.sqlite`. */
  'events:batch': EventBatch
  /** Main-process runtime launched or resumed a managed CLI agent terminal for renderer adoption. */
  'cli_agent:launched': CliAgentLaunchEvent
  /** Profile-scoped CLI Agent Templates or per-bot template overrides changed. */
  'cli_agent_templates:changed': CliAgentTemplatesChangedEvent
  /** Profile-scoped Bot Templates or per-bot bot-template overrides changed. */
  'bot_templates:changed': BotTemplatesChangedEvent
  /** Main-process saved/paused CLI agent sessions list changed. */
  'agent:savedSessions': { sessions: SavedAgentSession[] }
  /** Main-process runtime removed a linked worktree; open windows should settle tabs and refresh. */
  'worktree:removed': WorktreeRemovedEvent
  /** Agent chat emitted an event (`cwd` is execution directory, `checkoutPath` is owning checkout root). */
  'chat:event': { cwd: string; checkoutPath?: string; sessionId: string; event: AgentChatEvent }
  /** Committed agent chat sessions for the owning checkout at `checkoutPath` (also `cwd`) changed. */
  'chat:sessions': { cwd: string; checkoutPath?: string; sessions: AgentSessionSummary[] }
  /** Effective default Agent chat model changed (e.g. when `chatModel` is `'last'`). */
  'chat:defaultModel': { model: AgentModelInfo | null }
  /** Built-in Pi SDK model catalog refresh status or model list changed. */
  'ai:catalog': AiCatalogChangedEvent
  /** A bot emitted a transcript/streaming event. */
  'bots:event': { botId: string; event: AgentChatEvent }
  /** A bot's conversation history, pins, message-owned attachments, queued inbox, and model context were permanently cleared. */
  'bots:conversation-cleared': BotConversationClearedEvent
  /** A CLI-backed bot's hidden interactive terminal emitted output bytes (only for attached diagnostic viewers). */
  'bots:cli-terminal-data': { botId: string; data: string; seq: number }
  /** A CLI-backed bot's persistent interactive terminal state changed. */
  'bots:cli-terminal-state': CliBotTerminalStateEvent
  /** A top-level bot team appended a new immutable activity event. */
  'bots:team': BotTeamLiveEventPayload
  /** A top-level bot team appended a new immutable Team Cards event. */
  'bots:team-cards': BotTeamCardsLiveEventPayload
  /** A bot's durable attachment store changed (added, extracted, or deleted). */
  'bots:attachments': { botId: string; attachments: BotAttachmentRecord[]; totalSizeBytes: number }
  /** A bot's saved knowledge entries (rules, skills, or memories) or memory tags changed. */
  'bots:knowledge': { botId: string; items: BotKnowledgeItem[]; memoryTags?: BotMemoryTagItem[] }
  /** Profile Skill Library, inclusions, or external skill sources changed. */
  'bots:skill-library': SkillLibraryChangedEvent
  /** A bot's pinned chat messages changed (pinned or unpinned by user or bot). */
  'bots:pins': { botId: string; pins: BotMessagePin[] }
  /** A bot's scheduled routines list or run state changed. */
  'bots:routines': BotRoutinesChangedPayload
  /** A bot's scheduled routine failed after retries were exhausted (or failed non-retryably). */
  'bots:routine-failed': BotRoutineFailureNotification
  /** A bot's unified tasks list or active-task indicator summary changed. */
  'bots:tasks': BotTasksChangedPayload
  /** Lightweight notification emitted when bot AI usage/cost metrics or turn lineage change. */
  'bots:metrics': { botId: string; traceId: string; turnId: string; at: number }
  /** The active profile's bot list or any bot's summary state changed. */
  'bots:list': {
    bots: BotSummary[]
    groups?: BotGroup[]
    builtinGroupCollapsed?: BotBuiltinGroupCollapseState
    models?: AgentModelInfo[]
    defaultModel?: AgentModelInfo | null
    defaultReasoningEffort?: AiReasoningEffort
    cliHarnesses?: BotCliHarnessInfo[]
    degraded?: BotsDatabaseDegradedInfo | null
  }
  /** An operating system notification was clicked; navigate to its source. */
  'notification:clicked': { id: string }
  /** Main process generated a bot notification for the primary window's Notification Bell. */
  'notification:bot': AppNotification
  /** Durable profile notifications changed (upsert, read, read-all, remove, clear). */
  'notifications:changed': NotificationsChangedEvent
  /** Main process requested the Bots window to navigate to a specific bot or sub-view. */
  'bots:navigate': OpenBotsWindowOptions
  /** Main process requested the primary window to navigate to an application view. */
  'primary:navigate': PrimaryWindowNavigationTarget
  /** Which GitHub hosts count was asked of `gh`, and answered. */
  'github:hosts': { hosts: GitHubHost[] }
  /** Saved GitHub issue filters for `repoKey` changed. */
  'github:issueFilters': { repoKey: string; filters: GitHubIssueFilter[] }
  /** Progress emitted while uploading staged images and creating an issue. */
  'issue:createProgress': IssueCreateProgress
  /** The Jira PAT account changed (signed in, signed out, or token refused). */
  'jira:account': { account: JiraAccount | null }
  /** Auto-updater status, progress, or availability changed. */
  'update:state': UpdateState
  /** Running persistent Live Servers changed (started or stopped). */
  'liveServer:changed': { servers: LiveServerInfo[] }
  /** Built-in remote web server status or auth state changed (never includes secrets). */
  'remoteWeb:status': RemoteWebStatus
  /** Enrolled Web Push notification devices changed in the active profile (metadata only; never includes endpoints or keys). */
  'remoteWeb:pushDevices': RemoteWebPushDevicesListResult
  /** Electron emitted a context-menu event over an editable text input or textarea. */
  'context-menu:editable': EditableContextMenuPayload
  /** Saved prompt library entries changed in the active profile. */
  'prompts:changed': PromptLibrary
  /** Managed secret metadata changed in the active profile (never includes secret values). */
  'secrets:changed': SecretsListResult
  /** Profile MCP server configuration or connection status changed. */
  'mcp:changed': McpListResult
  /** Background jobs list or a job's state changed in the active profile. */
  'jobs:changed': JobsChangedPayload
  /** Durable workflows, actions, or runs changed in the active profile. */
  'workflows:changed': WorkflowsChangedPayload
  /** Host UI action dispatched by a running workflow (e.g. open pre-filled agent session dialog or toast). */
  'workflow:host-action': WorkflowHostActionEvent
}
