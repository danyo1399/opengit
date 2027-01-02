/**
 * The typed contract between the renderer and the main process. Every method
 * is invoked over IPC; arguments and results must be JSON-serializable.
 */
import type {
  AddTeamCardCommentInput,
  BotTeamBoardColumnView,
  BotTeamBoardDetail,
  BotTeamBoardLabelView,
  BotTeamBoardSummary,
  BotTeamBoardsListResult,
  BotTeamCardCommentView,
  BotTeamCardDetail,
  BotTeamCardHistoryPage,
  BotTeamCardsListPage,
  CreateTeamBoardInput,
  CreateTeamCardInput,
  CreateTeamColumnInput,
  CreateTeamLabelInput,
  DeleteTeamLabelInput,
  DeleteTeamLabelResult,
  GetTeamBoardOptions,
  GetTeamCardHistoryOptions,
  ListTeamBoardsOptions,
  ListTeamCardsOptions,
  MoveTeamCardInput,
  MoveTeamColumnInput,
  SetTeamBoardArchivedInput,
  SetTeamCardArchivedInput,
  SetTeamColumnArchivedInput,
  UpdateTeamBoardInput,
  UpdateTeamCardInput,
  UpdateTeamColumnInput,
  UpdateTeamLabelInput,
} from './botCards'
import type {
  BotSkillInclusionItem,
  BotSkillInclusionMode,
  CopyBotSkillToLibraryResult,
  DeleteLibrarySkillResult,
  DuplicateLibrarySkillToBotResult,
  ExternalSkillSourceRecord,
  ExternalSkillSourceRescanResult,
  LibrarySkillDeleteImpact,
  RemoveBotSkillAmendmentResult,
  SaveLibrarySkillInput,
  SaveLibrarySkillResult,
  SetSkillIncludeAllResult,
  SharedSkillSourceKind,
  SkillLibraryDetailResult,
  SkillLibraryListOptions,
  SkillLibraryListResult,
} from './skillLibrary'
import type {
  BotTaskCancelResult,
  BotTasksListOptions,
  BotTasksListResult,
  BotTaskSummary,
} from './botTasks'
import type {
  BotRoutine,
  BotRoutineRun,
  CreateRoutineInput,
  UpdateRoutinePatch,
} from './routines'
import type {
  BotExchangeCacheDiagnosisDetail,
  BotMetricsDashboardData,
  BotMetricsQuery,
  BotMetricsTraceDetail,
  BotMetricsTraceListQuery,
  BotMetricsTraceListResult,
  BotSkillsMetricsDashboardData,
  BotSkillsMetricsQuery,
  BotToolsMetricsDashboardData,
  BotToolsMetricsQuery,
} from './botMetrics'
import type {
  AddWorktreeOptions,
  BlameLine,
  Branch,
  BranchComparison,
  CheckoutOptions,
  CheckoutResult,
  CherryPickOptions,
  Commit,
  CommitDiffOptions,
  CompareBranchesOptions,
  DiffToolInfo,
  DiffToolRequest,
  CommitOptions,
  CommitSearchQuery,
  CommitSignature,
  ConfigEntry,
  ConfigScope,
  DiffFilter,
  DiffKind,
  FetchOptions,
  FileContent,
  FileDiff,
  FindMergedBranchesOptions,
  FinishGitflowOptions,
  GitflowConfig,
  GitflowKind,
  GitflowOutcome,
  Head,
  HookInfo,
  Identity,
  IgnoreScope,
  InteractiveRebaseOptions,
  InProgressOperation,
  LogOptions,
  MergeOptions,
  MergeOutcome,
  MergeStages,
  MergedBranchesResult,
  OperationOutcome,
  OverlapReport,
  PullOptions,
  PushOptions,
  Ref,
  RefSnapshot,
  Remote,
  RerereStatus,
  RevertOptions,
  Sha,
  SigningConfig,
  SigningKey,
  SmartAmendInfo,
  Stash,
  Submodule,
  SshKey,
  Tag,
  TargetConflictCheck,
  TargetConflictCheckOptions,
  TextEncoding,
  TextSearchMatch,
  TextSearchOptions,
  TodoScanOptions,
  TodoScanResult,
  WorkingTreeStatus,
  Worktree,
} from '@opengit/core'
import type {
  CheckoutSummary,
  AiCatalogProvider,
  AiCatalogRefreshStatus,
  AiConflictProposal,
  AiCustomModel,
  AiProviderConfig,
  AiModelRef,
  AiPromptFeatureKey,
  AiReasoningEffort,
  AiSettings,
  AiStatus,
  AppInfo,
  AppSettings,
  CreateIssueInput,
  CreatePullRequestInput,
  AgentInfo,
  AgentPluginInfo,
  AzureAccount,
  AzureAccounts,
  AzureDeviceSignIn,
  AzureOrganization,
  EditorInfo,
  FormatDocumentResult,
  GitHubAccount,
  GitHubAccounts,
  GitHubConnection,
  GitHubDeviceSignIn,
  GitHubIssueFilter,
  GitHubIssueFilterInput,
  GitHubRepository,
  GitHubOwner,
  MergeMethod,
  PullRequestDetails,
  ForgeConnection,
  GitHubHost,
  GitStatus,
  Issue,
  IssueDetails,
  IssueEditOptions,
  JiraAccount,
  JiraSignInInput,
  LiveServerInfo,
  OpenTabs,
  PullRequest,
  RecentRepo,
  RepoInfo,
  RepoPinsStoreData,
  SavedAgentSession,
  TerminalInfo,
  TextEditCommand,
  UpdateIssueInput,
  UpdateState,
  Workspace,
  WorkflowRun,
  WorkflowRunDetails,
  WorktreeEntry,
} from './types'
import type { RepoLink } from './links'
import type {
  RemoteWebGenerateKeyResult,
  RemoteWebPushDeviceSummary,
  RemoteWebPushDevicesListResult,
  RemoteWebStatus,
} from './remoteWeb'
import type { SessionAttachment } from './agents'
import type { AgentHooks } from './agentStatus'
import type { AgentVersionStatus } from './antigravityVersion'
import type {
  AgentMetadataUpdatedPayload,
  CliAgentLaunchEvent,
  CliAgentLaunchOrigin,
  CliAgentLaunchResult,
  CliAgentListFilter,
  CliAgentMessageRecord,
  CliAgentMessagesOptions,
  CliAgentMessagesPage,
  CliAgentRecord,
  CliAgentsSnapshot,
  CliAgentStatus,
  RemoveCliWorktreeInput,
  RemoveCliWorktreeResult,
  ResumeCliAgentInput,
  SendCliAgentMessageResult,
  StartCliAgentInput,
  StopCliAgentOptions,
  StopCliAgentResult,
  StoredEvent,
} from './cliAgents'
import type {
  BotTemplateAssignmentItem,
  BotTemplateOverrideInput,
  BotTemplateReferenceInfo,
  BotTemplateSummary,
  DeleteBotTemplateOptions,
  DeleteBotTemplateResult,
  SaveBotTemplateInput,
} from './botTemplates'
import type {
  BotCliAgentTemplateAssignmentItem,
  BotCliAgentTemplateOverrideInput,
  CliAgentTemplateProvenance,
  CliAgentTemplateReferenceInfo,
  CliAgentTemplateSummary,
  DeleteCliAgentTemplateOptions,
  DeleteCliAgentTemplateResult,
  SaveCliAgentTemplateInput,
} from './cliAgentTemplates'
import type {
  AgentApproval,
  AgentAttachment,
  AgentModelInfo,
  AgentSessionInfo,
  AgentSessionListInfo,
  AgentSessionSummary,
} from './agentChat'
import type {
  BotAiExchangeDetail,
  BotAiExchangeSummary,
} from './botAiExchanges'
import type {
  BotAttachmentRecord,
  BotAttachmentsListResult,
  BotTeamDetail,
  BotTeamQueryOptions,
  BotCompactionResult,
  BotDetail,
  BotGroup,
  BotKnowledgeItem,
  BotKnowledgeListOptions,
  BotListInfo,
  BotMemoryTagItem,
  BotMessagePin,
  BotMessageSearchHit,
  BotMessageSearchQuery,
  BotPromptOptions,
  BotRuleItem,
  BotSummary,
  BotToolOutputDetail,
  BotTranscriptAroundOptions,
  BotTranscriptPageOptions,
  BotTranscriptPageResult,
  BotNewConversationResult,
  CliBotTerminalSnapshot,
  CreateBotInput,
  ProfileSkillAttachmentRecord,
  SaveBotAttachmentThumbnailInput,
  SaveBotMemoryInput,
  SaveBotMemoryResult,
  SaveBotSkillInput,
  SetBotAvatarImageInput,
  UpdateBotInput,
} from './bots'
import type { IssueState, PullRequestState } from './github'
import type { GitLabQuery } from './gitlab'
import type { AzureIssueQuery, AzurePullRequestQuery } from './azure'
import type { ActivityEntry, ActivityScope } from './activity'
import type {
  DatabaseAddColumnInput,
  DatabaseApplyEditsRequest,
  DatabaseApplyEditsResult,
  DatabaseConnectionConfig,
  DatabaseConnectionInput,
  DatabaseConnectionState,
  DatabaseCreateIndexInput,
  DatabaseCreateTableInput,
  DatabaseDriverInfo,
  DatabaseDropObjectInput,
  DatabaseExportRequest,
  DatabaseHistoryEntry,
  DatabaseInfo,
  DatabaseMaintenanceActionId,
  DatabaseMaintenanceResult,
  DatabaseQueryResult,
  DatabaseRenameTableInput,
  DatabaseSavedQuery,
  DatabaseSchemaInfo,
  DatabaseStatementResult,
  DatabaseTableDataRequest,
  DatabaseTableDataResult,
  DatabaseTableStructure,
  DatabaseTestResult,
  DiscoveredDatabaseFile,
} from './database'
import type {
  AppNotification,
  DatabaseAlert,
  RecordAppNotificationInput,
  SystemNotificationInput,
} from './notifications'
import type { BotsWindowPresenceUpdate, OpenBotsWindowOptions, PrimaryWindowNavigationTarget, WindowRole } from './botsWindow'
import type { SettingsPatch } from './settings'
import type { Profile, ProfileInput, ProfileList, ProfilePatch } from './profiles'
import type { PromptLibrary, PromptListResult, PromptSaveInput, PromptSaveResult } from './prompts'
import type {
  SecretMutationResult,
  SecretReference,
  SecretReplaceValueInput,
  SecretSetInput,
  SecretsListResult,
  SecretUpdateDescriptionInput,
} from './secrets'
import type {
  McpListResult,
  McpSaveServerInput,
  McpServerRecord,
  McpSignInResult,
  McpSignOutResult,
  McpTestConnectionResult,
} from './mcp'
import type { QueuesApi } from './queues'
import type { JobsApi } from './jobs'
import type { WorkflowsApi } from './workflows'

export interface OpenTerminalOptions {
  /** Shell command to execute once the terminal opens in `repoPath` (e.g. starting an AI coding agent). */
  command?: string
  /** Extra environment variables exposed to the command. */
  env?: Record<string, string>
}

export interface AppApi {
  getInfo(): Promise<AppInfo>
  /** Re-probe the configured Git executable (refreshing PATH) and broadcast `git:status`. */
  recheckGit(): Promise<GitStatus>
  /** Read a UTF-8 text file from disk; `binary` when it holds NUL bytes. Null when it cannot be read. */
  /** `encoding` reads the file as that encoding, where the one detected is not the one wanted. */
  readTextFile(path: string, options?: { maxBytes?: number; encoding?: TextEncoding }): Promise<FileContent | null>
  /** The links the system handed over before the interface listened; from then on they are sent as events. */
  takeLinks(): Promise<RepoLink[]>
  /** The repositories opened before that are reached at an address. */
  findReposByUrl(url: string): Promise<string[]>
  /** The activity log so far: the application's own entries, or one repository's. The oldest first. */
  activityLog(scope: ActivityScope, repoPath?: string): Promise<ActivityEntry[]>
  /** Repository paths that currently have recorded entries in the activity log. */
  activityRepositories(): Promise<string[]>
  clearActivity(scope: ActivityScope, repoPath?: string): Promise<void>
  /** Cached database migration, auto-restore, and degraded-mode alerts recorded since launch. */
  listDatabaseAlerts(): Promise<DatabaseAlert[]>
  /** An image file as a data URL, to show next to text. Null when it is missing, is not an image, or is too large. */
  readImage(path: string): Promise<string | null>
  /** Write a text file as UTF-8, creating it and its folder if they do not exist. */
  /** Written in the encoding given, and as UTF-8 without one. */
  writeTextFile(path: string, content: string, encoding?: TextEncoding): Promise<void>
  /** Format an in-memory file buffer using the resolved formatter for its path, rooted at `repoPath`. Never writes to disk. */
  formatDocument(repoPath: string, filePath: string, content: string): Promise<FormatDocumentResult>
  /** Delete a file. A tracked file then shows as deleted; an untracked one is simply gone. */
  deleteFile(path: string): Promise<void>
  /** Every file and folder of the current working tree (excluding `.git`), sorted with POSIX separators. Ignored and symlinked directories are marked `lazy` and not eagerly traversed. */
  listWorktreeEntries(repoPath: string): Promise<WorktreeEntry[]>
  /** Immediate children of a directory inside the working tree (for lazy expansion of ignored or symlinked directories). */
  listWorktreeDirectory(repoPath: string, relativePath: string, options?: { ignored?: boolean }): Promise<WorktreeEntry[]>
  /** Create a folder (and any missing parents) inside the working tree. */
  createDirectory(repoPath: string, relativePath: string): Promise<void>
  /** Rename or move a file or folder inside the working tree, or across repositories when `destRepoPath` is provided. */
  renamePath(repoPath: string, fromPath: string, toPath: string, destRepoPath?: string): Promise<void>
  /** Copy a file or folder inside the working tree (or across repositories when `destRepoPath` is provided), returning the created relative path. */
  copyPath(repoPath: string, fromPath: string, toPath: string, destRepoPath?: string): Promise<string>
  /** Delete a file or folder (recursively) inside the working tree. */
  deletePath(repoPath: string, relativePath: string): Promise<void>
  /** Repository paths requested at launch, by command line argument or `OPENGIT_OPEN_PATH`. */
  getLaunchPaths(): Promise<string[]>
  pickDirectory(options?: { title?: string; defaultPath?: string }): Promise<string | null>
  pickFile(options?: { title?: string; defaultPath?: string; filters?: { name: string; extensions: string[] }[] }): Promise<string | null>
  /** Open a save dialog; returns the chosen path or null. */
  pickSavePath(options: { title?: string; defaultPath?: string }): Promise<string | null>
  showItemInFolder(fullPath: string): Promise<void>
  /** Open a file or folder with the system default application. */
  openPath(fullPath: string): Promise<void>
  openExternal(url: string): Promise<void>
  /** Open a terminal emulator in `repoPath`, optionally running `options.command`. */
  openTerminal(repoPath: string, terminalId?: string, options?: OpenTerminalOptions): Promise<void>
  /** Open the repository, or a file in it, in an editor. */
  openInEditor(repoPath: string, filePath?: string, editorId?: string): Promise<void>
  listTerminals(): Promise<TerminalInfo[]>
  listEditors(): Promise<EditorInfo[]>
  /** The coding agents opengit can start, and whether each is installed. */
  listAgents(): Promise<AgentInfo[]>
  /** The agents' plugins: which opengit has, and which are in the agents' settings. */
  agentPlugins(): Promise<AgentPluginInfo[]>
  /** Add opengit's hook to an agent's own settings, beside the user's hooks. */
  installAgentPlugin(id: string): Promise<void>
  /** Take opengit's hook out of an agent's settings, leaving the rest as it was. */
  uninstallAgentPlugin(id: string): Promise<void>
  /** Resolve canonical paths for `cwd` and pre-trust the workspace for agents that lack a CLI trust flag. */
  trustAgentWorkspace(agentId: string, cwd: string): Promise<{ paths: string[] }>
  getSettings(): Promise<AppSettings>
  /** Apply a partial update; the nested `graph` and `ai` groups may be partial too. */
  updateSettings(patch: SettingsPatch): Promise<AppSettings>
  getRecentRepos(): Promise<RecentRepo[]>
  addRecentRepo(repoPath: string): Promise<void>
  removeRecentRepo(repoPath: string): Promise<void>
  /** The repositories open in tabs when the app last ran, and which tab was selected; null before any were written down. */
  getOpenTabs(): Promise<OpenTabs | null>
  /** Write down the repositories open in tabs and which tab is selected, for the next launch to restore. */
  setOpenTabs(tabs: OpenTabs): Promise<void>
  /** Agent sessions remembered from earlier runs so they can be resumed on demand. */
  getSavedAgentSessions(): Promise<SavedAgentSession[]>
  /** Write down the resumable agent sessions for the next launch. */
  setSavedAgentSessions(sessions: SavedAgentSession[]): Promise<void>
  /** The favorite repositories, the one added last first. */
  getFavorites(): Promise<RecentRepo[]>
  /** Add a repository to the favorites, or take it out. Resolves with the favorites. */
  setFavorite(repo: RecentRepo, favorite: boolean): Promise<RecentRepo[]>
  getWorkspaces(): Promise<Workspace[]>
  saveWorkspace(workspace: Workspace): Promise<void>
  deleteWorkspace(id: string): Promise<void>
  /** Read all profile-scoped pinned refs and pinned worktrees keyed by normalized repository common dir. */
  getRepoPins(): Promise<RepoPinsStoreData>
  /** Read ordered pinned full ref names for `repoKey`. */
  getPinnedRefs(repoKey: string): Promise<string[]>
  /** Persist ordered pinned full ref names for `repoKey` and broadcast updates to open windows. */
  setPinnedRefs(repoKey: string, refs: string[]): Promise<string[]>
  /** Read ordered pinned worktree paths for `repoKey`. */
  getPinnedWorktrees(repoKey: string): Promise<string[]>
  /** Persist ordered pinned worktree paths for `repoKey` and broadcast updates to open windows. */
  setPinnedWorktrees(repoKey: string, worktrees: string[]): Promise<string[]>
  /** One-time migration helper merging legacy renderer localStorage pins into the main store without losing existing order. */
  migrateRepoPins(incoming: Partial<RepoPinsStoreData>): Promise<RepoPinsStoreData>
  /** The profiles, and which one the app runs in. */
  listProfiles(): Promise<ProfileList>
  /** Make a profile. It starts with nothing open and no repositories of its own. */
  createProfile(input: ProfileInput): Promise<Profile>
  updateProfile(id: string, patch: ProfilePatch): Promise<Profile>
  /** Remove a profile and everything it kept: not the one the app runs in, and never the default one. */
  deleteProfile(id: string): Promise<void>
  /** Restart the app in another profile. The app quits, so nothing comes back from the call. */
  switchProfile(id: string): Promise<void>
  /** Start another copy of the app in a profile, beside this one; where one runs in it already, that one comes to the front. */
  openProfileWindow(id: string): Promise<void>
  /** Post an operating system notification. */
  showNotification(input: SystemNotificationInput): Promise<void>
  /** Open or focus the singleton dedicated Bots window for this profile, optionally selecting a bot/sub-view. */
  openBotsWindow(options?: OpenBotsWindowOptions): Promise<void>
  /** Focus or recreate the primary application window, wait for readiness, and navigate to the requested view. */
  navigatePrimaryWindow(target: PrimaryWindowNavigationTarget): Promise<void>
  /** Report active Bots window selection and visibility state to the main process for notification suppression. */
  reportBotsWindowState(state: BotsWindowPresenceUpdate): Promise<void>
  /** Signal to the main process that a window role's renderer has mounted and is ready for routed commands. */
  markWindowReady(role: WindowRole): Promise<void>
  /** Close the window that invoked this IPC call. */
  closeCurrentWindow(): Promise<void>
  /** Current auto-update state (including app-wide `autoUpdate` and `receiveReleaseCandidates` preferences) without hitting the network. */
  getUpdateState(): Promise<UpdateState>
  /** Persist the app-wide automatic download setting; starts downloading immediately if an update is already available. */
  setAutoUpdate(enabled: boolean): Promise<UpdateState>
  /** Persist the app-wide release-candidate opt-in setting; checks for updates when enabled and clears pending prereleases when disabled. */
  setReceiveReleaseCandidates(enabled: boolean): Promise<UpdateState>
  /** Trigger a user-initiated update check; state transitions broadcast via `update:state`. */
  checkForUpdates(): Promise<UpdateState>
  /** Download an available update; resolves when downloaded or failed. */
  downloadUpdate(): Promise<UpdateState>
  /** Apply a downloaded update (`quitAndInstall`) or open the GitHub Releases page in manual-only mode. */
  installUpdate(): Promise<void>
  /** Confirm that the newly launched app booted cleanly so any pending update rollback backup can be cleared. */
  confirmUpdateStartup(): Promise<void>
  /** Report a fatal startup error during renderer bootstrap so a pending update can roll back immediately. */
  reportStartupFailure(reason: string): Promise<void>
  /** Read plain text from the OS clipboard. */
  readClipboardText(): Promise<string>
  /** Write plain text to the OS clipboard. */
  writeClipboardText(text: string): Promise<void>
  /** Replace the misspelled word under the active selection in the focused text field. */
  replaceMisspelling(word: string): Promise<void>
  /** Add a word to the spellchecker's custom dictionary. */
  addWordToDictionary(word: string): Promise<boolean>
  /** Run a native editing command in the calling window's focused text field. */
  editCommand(command: TextEditCommand): Promise<void>
}

export interface RepoApi {
  /** Describe the repository at or above `dir`; null when there is none. */
  inspect(dir: string): Promise<RepoInfo | null>
  /** Resolve the canonical Git common directory for each path (null when not a repository). */
  commonDirs(dirs: readonly string[]): Promise<Record<string, string | null>>
  /** Emit `repo:changed` while the repository changes on disk. */
  watch(repoPath: string): Promise<void>
  unwatch(repoPath: string): Promise<void>
  init(dir: string, options?: { initialBranch?: string }): Promise<RepoInfo>
  clone(url: string, dir: string, options?: { branch?: string; recursive?: boolean }): Promise<RepoInfo>
  /** Remote refs of a URL, used to list the branches a clone can check out. */
  lsRemote(url: string, options?: { heads?: boolean }): Promise<{ ref: string; sha: Sha }[]>
}

export interface CheckoutsOptions {
  /** Bypass any short-lived main-process cache and run a fresh scan once any in-flight scan for the same generation settles. */
  force?: boolean
}

export interface GitApi {
  status(repoPath: string): Promise<WorkingTreeStatus>
  refs(repoPath: string): Promise<Ref[]>
  head(repoPath: string): Promise<Head>
  branches(repoPath: string): Promise<Branch[]>
  tags(repoPath: string): Promise<Tag[]>
  remotes(repoPath: string): Promise<Remote[]>
  stashes(repoPath: string): Promise<Stash[]>
  submodules(repoPath: string): Promise<Submodule[]>
  /** Add a repository as a submodule at a path: .gitmodules, the clone and the staged entry. */
  addSubmodule(repoPath: string, url: string, submodulePath: string): Promise<void>
  worktrees(repoPath: string): Promise<Worktree[]>
  /** The repository's checkouts, its own and its linked worktrees, with what is going on in each. */
  checkouts(repoPath: string, options?: CheckoutsOptions): Promise<CheckoutSummary[]>
  log(repoPath: string, options?: LogOptions): Promise<Commit[]>
  commit(repoPath: string, sha: string): Promise<Commit | null>
  revParse(repoPath: string, rev: string): Promise<string | null>
  /** One commit as a patch file, as `git format-patch` writes it. */
  formatPatch(repoPath: string, rev: string): Promise<string>
  revRange(repoPath: string, range: string, options?: { noMerges?: boolean }): Promise<string[]>
  isAncestor(repoPath: string, ancestor: string, descendant: string): Promise<boolean>
  mergeBase(repoPath: string, a: string, b: string): Promise<string | null>
  compareBranches(repoPath: string, base: string, compare: string, options?: CompareBranchesOptions): Promise<BranchComparison>
  searchCommits(repoPath: string, query: CommitSearchQuery): Promise<Commit[]>
  searchCode(repoPath: string, options: TextSearchOptions): Promise<TextSearchMatch[]>
  /** Every file of the working tree, tracked or untracked and not ignored; or every file in `rev`'s tree when given. */
  listFiles(repoPath: string, rev?: string): Promise<string[]>
  /** The diff tools git can start, with those set up in this repository's config. */
  diffTools(repoPath?: string): Promise<DiffToolInfo[]>
  /** Open a file in the external diff tool, or a conflicted one in the merge tool; resolves once it has started. */
  openDiffTool(repoPath: string, request: DiffToolRequest): Promise<void>
  /** The merge, rebase, cherry-pick or revert in progress, or null. */
  operation(repoPath: string): Promise<InProgressOperation | null>

  diffWorkingTree(repoPath: string, kind: DiffKind, filter?: DiffFilter): Promise<FileDiff[]>
  workingTreePatch(repoPath: string, kind: DiffKind, paths: string[]): Promise<string>
  diffCommit(repoPath: string, sha: string, options?: CommitDiffOptions): Promise<FileDiff[]>
  diffBetween(repoPath: string, from: string, to: string, filter?: DiffFilter): Promise<FileDiff[]>
  /** The working tree compared with a commit; untracked files are left out. */
  diffAgainstWorkingTree(repoPath: string, rev: string, filter?: DiffFilter): Promise<FileDiff[]>
  /** An untracked file as an addition: git leaves untracked files out of every diff. */
  diffUntracked(repoPath: string, path: string, options?: { maxBytes?: number }): Promise<FileDiff[]>
  fileContent(repoPath: string, rev: string, path: string, options?: { maxBytes?: number }): Promise<FileContent | null>
  /** Content of a blob by id (or `rev:path`); null when it does not exist. */
  blobContent(repoPath: string, blob: string, options?: { maxBytes?: number }): Promise<FileContent | null>
  /** A blob (by id or `rev:path`) as a data URL, for image diffs. Null when it does not exist. */
  imageDataUrl(repoPath: string, blob: string): Promise<string | null>
  blame(repoPath: string, path: string, options?: { rev?: string; maxLines?: number }): Promise<BlameLine[]>
  fileHistory(repoPath: string, path: string, options?: { rev?: string; limit?: number }): Promise<Commit[]>

  stage(repoPath: string, paths: string[]): Promise<void>
  stageAll(repoPath: string, options?: { includeUntracked?: boolean }): Promise<void>
  unstage(repoPath: string, paths: string[]): Promise<void>
  unstageAll(repoPath: string): Promise<void>
  discard(repoPath: string, paths: string[], options?: { includeStaged?: boolean }): Promise<void>
  discardAll(repoPath: string, options?: { includeStaged?: boolean }): Promise<void>
  /** Files in the index that the ignore rule for `file` covers. */
  ignoreTracked(repoPath: string, file: string, scope: IgnoreScope): Promise<string[]>
  /** Add a rule for each file to the `.gitignore` at the root; with `untrack`, remove the files it covers from the index. */
  ignore(repoPath: string, files: string[], scope: IgnoreScope, options?: { untrack?: boolean }): Promise<string[]>
  applyPatch(repoPath: string, patch: string, options?: { cached?: boolean; reverse?: boolean; check?: boolean }): Promise<boolean>

  commitChanges(repoPath: string, options: CommitOptions): Promise<string>
  identity(repoPath: string): Promise<Identity | null>
  /** Check whether HEAD is eligible for smart-amend defaulting (single-parent, current author, unpushed). */
  checkSmartAmend(repoPath: string): Promise<SmartAmendInfo>
  /** Scan added and changed lines in the working tree for TODO comments. */
  scanWorkingTreeTodos(repoPath: string, options?: TodoScanOptions): Promise<TodoScanResult>

  createBranch(repoPath: string, name: string, options?: { sha?: string; checkout?: boolean; track?: string }): Promise<Branch>
  renameBranch(repoPath: string, oldName: string, newName: string): Promise<void>
  deleteBranch(repoPath: string, name: string, options?: { force?: boolean; remote?: string }): Promise<void>
  checkout(repoPath: string, options: CheckoutOptions): Promise<CheckoutResult>
  setUpstream(repoPath: string, branch: string, upstream: string | null): Promise<void>
  moveBranch(repoPath: string, name: string, target: string, mode: 'soft' | 'mixed' | 'hard'): Promise<void>
  canFastForward(repoPath: string, branch: string, to: string): Promise<boolean>
  fastForward(repoPath: string, branch: string, to: string): Promise<boolean>
  defaultBranch(repoPath: string, remote: string): Promise<string | null>
  defaultBranchOverride(repoPath: string): Promise<string | null>
  setDefaultBranchOverride(repoPath: string, branch: string | null): Promise<void>
  branchBase(repoPath: string, branch: string): Promise<string | null>
  findMergedBranches(repoPath: string, target: string, options?: FindMergedBranchesOptions): Promise<MergedBranchesResult>

  merge(repoPath: string, options: MergeOptions): Promise<MergeOutcome>
  previewMerge(repoPath: string, ref: string): Promise<{ clean: boolean; conflicted: string[] }>
  checkTargetConflicts(repoPath: string, targetOrOptions?: string | TargetConflictCheckOptions): Promise<TargetConflictCheck | null>
  detectOverlaps(repoPath: string): Promise<OverlapReport>
  interactiveRebase(repoPath: string, options: InteractiveRebaseOptions): Promise<OperationOutcome>
  cherryPick(repoPath: string, shas: string[], options?: CherryPickOptions): Promise<OperationOutcome>
  revert(repoPath: string, shas: string[], options?: RevertOptions): Promise<OperationOutcome>
  reset(repoPath: string, target: string, mode: 'soft' | 'mixed' | 'hard' | 'keep' | 'merge'): Promise<void>
  abortOperation(repoPath: string): Promise<void>
  continueOperation(repoPath: string): Promise<OperationOutcome>
  skipCommit(repoPath: string): Promise<void>

  /** Options are the engine's, without `onProgress`: a callback cannot cross IPC. Progress comes as events. */
  fetch(repoPath: string, options?: Omit<FetchOptions, 'onProgress'> & { automatic?: boolean }): Promise<void>
  pull(repoPath: string, options?: Omit<PullOptions, 'onProgress'>): Promise<OperationOutcome>
  push(repoPath: string, options?: Omit<PushOptions, 'onProgress'>): Promise<void>
  addRemote(repoPath: string, name: string, url: string): Promise<void>
  removeRemote(repoPath: string, name: string): Promise<void>
  setRemoteUrl(repoPath: string, name: string, url: string, kind?: 'fetch' | 'push'): Promise<void>

  stashPush(repoPath: string, options?: { message?: string; includeUntracked?: boolean; paths?: string[] }): Promise<Stash | null>
  stashApply(repoPath: string, index: number, options?: { restoreIndex?: boolean }): Promise<OperationOutcome>
  stashPop(repoPath: string, index: number, options?: { restoreIndex?: boolean }): Promise<OperationOutcome>
  stashDrop(repoPath: string, index: number): Promise<void>
  stashEditMessage(repoPath: string, index: number, message: string): Promise<Stash>
  stashShow(repoPath: string, index: number): Promise<FileDiff[]>

  createTag(repoPath: string, options: { name: string; sha?: string; message?: string; sign?: boolean; force?: boolean }): Promise<Tag>
  /** Delete the local tag, and when `options.remote` is given, delete it on that remote first. */
  deleteTag(repoPath: string, name: string, options?: { remote?: string }): Promise<void>
  pushTags(repoPath: string, names: string[], options?: { remote?: string }): Promise<void>

  addWorktree(repoPath: string, options: AddWorktreeOptions): Promise<Worktree>
  removeWorktree(repoPath: string, path: string, options?: { force?: boolean }): Promise<void>
  pruneWorktrees(repoPath: string): Promise<void>
  /** True when the worktree at `path` has no uncommitted or untracked changes (`git status --porcelain`). */
  isWorktreeClean(repoPath: string, path: string): Promise<boolean>
  /** Lock a worktree against pruning and removal, or unlock it. */
  setWorktreeLocked(repoPath: string, path: string, locked: boolean): Promise<void>

  getConfig(repoPath: string, key: string): Promise<string | null>
  setConfig(repoPath: string, key: string, value: string | null, options?: { scope?: ConfigScope }): Promise<void>
  listConfig(repoPath: string, options?: { scope?: ConfigScope }): Promise<ConfigEntry[]>

  mergeStages(repoPath: string, path: string): Promise<MergeStages>
  resolveConflict(repoPath: string, path: string, content: string): Promise<void>
  takeConflictSide(repoPath: string, path: string, side: 'ours' | 'theirs' | 'base'): Promise<void>
  deleteConflictedFile(repoPath: string, path: string): Promise<void>
  rerereStatus(repoPath: string): Promise<RerereStatus>
  forgetRerere(repoPath: string, path: string): Promise<void>

  listHooks(repoPath: string): Promise<HookInfo[]>
  setHookEnabled(repoPath: string, name: string, enabled: boolean): Promise<void>
  saveHook(repoPath: string, name: string, content: string): Promise<void>

  lfsInstalled(): Promise<boolean>
  isLfsRepo(repoPath: string): Promise<boolean>
  installLfs(repoPath: string): Promise<void>
  lfsFetch(repoPath: string): Promise<void>
  lfsPull(repoPath: string): Promise<void>
  lfsPush(repoPath: string): Promise<void>

  /** How the repository is told to sign commits and tags, as git resolves it. */
  signingConfig(repoPath: string): Promise<SigningConfig>
  /** Change it for the repository. A field left out is kept, and one set to nothing is taken out. */
  setSigningConfig(repoPath: string, patch: Partial<SigningConfig>): Promise<void>
  /** The GPG keys on this computer that commits could be signed with. */
  secretKeys(repoPath: string): Promise<SigningKey[]>
  /** Generate a GPG key, without a passphrase. Resolves with its id. */
  generateSecretKey(repoPath: string, who: { name: string; email: string }): Promise<string>
  /** A GPG public key, to upload to a hosting service. */
  exportPublicKey(repoPath: string, keyId: string): Promise<string>
  /** Whether a commit is signed, and if it is, whether its signature holds. */
  commitSignature(repoPath: string, sha: string): Promise<CommitSignature>

  /** Gitflow's configuration for the repository; null until Gitflow is initialised in it. */
  gitflowConfig(repoPath: string): Promise<GitflowConfig | null>
  /** Record the configuration, and create develop where there is none. */
  initGitflow(repoPath: string, config: GitflowConfig): Promise<void>
  /** Create a Gitflow branch of a kind at the tip of the branch its kind starts from. Resolves with its name. */
  startGitflowBranch(repoPath: string, kind: GitflowKind, name: string): Promise<string>
  /** Bring a Gitflow branch's work where it belongs. Stops, and says so, on a conflict. */
  finishGitflowBranch(repoPath: string, branch: string, options?: FinishGitflowOptions): Promise<GitflowOutcome>

  /** Remember where every ref points, so an operation can be undone. */
  snapshot(repoPath: string): Promise<RefSnapshot>
  restoreRefs(repoPath: string, snapshot: RefSnapshot, options?: { restoreHead?: boolean }): Promise<void>
  /** Capture tracked changes before discarding them; null when nothing is modified. */
  backupWorktree(repoPath: string): Promise<string | null>
  restoreWorktree(repoPath: string, sha: string, options?: { mode?: 'all' | 'worktree'; paths?: string[] }): Promise<void>
  /** The index as a tree object, for putting it back later; null while there are conflicts. */
  indexTree(repoPath: string): Promise<string | null>
  /** Replace the index with a tree's content, leaving the working tree untouched. */
  restoreIndex(repoPath: string, tree: string): Promise<void>
  /** Check out a submodule's recorded commit, fetching it first when needed. */
  submoduleUpdate(repoPath: string, path: string): Promise<void>
  /** Put a dropped stash entry back on top of the stash list. */
  storeStash(repoPath: string, sha: string, message: string): Promise<void>

  /** Public keys in the user's `.ssh` folder. */
  sshKeys(): Promise<SshKey[]>
  /** Generate an SSH key pair in the user's `.ssh` folder. Fails when the key already exists. */
  generateSshKey(options: { name: string; comment: string; passphrase?: string; bits?: number }): Promise<SshKey>
}

export interface GitHubApi {
  /** The hosts `gh` is signed in to: github.com always, and any GitHub Enterprise Server, with the account in use on each. */
  hosts(): Promise<GitHubHost[]>
  connection(repoPath: string): Promise<GitHubConnection>
  /** `filter` is the panel's filter, in GitHub's search syntax; see `pullRequestQuery`. */
  listPullRequests(repoPath: string, state: PullRequestState, filter?: string): Promise<PullRequest[]>
  /** Pull requests across every given repository, for the Launchpad. */
  listPullRequestsAcross(repoPaths: string[], state: 'open' | 'closed' | 'merged' | 'all'): Promise<PullRequest[]>
  /** The repository's issues. `query` is the panel's, see `issueQuery`; with `mine`, only those assigned to the signed-in user. */
  listIssues(repoPath: string, query: { state: IssueState; search: string; mine: boolean }): Promise<Issue[]>
  /** Recent runs of GitHub Actions workflows, for one branch when one is given. */
  listWorkflowRuns(repoPath: string, branch?: string): Promise<WorkflowRun[]>
  /** One workflow run with its actor, timing, jobs, and steps. */
  viewWorkflowRun(repoPath: string, runId: number): Promise<WorkflowRunDetails>
  /** Issues assigned to the signed-in user, across every given repository. */
  listIssuesAcross(repoPaths: string[]): Promise<Issue[]>
  /** An issue with its text: the body and the comments. */
  viewIssue(repoPath: string, number: number): Promise<IssueDetails>
  createIssue(repoPath: string, input: CreateIssueInput): Promise<IssueDetails>
  /** Labels and assignees available for new issues in the repository. */
  issueMetadata(repoPath: string): Promise<IssueEditOptions>
  /** Say something about an issue. Resolves with the issue as it stands afterwards. */
  commentOnIssue(repoPath: string, number: number, body: string): Promise<IssueDetails>
  /** Close an open issue, or reopen a closed one. Resolves with the issue as it stands afterwards. */
  setIssueState(repoPath: string, number: number, state: 'open' | 'closed'): Promise<IssueDetails>
  /** Update an issue's title, description, labels, or assignees. Resolves with the issue as it stands afterwards. */
  updateIssue(repoPath: string, number: number, input: UpdateIssueInput): Promise<IssueDetails>
  /** Permanently delete an issue. Verifies the issue first and returns its pre-delete snapshot. */
  deleteIssue(repoPath: string, number: number): Promise<IssueDetails>
  /** Available labels and assignees for editing an issue. */
  issueEditOptions(repoPath: string, number: number): Promise<IssueEditOptions>
  /** Saved issue filters scoped to the GitHub repository (shared across worktrees and profiles). */
  listIssueFilters(repoPath: string): Promise<GitHubIssueFilter[]>
  /** Create or update a saved GitHub issue filter for the repository. */
  saveIssueFilter(repoPath: string, input: GitHubIssueFilterInput): Promise<GitHubIssueFilter[]>
  /** Remove a saved GitHub issue filter from the repository. */
  deleteIssueFilter(repoPath: string, filterId: string): Promise<GitHubIssueFilter[]>
  /** Reorder saved GitHub issue filters for the repository. */
  reorderIssueFilters(repoPath: string, filterIds: string[]): Promise<GitHubIssueFilter[]>
  createPullRequest(repoPath: string, input: CreatePullRequestInput): Promise<PullRequest>
  /** Fork the repository on GitHub under the signed-in user's account; the fork becomes `origin`, the remote before it `upstream`. */
  forkRepository(repoPath: string): Promise<{ slug: string; url: string }>
  /** The repositories the signed-in user owns, collaborates on or reaches through an organisation on `host`, most recently pushed first; for cloning. */
  listRepositories(host: string): Promise<GitHubRepository[]>
  /** The forks of the repository's GitHub repository, newest first; for adding one as a remote. */
  listForks(repoPath: string): Promise<GitHubRepository[]>
  /** Who a repository can be made under on `host`: the signed-in user first, then their organisations. */
  listOwners(host: string): Promise<GitHubOwner[]>
  /** Make a repository on GitHub, empty, under `owner`. */
  createRepository(input: { host: string; owner: string; name: string; description: string; private: boolean }): Promise<GitHubRepository>
  /** Add a public SSH key to the signed-in user's account on `host`. Takes one object, so that the key is never the detail of the activity log. */
  addSshKey(input: { host: string; title: string; key: string }): Promise<void>

  /** One pull request with its conversation, reviews, checks and the merge methods the repository allows. */
  viewPullRequest(repoPath: string, number: number): Promise<PullRequestDetails>
  /** Say something about a pull request. Resolves with it as it stands afterwards. */
  commentOnPullRequest(repoPath: string, number: number, body: string): Promise<PullRequestDetails>
  /** Approve a pull request, ask for changes, or review it with a comment alone. */
  reviewPullRequest(repoPath: string, number: number, input: { event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'; body: string }): Promise<PullRequestDetails>
  mergePullRequest(repoPath: string, number: number, input: { method: MergeMethod }): Promise<PullRequestDetails>
  /** Close an open pull request, or reopen a closed one. */
  setPullRequestState(repoPath: string, number: number, state: 'open' | 'closed'): Promise<PullRequestDetails>
  /** Mark an open draft pull request as ready for review. Resolves with it as it stands afterwards. */
  markPullRequestReadyForReview(repoPath: string, number: number): Promise<PullRequestDetails>
  /** The repository's pull request template, from its working tree; empty when it has none. */
  pullRequestTemplate(repoPath: string): Promise<string>
  /**
   * The GitHub avatars of commit authors, by email: each looked up through one of
   * their commits on the repository's GitHub repository. Authors GitHub does not
   * know are left out.
   */
  avatars(repoPath: string, authors: { email: string; sha: string }[]): Promise<Record<string, string>>

  /** The accounts signed in to in Preferences. Where a host has none, `gh` is used for it, when it is signed in there. */
  accounts(): Promise<GitHubAccounts>
  /**
   * Sign in with a token the user pasted: a personal access token, which GitHub Enterprise Server needs.
   * Checked with GitHub before it is kept. Takes one object, so that the token is never the detail of the activity log.
   */
  signInWithToken(input: { host: string; token: string }): Promise<GitHubAccount>
  /** Start signing in to github.com through the browser: the code to enter at GitHub's address. */
  startDeviceSignIn(): Promise<GitHubDeviceSignIn>
  /** Wait until the user has approved the code in the browser, then keep the token. Rejects when it is denied, expires or is cancelled. */
  finishDeviceSignIn(): Promise<GitHubAccount>
  /** Stop waiting for the sign-in under way. */
  cancelDeviceSignIn(): Promise<void>
  /** Forget the token for `host`. The token stays valid on GitHub until it is revoked there. */
  signOut(host: string): Promise<void>
}

/** GitLab through the user's own `glab` CLI; opengit never handles a token there either. */
export interface GitLabApi {
  /** Whether the repository is on GitLab and `glab` can be used for it: `slug` is the repository's full address, as `glab` names it. */
  connection(repoPath: string): Promise<ForgeConnection>
  /** The repository's merge requests: those of `query.state`, narrowed by the rest of it. */
  listMergeRequests(repoPath: string, query: GitLabQuery): Promise<PullRequest[]>
  /** Open a merge request from one branch into another. */
  createMergeRequest(repoPath: string, input: CreatePullRequestInput): Promise<PullRequest>
  listIssues(repoPath: string, query: GitLabQuery): Promise<Issue[]>
  /** An issue with its text: the description and the comments. */
  viewIssue(repoPath: string, number: number): Promise<IssueDetails>
  createIssue(repoPath: string, input: CreateIssueInput): Promise<IssueDetails>
  commentOnIssue(repoPath: string, number: number, body: string): Promise<IssueDetails>
  /** Close an open issue, or reopen a closed one. */
  setIssueState(repoPath: string, number: number, state: 'opened' | 'closed'): Promise<IssueDetails>
  /** Update an issue's title, description, labels, or assignees. */
  updateIssue(repoPath: string, number: number, input: UpdateIssueInput): Promise<IssueDetails>
  /** Permanently delete an issue. Verifies the issue first and returns its pre-delete snapshot. */
  deleteIssue(repoPath: string, number: number): Promise<IssueDetails>
  /** Available labels and assignees for editing an issue. */
  issueEditOptions(repoPath: string, number: number): Promise<IssueEditOptions>
  /** The open merge requests of several repositories, each asked of on its own; for the Launchpad. */
  listMergeRequestsAcross(repoPaths: string[]): Promise<PullRequest[]>
  /** The open issues assigned to the signed-in user across several repositories. */
  listIssuesAcross(repoPaths: string[]): Promise<Issue[]>
}

/** Azure DevOps through a signed-in account in Preferences (direct REST API), or else the user's own `az` CLI. */
export interface AzureApi {
  /** Whether the repository is on Azure DevOps and signed in (in Preferences or via `az`): `slug` names where it is. */
  connection(repoPath: string): Promise<ForgeConnection>
  /** The repository's pull requests, narrowed as its web list is. */
  listPullRequests(repoPath: string, query: AzurePullRequestQuery): Promise<PullRequest[]>
  /** Open a pull request from one branch into another. */
  createPullRequest(repoPath: string, input: CreatePullRequestInput): Promise<PullRequest>
  /** The project's work items as issues: the open ones, or those a filter asks for in WIQL; only the signed-in user's when asked. */
  listIssues(repoPath: string, query: AzureIssueQuery): Promise<Issue[]>
  /** A work item with its text: the description and the comments. */
  viewIssue(repoPath: string, number: number): Promise<IssueDetails>
  /** A new work item, of the Task type every process of Azure Boards has. */
  createIssue(repoPath: string, input: CreateIssueInput): Promise<IssueDetails>
  commentOnIssue(repoPath: string, number: number, body: string): Promise<IssueDetails>
  /** Move a work item to one of the other states its type allows. */
  moveWorkItem(repoPath: string, number: number, state: string): Promise<IssueDetails>
  /** Update a work item's title, description, tags, or assignee. */
  updateIssue(repoPath: string, number: number, input: UpdateIssueInput): Promise<IssueDetails>
  /** Delete a work item (moves it to the recycle bin). Verifies the work item first and returns its pre-delete snapshot. */
  deleteIssue(repoPath: string, number: number): Promise<IssueDetails>
  /** Available tags and assignee options for editing a work item. */
  issueEditOptions(repoPath: string, number: number): Promise<IssueEditOptions>
  /** The active pull requests of several repositories, each asked of on its own; for the Launchpad. */
  listPullRequestsAcross(repoPaths: string[]): Promise<PullRequest[]>
  /** The work items assigned to the signed-in user across several repositories. */
  listIssuesAcross(repoPaths: string[]): Promise<Issue[]>

  /** The accounts signed in to in Preferences. Where an organization has none, `az` is used for it. */
  accounts(): Promise<AzureAccounts>
  /** Organizations reachable through the signed-in accounts, for listing repositories to clone. */
  organizations(): Promise<AzureOrganization[]>
  /** Git repositories across all projects in `organization`, for cloning. */
  listRepositories(organization: string): Promise<GitHubRepository[]>
  /**
   * Sign in with a personal access token for an organization.
   * Checked with Azure DevOps before it is kept. Takes one object, so that the token is never the detail of the activity log.
   */
  signInWithToken(input: { organization: string; token: string }): Promise<AzureAccount>
  /** Start signing in with Microsoft through the browser: the code to enter at Microsoft's address. */
  startDeviceSignIn(): Promise<AzureDeviceSignIn>
  /** Wait until the user has approved the code in the browser, then keep the token. */
  finishDeviceSignIn(): Promise<AzureAccount>
  /** Stop waiting for the sign-in under way. */
  cancelDeviceSignIn(): Promise<void>
  /** Forget the account identified by `id`. */
  signOut(id: string): Promise<void>
}

/** Bitbucket Cloud through its REST API, with the API token git keeps for pushing to it; opengit keeps nothing itself. */
export interface BitbucketApi {
  /** Whether the repository is on Bitbucket and a token for it is to be had: `slug` names where it is. */
  connection(repoPath: string): Promise<ForgeConnection>
  /** The repository's pull requests, narrowed by a filter in the API's own query language. */
  listPullRequests(repoPath: string, filter: string): Promise<PullRequest[]>
  /** Open a pull request from one branch into another. */
  createPullRequest(repoPath: string, input: CreatePullRequestInput): Promise<PullRequest>
  /** The open pull requests of several repositories, each asked of on its own; for the Launchpad. */
  listPullRequestsAcross(repoPaths: string[]): Promise<PullRequest[]>
}

/**
 * Jira through a stored Personal Access Token / API token via its REST API, or
 * Atlassian's own command-line tool (`acli`) when no token is saved. Not tied
 * to where a repository is hosted: a work item is named by its key.
 */
export interface JiraApi {
  /** Whether Jira is configured via a stored token or `acli`. */
  connection(): Promise<{ ready: boolean; reason: string; site?: string; displayName?: string }>
  /** The stored Jira PAT/API-token account, if one is signed in; never includes the token itself. */
  account(): Promise<JiraAccount | null>
  /** Verify a Jira site URL and token (and optional email for Jira Cloud) and save them. */
  signInWithToken(input: JiraSignInInput): Promise<JiraAccount>
  /** Forget the stored Jira token. */
  signOut(): Promise<void>
  /** The work items a query in JQL brings. */
  listWorkItems(jql: string): Promise<Issue[]>
  /** A work item with what it says and what was said about it. */
  viewWorkItem(key: string): Promise<IssueDetails>
  commentOnWorkItem(key: string, body: string): Promise<IssueDetails>
  /** Move a work item to another status via one of its available workflow transitions. */
  transitionWorkItem(key: string, transitionName: string): Promise<IssueDetails>
  /** A new work item, in a project and of a type. */
  createWorkItem(input: { project: string; type: string; title: string; body: string }): Promise<IssueDetails>
  /** Update a work item's summary, description, labels, or assignee. */
  updateWorkItem(key: string, input: UpdateIssueInput): Promise<IssueDetails>
  /** Permanently delete a work item (optional `deleteSubtasks`, default `false`). Verifies the item first and returns its pre-delete snapshot. */
  deleteIssue(issueKey: string, options?: { deleteSubtasks?: boolean }): Promise<IssueDetails>
  /** Available labels and assignable users for editing a work item. */
  workItemEditOptions(key: string): Promise<IssueEditOptions>
}

/**
 * Trello through its REST API, with the user's own key and token for it, given to the app in its
 * environment; opengit keeps nothing itself. Not tied to where a repository is hosted: a card is named by its id.
 */
export interface TrelloApi {
  /** Whether the key and the token are there; whether they are the service's is learned by asking it. */
  connection(): Promise<{ ready: boolean; reason: string }>
  /** The open cards the user is on, or what a search brings for a filter. */
  listCards(filter: string): Promise<Issue[]>
  /** A card with what it says, what was said about it, and the other lists of its board it may be moved to. */
  viewCard(id: string): Promise<IssueDetails>
  commentOnCard(id: string, body: string): Promise<IssueDetails>
  /** Archive a card, which the service calls closing it, or send it back to the board. */
  setCardState(id: string, state: 'open' | 'closed'): Promise<IssueDetails>
  moveCard(id: string, list: string): Promise<IssueDetails>
  /** A new card, in a board by its name, in that board's first open list. */
  createCard(input: { board: string; title: string; body: string }): Promise<IssueDetails>
  /** Update a card's title, description, labels, or members. */
  updateCard(id: string, input: UpdateIssueInput): Promise<IssueDetails>
  /** Available labels and board members for editing a card. */
  cardEditOptions(id: string): Promise<IssueEditOptions>
}

export interface AgentSessionMeta {
  sessionName: string
  branchName?: string
}

export type StagedAttachmentInput =
  | { path: string; image: boolean }
  | { name: string; mimeType: string; data: string; image: true }

export interface StagedSessionFiles {
  attachments: SessionAttachment[]
  prompt: string
  promptFile?: string
}

export interface SummarizeIssueInput {
  provider: string
  ref: string
  title: string
  labels?: string[]
  body?: string
  comments?: { author: string; createdAt?: number; body: string }[]
}

export type SummarizeIssueResult =
  | { status: 'ok'; summary: string }
  | { status: 'unconfigured' }
  | { status: 'failed'; reason: string }

export interface AiApi {
  status(): Promise<AiStatus>
  /** Built-in providers available to add in Preferences. */
  listCatalogProviders(): Promise<AiCatalogProvider[]>
  /** Current non-blocking refresh status for the built-in Pi SDK model catalog. */
  getCatalogRefreshStatus(): Promise<AiCatalogRefreshStatus>
  /** Force a bounded refresh of configured built-in Pi SDK provider catalogs. */
  refreshModelCatalog(): Promise<AiCatalogRefreshStatus>
  /** All enabled models currently usable from the app's configured providers. */
  listModels(): Promise<AgentModelInfo[]>
  /**
   * Unfiltered management list of all configured models (including globally disabled ones),
   * annotated with `disabled` and `isBuiltinCatalog` for Preferences › AI.
   */
  listManageableModels(): Promise<AgentModelInfo[]>
  /**
   * Lists the models an endpoint offers by asking it (GET {baseUrl}/models),
   * so the user never has to remember a model ID. Used from Preferences › AI.
   */
  fetchModels(provider: AiProviderConfig): Promise<AiCustomModel[]>
  updateSettings(settings: AiSettings): Promise<void>
  /** Sends a tiny request to verify the configured model (or a specific model) and credentials. */
  test(model?: AiModelRef): Promise<{ ok: boolean; message: string }>
  commitMessage(repoPath: string, sha?: string): Promise<string>
  explainCommit(repoPath: string, sha: string): Promise<string>
  explainBranch(repoPath: string, branch: string, base?: string): Promise<string>
  stashMessage(repoPath: string, options?: { includeUntracked?: boolean }): Promise<string>
  pullRequestDescription(repoPath: string, base: string, head: string): Promise<string>
  resolveConflict(repoPath: string, path: string): Promise<string>
  analyzeConflict(repoPath: string, path: string, options?: { conflictIndex?: number }): Promise<AiConflictProposal>
  agentSessionMeta(input: {
    prompt: string
    attachmentNames?: string[]
    existingBranches?: string[]
    needBranch: boolean
    needSessionName?: boolean
  }): Promise<AgentSessionMeta>
  summarizeIssue(input: SummarizeIssueInput): Promise<SummarizeIssueResult>
}

/** Optional launch configuration details forwarded from the renderer to `terminal.open` for frozen session snapshots. */
export interface TerminalAgentLaunchOptions {
  /** Agent display name at launch time. */
  agentName?: string
  /** Raw custom command string for custom agents (may contain `{task}`). */
  customCommand?: string
  /** Setup commands configured to run before the agent starts. */
  setupCommands?: string[]
  /** Whether allow-all-tools mode was enabled for this launch. */
  allowAllTools?: boolean
  /** Model override configured at launch, or null/undefined for the agent's default model. */
  model?: string | null
  /** Optional reasoning/thinking effort configured at launch. */
  reasoningEffort?: string | null
  /** Pre-trusted workspace paths passed to the agent. */
  trustPaths?: string[]
  /** Session-scoped Antigravity `--settings` JSON file path (used on Windows to avoid shell quote stripping). */
  antigravitySettingsFile?: string
  /** Initial file/image attachments staged for this session. */
  attachments?: SessionAttachment[]
  /** Temporary prompt file path used when the prompt is multi-line/long. */
  promptFile?: string
  /** True when resuming an existing harness session. */
  resumed?: boolean
  /** Optional explicit launch command override (redacted before persistence). */
  launchCommand?: string
  /** Launcher origin (`'user'` or `'bot'`). */
  origin?: CliAgentLaunchOrigin
  /** Bot ID that launched this session when `origin === 'bot'`. */
  launchedByBotId?: string | null
  /** True when the session created and owns its managed linked worktree; false when run in an existing checkout. */
  managedWorktree?: boolean
  /** Detected CLI version captured at launch time (if probed). */
  cliVersion?: string | null
  /** Compatibility status captured at launch time (if probed). */
  cliVersionStatus?: AgentVersionStatus
  /** Immutable redacted CLI Agent Template provenance snapshot when launched from a template. */
  template?: CliAgentTemplateProvenance | null
}

/** Optional context passed when opening a built-in terminal for a CLI agent (or plain shell). */
export interface TerminalAgentOpenOptions {
  /** Hook integration kind for agents that report lifecycle status notes. */
  hooks?: AgentHooks
  /** Known agent id from `AGENTS`, or `'custom'` for custom commands. */
  harnessId?: string
  /** Canonical main repository path owning the session. */
  repoPath?: string
  /** Linked worktree path if the terminal runs in a linked worktree, or null. */
  worktreePath?: string | null
  /** Active branch name if known. */
  branch?: string | null
  /** Initial task/prompt label. */
  task?: string | null
  /** Initial display name for the session. */
  sessionName?: string | null
  /** Harness-specific session id when resuming. */
  harnessSessionId?: string | null
  /** Initial status when registering the agent (`'working'` by default for launched agents). */
  initialStatus?: CliAgentStatus
  /** Initial activity label for a newly created or reopened agent record (e.g. `'Resumed — ready'`). */
  initialActivity?: string | null
  /** Existing `cli_agents` id to reopen and bind to this terminal instead of inserting a new record. */
  resumeCliAgentId?: string | null
  /** Optional pre-allocated UUIDv7 id for a new `cli_agents` stream (used when session runtime files are staged before registration). */
  cliAgentId?: string | null
  /** Frozen launch configuration metadata captured at terminal open time. */
  launch?: TerminalAgentLaunchOptions
  /** Optional command written to the PTY once the login shell prints its first output (or fallback timeout). */
  startupCommand?: string
}

/** A shell started by the terminal panel. */
export interface TerminalHandle {
  id: string
  pid: number
  /** The program that runs, e.g. `zsh`. */
  shell: string
  /** For an agent that can tell what it is doing: the settings it is to be started with that make it. */
  agentStatus?: { settings: string }
  /** UUIDv7 id of the persisted `cli_agents` stream created for this terminal, when registered. */
  cliAgentId?: string
}

/** The built-in terminal panel's shells, which only the main process can start. */
export interface TerminalApi {
  /** Start the user's shell in `cwd`. Opened for an agent of kind `agent.hooks`, what the agent tells of what it is doing is read under the shell's id. */
  open(cwd: string, size?: { cols: number; rows: number }, agent?: TerminalAgentOpenOptions): Promise<TerminalHandle>
  /** Send what was typed to a terminal's shell. */
  write(id: string, data: string): void
  /** Tell the shell how much room it has now. */
  resize(id: string, cols: number, rows: number): void
  /** End a terminal and its shell. */
  close(id: string): void
  /** The clipboard's copied files as paths to paste; failing those and with `images`, an image on it saved to a temporary file. */
  clipboardFiles(images: boolean): Promise<string[]>
  /** Persist pasted images and long/multi-line prompts to temp files and format prompt attachment paths. */
  stageSessionFiles(input: {
    prompt?: string
    attachments?: StagedAttachmentInput[]
    inlinePaths?: 'none' | 'non-images' | 'all'
  }): Promise<StagedSessionFiles>
}

/** Optional context passed when removing a worktree so its chat sessions can be preserved under the main checkout. */
export interface DeleteForCwdOptions {
  /** Main checkout path to relocate committed sessions into as archived/detached instead of deleting. */
  mainCwd?: string
  /** Branch that was checked out in the removed worktree, recorded in detached session metadata. */
  branch?: string
  /** Display/folder name of the removed worktree, if known. */
  worktreeName?: string
}

/** Result of validating a folder target for starting or opening a folder-scoped Agent Chat session. */
export interface ChatFolderValidationResult {
  valid: boolean
  /** Normalized absolute path of the target folder inside the owning checkout when valid. */
  cwd?: string
  /** Repository-relative POSIX path of the target folder when valid. */
  relativeFolder?: string
  /** Human-readable explanation when invalid. */
  error?: string
}

/** The built-in agent chat, supporting multiple persisted sessions per checkout. */
export interface AgentChatApi {
  /** Validate that `folderCwd` is a valid directory inside `checkoutPath` (rejecting `.git`, missing/non-directory, outside-checkout, and symlink escapes). */
  validateFolder(checkoutPath: string, folderCwd: string): Promise<ChatFolderValidationResult>
  /** All committed sessions owned by `cwd` (checkout path) along with available models. */
  list(cwd: string): Promise<AgentSessionListInfo>
  /** All currently running (busy) agent chat sessions across every repository and workspace. */
  listRunning(): Promise<AgentSessionSummary[]>
  /** Open an existing session (or the active/draft session when `sessionId` is omitted). */
  open(cwd: string, sessionId?: string): Promise<AgentSessionInfo>
  /** Create a new draft chat session owned by `cwd` (checkout path), optionally executing in a validated subfolder `options.cwd`. */
  create(
    cwd: string,
    model?: AiModelRef | null,
    options?: { promptFeature?: AiPromptFeatureKey; cwd?: string },
  ): Promise<AgentSessionInfo>
  /**
   * Copy a session's history into a new session, in its own checkout or another one, leaving the source as it was.
   * The fork is shown as the active session of the workspace it lands in.
   */
  fork(cwd: string, sessionId: string, options?: { cwd?: string; title?: string }): Promise<AgentSessionSummary>
  /** Give the agent a task, with any files and images. It returns once the run has started; the run is told by `chat:event`. */
  prompt(cwd: string, text: string, attachments?: AgentAttachment[], sessionId?: string): Promise<void>
  /** Promote a queued message to steer the active run after the current step. */
  steerQueued(cwd: string, queueId: string, sessionId?: string): Promise<void>
  /** Remove a queued message before it runs. */
  removeQueued(cwd: string, queueId: string, sessionId?: string): Promise<void>
  /** Stop what the agent is doing. */
  abort(cwd: string, sessionId?: string): Promise<void>
  /** Start a fresh draft session in `cwd` (leaving existing committed sessions intact). */
  reset(cwd: string, sessionId?: string): Promise<AgentSessionInfo>
  setModel(cwd: string, provider: string, id: string, sessionId?: string): Promise<AgentSessionInfo>
  /** Rename a session manually. */
  rename(cwd: string, sessionId: string, title: string): Promise<AgentSessionSummary>
  /** Archive or unarchive a session. */
  setArchived(cwd: string, sessionId: string, archived: boolean): Promise<AgentSessionSummary>
  /** Mark a session read or unread. */
  setUnread(cwd: string, sessionId: string, unread: boolean): Promise<AgentSessionSummary>
  /** Permanently delete a session and its persisted history. */
  delete(cwd: string, sessionId: string): Promise<void>
  /** Abort and dispose all live chat sessions running in or under `cwd`, without deleting persisted history. */
  stopForCwd(cwd: string): Promise<void>
  /**
   * Stop all live chat sessions in or under `cwd`, and either relocate committed sessions
   * to the main checkout as archived/detached (preserving transcripts and fork history)
   * or delete them when no valid main checkout can be resolved.
   */
  deleteForCwd(cwd: string, options?: DeleteForCwdOptions): Promise<void>
  /** Answer a tool call that waits for the user. */
  answer(requestId: string, answer: AgentApproval): Promise<void>
}

/** Persistent, profile-scoped AI assistants backed by per-profile SQLite and per-bot home folders. */
export interface BotsApi {
  /** All bots in the active profile along with available chat models and defaults. */
  list(): Promise<BotListInfo>
  /** Create a bot, its home folder, its generated `AGENTS.md`, and its SQLite row. */
  create(input: CreateBotInput): Promise<BotSummary>
  /** Update a bot's name, about, model, appearance, or reasoning effort (writes `AGENTS.md` first when needed). */
  update(botId: string, patch: UpdateBotInput): Promise<BotSummary>
  /** Upload or replace a bot's custom avatar image (PNG, JPEG, or WebP up to 5 MB). */
  setAvatarImage(botId: string, input: SetBotAvatarImageInput): Promise<BotSummary>
  /** Remove a bot's custom avatar image and revert to its retained emoji + color. */
  removeAvatarImage(botId: string): Promise<BotSummary>
  /** Pin or unpin a top-level bot to the top of the Bots list. Rejects sub-bots. */
  setPinned(botId: string, pinned: boolean): Promise<BotSummary>
  /** Grant or revoke user-only Admin access for a bot or sub-bot (no inheritance). */
  setAdminAccess(botId: string, adminAccess: boolean): Promise<BotSummary>
  /** Disable or enable a bot (owner-only toggle; gates routines and dispatch while durably queueing events). */
  setDisabled(botId: string, disabled: boolean): Promise<BotSummary>
  /** Create a custom bot section (appended after existing custom sections; auto-names when `name` is omitted). */
  createGroup(name?: string): Promise<BotGroup>
  /** Rename a custom bot section (case-insensitive uniqueness per profile; rejects built-in sections). */
  renameGroup(groupId: string, name: string): Promise<BotGroup>
  /** Delete a custom bot section, moving any assigned bots to Ungrouped without deleting them. */
  deleteGroup(groupId: string): Promise<void>
  /** Reorder all custom bot sections atomically given a complete permutation of custom section IDs. */
  reorderGroups(orderedIds: string[]): Promise<BotGroup[]>
  /** Persist the collapsed state of a custom section or built-in section (`'pinned'` | `'ungrouped'`). */
  setGroupCollapsed(groupId: string, collapsed: boolean): Promise<void>
  /** Assign a top-level bot to a custom section (`groupId`) or Ungrouped (`null`), optionally unpinning it atomically. Rejects sub-bots. */
  setBotGroup(botId: string, groupId: string | null, options?: { unpin?: boolean }): Promise<BotSummary>
  /** Abort and dispose any live session, remove the bot's home folder recursively, and delete its SQLite row. */
  delete(botId: string): Promise<void>
  /** Open a bot's conversation, returning its latest paginated transcript slice and effective model/settings. */
  open(botId: string): Promise<BotDetail>
  /** Load the latest or an older keyset-paginated slice of persisted transcript items for a bot. */
  listMessagesPage(botId: string, options?: BotTranscriptPageOptions): Promise<BotTranscriptPageResult>
  /** Load a bounded transcript window centered around a specific message ID (for search/pin/quote jumps), or `null` if missing. */
  getMessagesAround(
    botId: string,
    messageId: number,
    options?: BotTranscriptAroundOptions,
  ): Promise<BotTranscriptPageResult | null>
  /** Fetch the full persisted tool call input/output for a truncated tool transcript row on demand. */
  getToolOutput(botId: string, messageId: number): Promise<BotToolOutputDetail | null>
  /** Send a message to a bot (lazily creating its pi session on the first message). */
  prompt(botId: string, text: string, options?: BotPromptOptions): Promise<void>
  /** Promote a queued bot message to steer the active run after the current step. */
  steerQueued(botId: string, queueId: string): Promise<void>
  /** Remove a queued bot message before it runs (cleaning up any unlinked attachments). */
  removeQueued(botId: string, queueId: string): Promise<void>
  /** Abort an active bot run. */
  abort(botId: string): Promise<void>
  /** Manually compact a bot's active session context (Pi compaction or native CLI `/compact`), with optional focus instructions for Pi bots. */
  compact(botId: string, customInstructions?: string): Promise<BotCompactionResult>
  /** Attach to a CLI-backed bot's existing persistent interactive PTY (or start it lazily if idle/stopped) and return scrollback + diagnostics. */
  attachCliTerminal(
    botId: string,
    options?: { cols?: number; rows?: number; attachmentId?: string },
  ): Promise<CliBotTerminalSnapshot>
  /** Detach the UI terminal viewer from a CLI-backed bot without terminating its persistent CLI process. */
  detachCliTerminal(botId: string, attachmentId?: string): Promise<void>
  /** Forward raw interactive keyboard input to an attached CLI-backed bot's persistent PTY (pauses automatic inbox dispatch & compaction until settled). */
  writeCliTerminal(botId: string, data: string): Promise<void>
  /** Resize a CLI-backed bot's persistent interactive PTY. */
  resizeCliTerminal(botId: string, cols: number, rows: number): Promise<void>
  /** Permanently clear a bot's chat history, pins, message-owned attachments, queued inbox prompts, and model context (Pi or CLI). */
  newConversation(botId: string): Promise<BotNewConversationResult>
  /** Set or clear a bot's model override (rewrites `AGENTS.md` first). */
  setModel(botId: string, model: AiModelRef | null): Promise<BotDetail>
  /** Set or clear a bot's reasoning effort override. */
  setReasoningEffort(botId: string, effort: AiReasoningEffort | null): Promise<BotDetail>
  /** Answer a bot's tool call that waits for the user. */
  answer(requestId: string, answer: AgentApproval): Promise<void>
  /** Clear a bot's unread count. */
  markRead(botId: string): Promise<void>
  /** List metadata for all durable attachments stored for a bot (omits large extracted text/descriptions) along with total store size. */
  listAttachments(botId: string): Promise<BotAttachmentsListResult>
  /** Fetch a single stored attachment record including full extracted text and image description. */
  getAttachment(botId: string, attachmentId: string): Promise<BotAttachmentRecord | null>
  /** Permanently delete a bot attachment (DB row, FTS row, and stored file). Message history stays intact. */
  deleteAttachment(botId: string, attachmentId: string): Promise<boolean>
  /** Read (and lazily generate for images) a stored attachment's persisted thumbnail as a data URL, or `null` if unavailable. */
  getAttachmentThumbnail(botId: string, attachmentId: string): Promise<string | null>
  /** Persist a renderer-captured thumbnail (e.g. video poster frame) and/or media metadata (duration/dimensions) for a stored attachment. */
  saveAttachmentThumbnail(
    botId: string,
    attachmentId: string,
    input: SaveBotAttachmentThumbnailInput,
  ): Promise<BotAttachmentRecord | null>
  /** Resolve an opaque local `opengit-media://` URL for a stored attachment or a known path-only attachment belonging to this bot. */
  getAttachmentMediaUrl(botId: string, ref: { attachmentId?: string; path?: string }): Promise<string | null>
  /** List saved knowledge entries (rules, skills, and/or memories) for a bot, optionally filtered by kind, tags, and/or FTS query (does not touch `last_used_at`). */
  listKnowledge(botId: string, options?: BotKnowledgeListOptions): Promise<BotKnowledgeItem[]>
  /** Create or update a user-authored or bot-authored skill (and optionally add/remove its linked attachments). */
  saveSkill(botId: string, input: SaveBotSkillInput): Promise<BotKnowledgeItem>
  /** Create or update a bot memory document (enforcing normalized title uniqueness, optional atomic tag replacement, and atomic wikilink rename updates). */
  saveMemory(botId: string, input: SaveBotMemoryInput): Promise<SaveBotMemoryResult>
  /** List all memory tags defined for a bot with document counts. */
  listMemoryTags(botId: string): Promise<BotMemoryTagItem[]>
  /** Explicitly create a memory tag for a bot (idempotent on duplicate normalized name). */
  createMemoryTag(botId: string, name: string): Promise<{ tag: BotMemoryTagItem; created: boolean }>
  /** Rename a bot memory tag in place, preserving all document links. */
  renameMemoryTag(
    botId: string,
    tagId: number,
    newName: string,
  ): Promise<{ tag: BotMemoryTagItem; previousName: string; updated: boolean }>
  /** Delete a bot memory tag and cascade-remove all its document links. */
  deleteMemoryTag(botId: string, tagId: number): Promise<boolean>
  /** Assign an existing bot memory tag to a memory document belonging to the same bot. */
  assignMemoryTag(
    botId: string,
    memoryId: number,
    tagId: number,
  ): Promise<{ memory: BotKnowledgeItem; tag: BotMemoryTagItem; added: boolean }>
  /** Remove a memory tag assignment from a memory document. */
  removeMemoryTag(
    botId: string,
    memoryId: number,
    tagId: number,
  ): Promise<{ memory: BotKnowledgeItem; tag: BotMemoryTagItem; removed: boolean }>
  /** Permanently delete a saved knowledge entry (rule, skill, or memory) along with its FTS row, tag links, and any linked attachments. */
  deleteKnowledge(botId: string, id: number): Promise<boolean>
  /** List all saved rules for a bot ordered most-recently-used / updated first (thin compatibility wrapper over `listKnowledge`). */
  listRules(botId: string): Promise<BotRuleItem[]>
  /** Permanently delete a saved rule for a bot (thin compatibility wrapper over `deleteKnowledge`). */
  deleteRule(botId: string, ruleId: number): Promise<boolean>
  /** List profile-level Skill Library managed skills, external discovered skills, and external sources. */
  listSkillLibrary(options?: SkillLibraryListOptions): Promise<SkillLibraryListResult>
  /** Fetch full detail (instructions, attachments/files, scripts, bot inclusions) for one managed or external library skill. */
  getLibrarySkillDetail(ref: { source: SharedSkillSourceKind; id: string }): Promise<SkillLibraryDetailResult | null>
  /** Direct main-process lookup of a single profile library attachment record by ID. */
  getLibraryAttachment?(attachmentId: string): Promise<ProfileSkillAttachmentRecord | null>
  /** Create or update a managed profile Skill Library skill and its attachments, refreshing affected bots. */
  saveLibrarySkill(input: SaveLibrarySkillInput): Promise<SaveLibrarySkillResult>
  /** Toggle profile-wide Include in all bots flag for a managed or external skill (validating collisions across non-opted-out bots). */
  setLibrarySkillIncludeInAllBots(
    ref: { source: SharedSkillSourceKind; id: string },
    includeInAllBots: boolean,
  ): Promise<SetSkillIncludeAllResult>
  /** Compute deletion impact (effectively included bots + attachments) for a managed Skill Library skill. */
  getLibrarySkillDeleteImpact(skillId: number): Promise<LibrarySkillDeleteImpact | null>
  /** Delete a managed Skill Library skill, cascade its attachments, detach all including bots, and refresh AGENTS.md. */
  deleteLibrarySkill(skillId: number): Promise<DeleteLibrarySkillResult>
  /** List all profile library & external skills along with this bot's tri-state inclusion/effective/conflict status. */
  listBotSkillInclusions(botId: string): Promise<BotSkillInclusionItem[]>
  /** Set a bot's tri-state inclusion override (`inherit` | `include` | `exclude`) for a library or external skill. */
  setBotSkillInclusion(
    botId: string,
    ref: { source: SharedSkillSourceKind; id: string },
    mode: BotSkillInclusionMode,
  ): Promise<BotSkillInclusionItem[]>
  /** One-way copy of a bot-local skill (and its attachments) into the profile Skill Library. */
  copyBotSkillToLibrary(
    botId: string,
    knowledgeId: number,
    options?: { name?: string },
  ): Promise<CopyBotSkillToLibraryResult>
  /** Copy a managed Skill Library skill (and its attachments) into an independent bot-local skill. */
  duplicateLibrarySkillToBot(
    botId: string,
    librarySkillId: number,
    options?: { name?: string; unlinkLibrary?: boolean },
  ): Promise<DuplicateLibrarySkillToBotResult>
  /** Remove one bot's text amendment from a managed Skill Library skill without modifying the shared skill or inclusion. */
  removeBotSkillAmendment(botId: string, librarySkillId: number): Promise<RemoveBotSkillAmendmentResult>
  /** List configured external skill source folders for the active profile. */
  listExternalSkillSources(): Promise<ExternalSkillSourceRecord[]>
  /** Register a read-only external skill source folder (validates directory and scans immediately). */
  addExternalSkillSource(input: { rootPath: string; label?: string }): Promise<ExternalSkillSourceRecord>
  /** Enable or disable a registered external skill source folder without modifying files on disk. */
  setExternalSkillSourceEnabled(sourceId: string, enabled: boolean): Promise<ExternalSkillSourceRecord>
  /** Remove a registered external skill source folder without deleting or modifying files on disk. */
  removeExternalSkillSource(sourceId: string): Promise<boolean>
  /** Manually rescan one or all enabled external skill source folders and refresh affected bots. */
  rescanExternalSkillSources(sourceId?: string): Promise<ExternalSkillSourceRescanResult>
  /** Open a native folder picker on Desktop to choose an external skill source directory. */
  pickExternalSkillSourceFolder(): Promise<string | null>
  /** List pinned chat messages for a bot ordered newest-pinned first. */
  listPinnedMessages(botId: string): Promise<BotMessagePin[]>
  /** Pin or unpin a persisted user/assistant text message in a bot's chat (UI user action; unpin always allowed). */
  setMessagePinned(botId: string, messageId: number, pinned: boolean): Promise<BotMessagePin[]>
  /** Search a bot's persisted visible user/assistant text messages via FTS5/BM25 (max 50). */
  searchMessages(botId: string, options: BotMessageSearchQuery): Promise<BotMessageSearchHit[]>
  /** Read a top-level leader bot's flat team roster and paginated/filtered immutable activity stream. */
  getTeam(teamId: string, options?: BotTeamQueryOptions): Promise<BotTeamDetail>
  /** List all boards in a top-level leader bot's Team Cards app. */
  listTeamBoards(teamId: string, options?: ListTeamBoardsOptions): Promise<BotTeamBoardsListResult>
  /** Read one board with ordered columns and compact card summaries. */
  getTeamBoard(teamId: string, boardId: string, options?: GetTeamBoardOptions): Promise<BotTeamBoardDetail>
  /** List and filter cards across a team's boards with bounded pagination. */
  listTeamCards(teamId: string, options?: ListTeamCardsOptions): Promise<BotTeamCardsListPage>
  /** Read full card details including Markdown description, assignees, and comments. */
  getTeamCard(teamId: string, cardId: string): Promise<BotTeamCardDetail>
  /** Read paginated chronological audit history for a team card. */
  getTeamCardHistory(
    teamId: string,
    cardId: string,
    options?: GetTeamCardHistoryOptions,
  ): Promise<BotTeamCardHistoryPage>
  /** Create a new board with default editable columns ("To do", "Doing", "Done"). */
  createTeamBoard(teamId: string, input: CreateTeamBoardInput): Promise<BotTeamBoardDetail>
  /** Update a board's name, description, or semantic palette color token. */
  updateTeamBoard(teamId: string, boardId: string, input: UpdateTeamBoardInput): Promise<BotTeamBoardSummary>
  /** Archive or restore a board without deleting history. */
  setTeamBoardArchived(
    teamId: string,
    boardId: string,
    input: SetTeamBoardArchivedInput,
  ): Promise<BotTeamBoardSummary>
  /** Create an ordered column on a board. */
  createTeamColumn(
    teamId: string,
    boardId: string,
    input: CreateTeamColumnInput,
  ): Promise<BotTeamBoardColumnView>
  /** Rename or recolor a board column. */
  updateTeamColumn(
    teamId: string,
    columnId: string,
    input: UpdateTeamColumnInput,
  ): Promise<BotTeamBoardColumnView>
  /** Reorder an active column on its board. */
  moveTeamColumn(
    teamId: string,
    columnId: string,
    input: MoveTeamColumnInput,
  ): Promise<BotTeamBoardDetail>
  /** Archive an empty column or restore an archived column. */
  setTeamColumnArchived(
    teamId: string,
    columnId: string,
    input: SetTeamColumnArchivedInput,
  ): Promise<BotTeamBoardColumnView>
  /** Define a colored label on a board. */
  createTeamLabel(
    teamId: string,
    boardId: string,
    input: CreateTeamLabelInput,
  ): Promise<BotTeamBoardLabelView>
  /** Rename or recolor a board label. */
  updateTeamLabel(
    teamId: string,
    labelId: string,
    input: UpdateTeamLabelInput,
  ): Promise<BotTeamBoardLabelView>
  /** Delete a board label and atomically detach it from all cards on that board. */
  deleteTeamLabel(
    teamId: string,
    labelId: string,
    input?: DeleteTeamLabelInput,
  ): Promise<DeleteTeamLabelResult>
  /** Create a card in an active board column. */
  createTeamCard(teamId: string, input: CreateTeamCardInput): Promise<BotTeamCardDetail>
  /** Edit a card's title, description, labels, or assignees. */
  updateTeamCard(teamId: string, cardId: string, input: UpdateTeamCardInput): Promise<BotTeamCardDetail>
  /** Move a card across columns or reorder it within a column. */
  moveTeamCard(teamId: string, cardId: string, input: MoveTeamCardInput): Promise<BotTeamCardDetail>
  /** Archive or restore a card (with optional active columnId override on restore). */
  setTeamCardArchived(
    teamId: string,
    cardId: string,
    input: SetTeamCardArchivedInput,
  ): Promise<BotTeamCardDetail>
  /** Append a Markdown comment to a team card. */
  addTeamCardComment(
    teamId: string,
    cardId: string,
    input: AddTeamCardCommentInput,
  ): Promise<{ comment: BotTeamCardCommentView; card: BotTeamCardDetail }>
  /** Fetch one persisted full AI request/response exchange by opaque id for the activity-log inspector. */
  getAiExchange(exchangeId: string): Promise<BotAiExchangeDetail | null>
  /** List persisted AI exchange summaries (newest first, lightweight without payloads), optionally filtered to one bot. */
  listAiExchanges(botId?: string): Promise<BotAiExchangeSummary[]>
  /** List all scheduled routines owned by a bot (sorted by next run / updated). */
  listRoutines(botId: string): Promise<BotRoutine[]>
  /** Create a scheduled routine owned by a bot. */
  createRoutine(botId: string, input: CreateRoutineInput): Promise<BotRoutine>
  /** Update a scheduled routine owned by a bot. */
  updateRoutine(botId: string, routineId: string, patch: UpdateRoutinePatch): Promise<BotRoutine>
  /** Enable or disable (pause/resume) a scheduled routine owned by a bot. */
  setRoutineEnabled(botId: string, routineId: string, enabled: boolean): Promise<BotRoutine>
  /** Permanently delete a scheduled routine owned by a bot and cancel any pending fires. */
  deleteRoutine(botId: string, routineId: string): Promise<boolean>
  /** Trigger an immediate manual run of a scheduled routine (does not shift schedule or auto-retry). */
  runRoutineNow(botId: string, routineId: string): Promise<{ routine: BotRoutine; run: BotRoutineRun }>
  /** List unified active and recent terminal tasks for a bot. */
  listTasks(botId: string, options?: BotTasksListOptions): Promise<BotTasksListResult>
  /** Fetch one unified sanitized task summary by namespaced `taskId` scoped to `botId`. */
  getTask(botId: string, taskId: string): Promise<BotTaskSummary | null>
  /** Cancel a permitted non-terminal task owned by `botId`, dispatching to its owning primitive. */
  cancelTask(botId: string, taskId: string): Promise<BotTaskCancelResult>
  /** Query aggregated AI usage, cost, efficiency, delegation, and comparison metrics for the Bots Dashboard. */
  getMetricsDashboard(query: BotMetricsQuery): Promise<BotMetricsDashboardData>
  /** List root traces matching dashboard filters for the Causation Explorer. */
  listMetricsTraces(query: BotMetricsTraceListQuery): Promise<BotMetricsTraceListResult>
  /** Fetch one root trace's full turn tree (direct + inclusive totals, causation links, and retained exchange refs). */
  getMetricsTraceDetail(
    traceId: string,
    options?: { includeHelpers?: boolean },
  ): Promise<BotMetricsTraceDetail | null>
  /** Fetch per-exchange input-cache metrics, fingerprints, diagnosis, and previous comparable baseline (works even when full payloads are pruned/unrecorded). */
  getExchangeCacheDiagnosis(exchangeId: string): Promise<BotExchangeCacheDiagnosisDetail | null>
  /** Query aggregated per-tool usage, latency, outcomes, time series, and unused/offered-tool analytics. */
  getToolsMetricsDashboard(query: BotToolsMetricsQuery): Promise<BotToolsMetricsDashboardData>
  /** Query aggregated per-skill lookup, list_skills, script run, unresolved target, and never-used analytics. */
  getSkillsMetricsDashboard(query: BotSkillsMetricsQuery): Promise<BotSkillsMetricsDashboardData>
}

/** Built-in static + SSE live-reload HTTP server per (repository worktree, root folder), bound strictly to `127.0.0.1`. */
export interface LiveServerApi {
  /** Start (or upgrade an existing preview server to) persistent Live Server mode for `(repoPath, root)` (`""` = repo root). */
  start(repoPath: string, root?: string): Promise<LiveServerInfo>
  /** Stop the Live Server (and preview server) for `(repoPath, root)`, or all instances for `repoPath` when `root` is omitted. */
  stop(repoPath: string, root?: string): Promise<void>
  /** Return running persistent Live Servers (all when `repoPath` is omitted, or matching `repoPath`, optionally filtered by `root`). */
  status(repoPath?: string, root?: string): Promise<LiveServerInfo[]>
  /** Acquire an on-demand loopback preview server for `repoPath` (rooted at repo root, reusing an active root Live Server if running). */
  acquirePreview(repoPath: string): Promise<LiveServerInfo>
  /** Release a preview-only reference for `repoPath`; stops the server if no preview refs remain and Live Server is not active. */
  releasePreview(repoPath: string): Promise<void>
}

/** Reusable prompt library scoped to the active profile or a repository commonDir. */
export interface PromptsApi {
  /** Return the full active-profile prompt library, plus `repo` filtered to `repoCommonDir` when provided. */
  list(repoCommonDir?: string | null): Promise<PromptListResult>
  /** Create or update a prompt entry at profile or repository scope. */
  save(input: PromptSaveInput): Promise<PromptSaveResult>
  /** Delete a prompt entry by id from whichever scope holds it. */
  delete(id: string): Promise<PromptLibrary>
}

/** Profile-scoped managed secrets store. Secret values are write-only and never returned over IPC. */
export interface SecretsApi {
  /** List secret metadata, encryption availability, and known configuration references. Never returns secret values. */
  list(): Promise<SecretsListResult>
  /** Create a new secret with an immutable name, write-only value, and optional description. */
  set(input: SecretSetInput): Promise<SecretMutationResult>
  /** Replace the stored value of an existing secret without exposing the previous value. */
  replaceValue(input: SecretReplaceValueInput): Promise<SecretMutationResult>
  /** Update an existing secret's description without modifying its stored value. */
  updateDescription(input: SecretUpdateDescriptionInput): Promise<SecretMutationResult>
  /** Delete a secret by name and return the updated metadata list. */
  delete(name: string): Promise<SecretsListResult>
  /** Look up known configuration references for a secret name. */
  findReferences(name: string): Promise<SecretReference[]>
}

/** Generic event-stream read API over `opengit.sqlite` for watermark reconciliation. */
export interface EventStreamApi {
  /** Return events with global `seq > seq`, ordered ascending. */
  eventsAfter(seq: number, options?: { kind?: string; streamId?: string; limit?: number }): Promise<StoredEvent[]>
  /** Return events belonging to `streamId` with `seq_in_stream > afterSeqInStream`, ordered ascending. */
  streamEvents(streamId: string, afterSeqInStream?: number): Promise<StoredEvent[]>
}

/** Projected `cli_agents` registry and shared main-process lifecycle runtime API. */
export interface CliAgentsApi {
  /** Return current projected CLI agent rows and the matching global high watermark atomically. */
  snapshot(filter?: CliAgentListFilter): Promise<CliAgentsSnapshot>
  /** List projected CLI agent rows, optionally filtered by repo path, status, or liveness. */
  list(filter?: CliAgentListFilter): Promise<CliAgentRecord[]>
  /** Fetch a single projected CLI agent record by its UUIDv7 id. */
  get(id: string): Promise<CliAgentRecord | null>
  /** Append `agent_metadata_updated` when any supplied metadata field differs from the current row. */
  updateMetadata(id: string, patch: AgentMetadataUpdatedPayload): Promise<CliAgentRecord | null>
  /** Return projected conversation messages for `agentId`, paginated ascending by `id`. */
  messages(agentId: string, options?: CliAgentMessagesOptions): Promise<CliAgentMessagesPage>
  /** Fetch a single projected conversation message by `agentId` and `messageId`. */
  readMessage(agentId: string, messageId: number): Promise<CliAgentMessageRecord | null>
  /** Launch a managed CLI agent in a new worktree or existing checkout via the shared main-process runtime. */
  start(input: StartCliAgentInput): Promise<CliAgentLaunchResult>
  /** Resume a paused/ended CLI agent session via the shared main-process runtime. */
  resume(input: ResumeCliAgentInput): Promise<CliAgentLaunchResult>
  /** Send a follow-up prompt safely to a live idle CLI agent PTY. */
  sendMessage(cliAgentId: string, text: string): Promise<SendCliAgentMessageResult>
  /** Stop a live CLI agent terminal cleanly (idempotent if already ended), optionally cleaning up its managed worktree. */
  stop(cliAgentId: string, options?: StopCliAgentOptions): Promise<StopCliAgentResult>
  /** Remove a linked CLI agent worktree (and optionally its local/remote branches) with UI-parity cleanup and guards. */
  removeWorktree(input: RemoveCliWorktreeInput): Promise<RemoveCliWorktreeResult>
  /** List currently live main-process-managed CLI agent terminal sessions for late renderer adoption. */
  listLive(): Promise<CliAgentLaunchEvent[]>
}

/** Owner-only profile-scoped CLI Agent Template management and per-bot assignment IPC API. */
export interface CliAgentTemplatesApi {
  /** List all active profile templates with effective bot counts and harness availability. */
  list(): Promise<CliAgentTemplateSummary[]>
  /** Fetch one active profile template by ID. */
  get(id: string): Promise<CliAgentTemplateSummary | null>
  /** Create a new profile CLI Agent Template and initial immutable revision. */
  create(input: SaveCliAgentTemplateInput): Promise<CliAgentTemplateSummary>
  /** Update an existing profile CLI Agent Template (creates a new immutable revision for future launches). */
  update(id: string, input: SaveCliAgentTemplateInput): Promise<CliAgentTemplateSummary>
  /** Delete a template (blocked if effectively assigned unless `unassignFirst: true` is explicitly confirmed). */
  delete(id: string, options?: DeleteCliAgentTemplateOptions): Promise<DeleteCliAgentTemplateResult>
  /** List all active templates with their tri-state override and effective assignment status for `botId` (or default inherit state when `botId` is null/omitted for Create bot). */
  listBotAssignments(botId?: string | null): Promise<BotCliAgentTemplateAssignmentItem[]>
  /** Update explicit per-bot tri-state template overrides (`inherit` | `include` | `exclude`) for `botId`. */
  setBotOverrides(botId: string, overrides: BotCliAgentTemplateOverrideInput[]): Promise<BotCliAgentTemplateAssignmentItem[]>
  /** Return active templates referencing a profile MCP server name (for delete/disable/update warnings). */
  getMcpServerImpact(serverName: string): Promise<CliAgentTemplateReferenceInfo[]>
  /** Return active templates referencing a managed Skill Library ID (for delete-impact warnings). */
  getSkillImpact(skillId: number): Promise<CliAgentTemplateReferenceInfo[]>
}

export type BotTemplateCronPreviewResult =
  | {
      ok: true
      humanSchedule: string
      timezone: string
      nextRuns: number[]
    }
  | {
      ok: false
      error: string
    }

/** Owner-only profile-scoped Bot Template management and per-bot assignment IPC API. */
export interface BotTemplatesApi {
  /** List all active profile bot templates with effective bot counts and summaries. */
  list(): Promise<BotTemplateSummary[]>
  /** Fetch one active profile bot template by ID. */
  get(id: string): Promise<BotTemplateSummary | null>
  /** Create a new profile Bot Template and initial immutable revision. */
  create(input: SaveBotTemplateInput): Promise<BotTemplateSummary>
  /** Update an existing profile Bot Template (creates a new immutable revision for future creations). */
  update(id: string, input: SaveBotTemplateInput): Promise<BotTemplateSummary>
  /** Toggle profile-wide `assignToAllBots` without revalidating unchanged resource references or bumping template content revision. */
  setAssignToAllBots(id: string, assignToAllBots: boolean): Promise<BotTemplateSummary>
  /** Delete a template (blocked if effectively assigned unless `unassignFirst: true` is explicitly confirmed). */
  delete(id: string, options?: DeleteBotTemplateOptions): Promise<DeleteBotTemplateResult>
  /** List all active templates with tri-state override and effective assignment status for `botId` (or default inherit state when null/omitted). */
  listBotAssignments(botId?: string | null): Promise<BotTemplateAssignmentItem[]>
  /** Update explicit per-bot tri-state template overrides (`inherit` | `include` | `exclude`) for `botId`. */
  setBotOverrides(botId: string, overrides: BotTemplateOverrideInput[]): Promise<BotTemplateAssignmentItem[]>
  /** Return active bot templates referencing a profile MCP server name (for delete/disable/update warnings). */
  getMcpServerImpact(serverName: string): Promise<BotTemplateReferenceInfo[]>
  /** Return active bot templates referencing a managed Skill Library ID (for delete-impact warnings). */
  getSkillImpact(skillId: number): Promise<BotTemplateReferenceInfo[]>
  /** Validate and preview upcoming runs for a 5-field cron expression in the profile timezone. */
  previewCron(expression: string): Promise<BotTemplateCronPreviewResult>
}

/** Database querying and maintenance workbench (SQLite first, extensible to other engines). */
export interface DatabaseApi {
  listDrivers(): Promise<DatabaseDriverInfo[]>
  listConnections(): Promise<DatabaseConnectionConfig[]>
  saveConnection(input: DatabaseConnectionInput): Promise<DatabaseConnectionConfig>
  deleteConnection(id: string): Promise<void>
  testConnection(input: DatabaseConnectionInput): Promise<DatabaseTestResult>
  createDatabase(input: DatabaseConnectionInput): Promise<DatabaseConnectionConfig>
  connect(id: string): Promise<DatabaseConnectionState>
  disconnect(id: string): Promise<void>
  getInfo(id: string): Promise<DatabaseInfo>
  introspect(id: string): Promise<DatabaseSchemaInfo[]>
  getTableStructure(id: string, schema: string | undefined, table: string): Promise<DatabaseTableStructure>
  executeQuery(id: string, sql: string, options?: { maxRows?: number }): Promise<DatabaseQueryResult>
  explainQuery(id: string, sql: string): Promise<DatabaseStatementResult>
  runSqlFile(id: string, filePath: string, options?: { maxRows?: number }): Promise<DatabaseQueryResult>
  getTableData(request: DatabaseTableDataRequest): Promise<DatabaseTableDataResult>
  applyTableEdits(request: DatabaseApplyEditsRequest): Promise<DatabaseApplyEditsResult>
  createTable(input: DatabaseCreateTableInput): Promise<string>
  addColumn(input: DatabaseAddColumnInput): Promise<string>
  createIndex(input: DatabaseCreateIndexInput): Promise<string>
  renameTable(input: DatabaseRenameTableInput): Promise<string>
  dropObject(input: DatabaseDropObjectInput): Promise<string>
  truncateTable(id: string, schema: string | undefined, table: string): Promise<number>
  runMaintenance(id: string, action: DatabaseMaintenanceActionId): Promise<DatabaseMaintenanceResult>
  backupToFile(id: string, destinationPath: string): Promise<void>
  listHistory(): Promise<DatabaseHistoryEntry[]>
  clearHistory(): Promise<void>
  listSavedQueries(): Promise<DatabaseSavedQuery[]>
  saveQuery(input: { id?: string; name: string; sql: string; connectionId?: string }): Promise<DatabaseSavedQuery>
  deleteSavedQuery(id: string): Promise<void>
  exportResults(request: DatabaseExportRequest): Promise<void>
  discoverSqliteFiles(repoPaths: string[]): Promise<DiscoveredDatabaseFile[]>
}

/** Profile-scoped MCP server configuration, connection testing, and OAuth sign-in. */
export interface McpApi {
  /** Return configured profile MCP servers, their opengit metadata (`defaultForNewBots`), and latest known status. */
  list(options?: { probe?: boolean }): Promise<McpListResult>
  /** Create, update, or rename a profile MCP server in `agent-runtime/mcp.json`. */
  saveServer(input: McpSaveServerInput): Promise<McpServerRecord>
  /** Delete a profile MCP server and its opengit metadata. */
  deleteServer(name: string): Promise<McpListResult>
  /** Toggle whether newly created bots include this server by default. */
  setDefaultForNewBots(name: string, defaultForNewBots: boolean): Promise<McpServerRecord>
  /** Test connectivity to a configured MCP server and return discovered tools or errors. */
  testConnection(name: string): Promise<McpTestConnectionResult>
  /** Start interactive OAuth browser sign-in for an OAuth-capable HTTP MCP server. */
  signIn(name: string, options?: { timeoutSeconds?: number }): Promise<McpSignInResult>
  /** Cancel an in-progress OAuth browser sign-in for a server. */
  cancelSignIn(name: string): Promise<boolean>
  /** Remove stored OAuth credentials for a server. */
  signOut(name: string): Promise<McpSignOutResult>
}

/** Built-in loopback-only remote web server and API-key/session controls for the Bots panel. */
export interface RemoteWebApi {
  /** Return the current running status, bound port/URL, key status, and active session count. */
  status(): Promise<RemoteWebStatus>
  /** Generate (or rotate) the profile's single 256-bit API key, invalidating all active sessions. Returns the plaintext key once. */
  generateApiKey(): Promise<RemoteWebGenerateKeyResult>
  /** Revoke the profile's API key and invalidate all active sessions and live SSE streams. */
  revokeApiKey(): Promise<RemoteWebStatus>
  /** Sign out all active remote web sessions and close their SSE streams while keeping the API key. */
  signOutAll(): Promise<RemoteWebStatus>
  /** List enrolled Web Push notification devices for this profile (metadata only; never returns endpoints or keys). */
  listPushDevices(): Promise<RemoteWebPushDevicesListResult>
  /** Rename an enrolled Web Push notification device by ID. */
  renamePushDevice(deviceId: string, name: string): Promise<RemoteWebPushDeviceSummary>
  /** Unsubscribe and remove an enrolled Web Push notification device by ID. */
  removePushDevice(deviceId: string): Promise<RemoteWebPushDevicesListResult>
}

export interface NotificationsApi {
  list(): Promise<AppNotification[]>
  get(id: string): Promise<AppNotification | null>
  record(input: RecordAppNotificationInput): Promise<AppNotification>
  markRead(id: string): Promise<boolean>
  markAllRead(): Promise<number>
  remove(id: string): Promise<boolean>
  clear(): Promise<number>
}

export interface OpenGitApi {
  app: AppApi
  repo: RepoApi
  git: GitApi
  github: GitHubApi
  gitlab: GitLabApi
  azure: AzureApi
  bitbucket: BitbucketApi
  jira: JiraApi
  trello: TrelloApi
  ai: AiApi
  terminal: TerminalApi
  chat: AgentChatApi
  bots: BotsApi
  mcp: McpApi
  prompts: PromptsApi
  secrets: SecretsApi
  liveServer: LiveServerApi
  remoteWeb: RemoteWebApi
  events: EventStreamApi
  cliAgents: CliAgentsApi
  cliAgentTemplates: CliAgentTemplatesApi
  botTemplates: BotTemplatesApi
  database: DatabaseApi
  queues: QueuesApi
  jobs: JobsApi
  workflows: WorkflowsApi
  notifications: NotificationsApi
}

/**
 * Methods that change the repository. The main process reports them as busy
 * so the interface can show progress and block duplicate submissions.
 */
export const MUTATING_METHODS: ReadonlySet<string> = new Set([
  'git.stage',
  'git.stageAll',
  'git.unstage',
  'git.unstageAll',
  'git.discard',
  'git.discardAll',
  'git.ignore',
  'git.applyPatch',
  'git.commitChanges',
  'git.createBranch',
  'git.renameBranch',
  'git.deleteBranch',
  'git.checkout',
  'git.setUpstream',
  'git.moveBranch',
  'git.fastForward',
  'git.merge',
  'git.interactiveRebase',
  'git.cherryPick',
  'git.revert',
  'git.reset',
  'git.abortOperation',
  'git.continueOperation',
  'git.skipCommit',
  'git.fetch',
  'git.pull',
  'git.push',
  'git.addRemote',
  'git.removeRemote',
  'git.setRemoteUrl',
  'git.stashPush',
  'git.stashApply',
  'git.stashPop',
  'git.stashDrop',
  'git.stashEditMessage',
  'git.createTag',
  'git.deleteTag',
  'git.pushTags',
  'git.addWorktree',
  'git.removeWorktree',
  'git.pruneWorktrees',
  'git.setWorktreeLocked',
  'git.resolveConflict',
  'git.takeConflictSide',
  'git.deleteConflictedFile',
  'git.forgetRerere',
  'git.installLfs',
  'git.lfsFetch',
  'git.lfsPull',
  'git.lfsPush',
  'git.restoreRefs',
  'git.restoreWorktree',
  'git.restoreIndex',
  'git.submoduleUpdate',
  'git.addSubmodule',
  'git.initGitflow',
  'git.startGitflowBranch',
  'git.finishGitflowBranch',
  'github.forkRepository',
  'github.mergePullRequest',
  'git.generateSshKey',
  'git.storeStash',
  'repo.init',
  'repo.clone',
])

/** Human labels for busy states, keyed by method. */
export const METHOD_LABELS: Readonly<Record<string, string>> = {
  'git.fetch': 'Fetching',
  'git.pull': 'Pulling',
  'git.push': 'Pushing',
  'git.commitChanges': 'Committing',
  'git.checkout': 'Checking out',
  'git.merge': 'Merging',
  'git.interactiveRebase': 'Rebasing',
  'git.cherryPick': 'Cherry-picking',
  'git.revert': 'Reverting',
  'git.reset': 'Resetting',
  'git.stage': 'Staging',
  'git.stageAll': 'Staging',
  'git.unstage': 'Unstaging',
  'git.unstageAll': 'Unstaging',
  'git.discard': 'Discarding',
  'git.discardAll': 'Discarding',
  'git.ignore': 'Ignoring files',
  'github.forkRepository': 'Forking on GitHub',
  'github.mergePullRequest': 'Merging on GitHub',
  'git.applyPatch': 'Applying patch',
  'git.stashPush': 'Stashing',
  'git.stashApply': 'Applying stash',
  'git.stashPop': 'Popping stash',
  'git.stashDrop': 'Dropping stash',
  'git.stashEditMessage': 'Editing stash message',
  'git.clone': 'Cloning',
  'git.findMergedBranches': 'Scanning merged branches',
  'repo.clone': 'Cloning',
  'repo.init': 'Initializing',
}
