import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { AlertTriangle, Check, ChevronDown, ExternalLink, RefreshCw } from 'lucide-react'
import type { AgentConfig, AgentInfo, AppInfo, AzureAccount, AzureAccounts, AzureDeviceSignIn, CustomTerminalConfig, EditorInfo, GitHubAccount, GitHubAccounts, GitHubDeviceSignIn, JiraAccount, TerminalInfo } from '@shared/types'
import { normalizeJiraBaseUrl } from '@shared/jira'
import {
  AUTO_FETCH_INTERVALS,
  conflictPreventionFor,
  DEFAULT_BOTS_SETTINGS,
  listIanaTimezones,
  LIVE_SERVER_PREFERRED_PORT,
  normalizeConflictPrevention,
  normalizeConflictRepoKey,
  normalizeIanaTimezone,
  normalizeUserContextAboutMe,
  normalizeUserContextName,
  parseBaseBranchPatternsText,
  PREVIEW_FEATURES,
  USER_CONTEXT_ABOUT_MAX_CHARS,
  USER_CONTEXT_NAME_MAX_CHARS,
  visibleGraphColumnCount,
  type GraphColumnKey,
} from '@shared/settings'
import { DEFAULT_IGNORED_ARTIFACT_PATTERNS, parseIgnoredArtifactPatternsText } from '@shared/worktreeStatus'
import { parseMessageCollapseMaxLinesInput } from '@shared/messageCollapse'
import { AGENTS, type AgentDef } from '@shared/agents'
import { resolveOpenCodeModelSelector } from '@shared/opencodeConfig'
import { CUSTOM_TERMINAL } from '@shared/terminals'
import { DEFAULT_PROFILE, profileIdentity } from '@shared/profiles'
import { DEFAULT_GITFLOW, type Branch, type DiffToolInfo, type GitflowConfig, type HookInfo, type Ref, type Remote, type SigningConfig, type SigningKey, type SshKey } from '@opengit/core'
import { describeDefaultBranch, type DefaultBranchResolution } from '@shared/defaultBranch'
import { api, errorMessage } from '@renderer/api/client'
import { useApp, type Tab } from '@renderer/state/appStore'
import { toast } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { FilterableSelect, Select, TextArea, TextField, Toggle } from '@renderer/ui/Field'
import { EmptyState, SegmentedControl } from '@renderer/ui/Misc'
import { prompt } from '@renderer/ui/prompt'
import { confirm } from '@renderer/ui/confirm'
import { baseName } from '@renderer/util/format'
import { cx } from '@renderer/util/cx'
import { openExternalUrl } from '@renderer/util/externalLinks'
import { samePath } from '@renderer/util/paths'
import { refreshStoresForRepo } from '@renderer/state/actions/branch'
import { copyText } from '@renderer/state/actions/repository'
import { refNameError } from '@renderer/util/refs'
import { platform } from '@renderer/util/platform'
import { editProfile, newProfile, openProfileWindow, removeProfile, switchProfile } from '@renderer/state/actions/profiles'
import { checkForUpdatesNow, latestReleaseUrl, openLatestRelease, promptUpdateAction, setAutoUpdateEnabled, setReceiveReleaseCandidatesEnabled } from '@renderer/state/actions/updater'
import { AgentPluginList, PLUGINS_HINT } from '@renderer/panels/AgentPlugins'
import { AiPreferences } from '@renderer/panels/AiPreferences'
import { BotTemplatesPreferences } from '@renderer/panels/BotTemplatesPreferences'
import { CliAgentTemplatesPreferences } from '@renderer/panels/CliAgentTemplatesPreferences'
import { McpPreferences } from '@renderer/panels/McpPreferences'
import { NotificationPreferences } from '@renderer/panels/NotificationPreferences'
import { PromptsPreferences } from '@renderer/panels/PromptsPreferences'
import { RemoteAccessPreferences } from '@renderer/panels/RemoteAccessPreferences'
import { SecretsPreferences } from '@renderer/panels/SecretsPreferences'
import { AboutContent } from '@renderer/shell/AboutContent'
import '../styles/preferences.css'

type SectionId = 'general' | 'profiles' | 'graph' | 'diffs' | 'git' | 'tools' | 'config' | 'hooks' | 'lfs' | 'gitflow' | 'conflict-prevention' | 'signing' | 'github' | 'azure' | 'jira' | 'ssh' | 'ai' | 'agents' | 'cli-agent-templates' | 'bots' | 'bot-templates' | 'notifications' | 'remote-access' | 'mcp' | 'prompts' | 'secrets' | 'workspaces' | 'preview' | 'about'

/** Sections marked `repo` act on the selected or most recently opened repository. */
export const PREFERENCES_NAV: { id: SectionId; label: string; repo?: boolean }[] = [
  { id: 'general', label: 'General' },
  { id: 'profiles', label: 'Profiles' },
  { id: 'graph', label: 'Commit graph' },
  { id: 'diffs', label: 'Diffs' },
  { id: 'git', label: 'Git' },
  { id: 'tools', label: 'Terminal and editor' },
  { id: 'config', label: 'Git configuration', repo: true },
  { id: 'hooks', label: 'Git hooks', repo: true },
  { id: 'lfs', label: 'Git LFS', repo: true },
  { id: 'gitflow', label: 'Gitflow', repo: true },
  { id: 'conflict-prevention', label: 'Conflict Prevention', repo: true },
  { id: 'signing', label: 'Commit signing', repo: true },
  { id: 'github', label: 'GitHub' },
  { id: 'azure', label: 'Azure DevOps' },
  { id: 'jira', label: 'Jira' },
  { id: 'ssh', label: 'SSH' },
  { id: 'ai', label: 'AI' },
  { id: 'agents', label: 'Agents' },
  { id: 'cli-agent-templates', label: 'CLI Agent Templates' },
  { id: 'bot-templates', label: 'Bot Templates' },
  { id: 'bots', label: 'Bots' },
  { id: 'notifications', label: 'Notifications' },
  { id: 'remote-access', label: 'Remote Access' },
  { id: 'mcp', label: 'MCP' },
  { id: 'prompts', label: 'Prompts' },
  { id: 'secrets', label: 'Secrets' },
  { id: 'workspaces', label: 'Workspaces' },
  { id: 'preview', label: 'Preview features' },
  { id: 'about', label: 'About' },
]

const NAV = PREFERENCES_NAV

function Page({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="og-pref__page" data-testid={`preferences-${title.toLowerCase().replace(/\s+/g, '-')}`}>
      <h1>{title}</h1>
      {children}
    </div>
  )
}

function Group({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <section className="og-pref__group">
      {title && <h2>{title}</h2>}
      {children}
    </section>
  )
}

function Row({ label, hint, children }: { label: ReactNode; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="og-pref__row">
      <div className="og-pref__label">
        <div>{label}</div>
        {hint && <div className="og-hint">{hint}</div>}
      </div>
      <div className="og-pref__control">{children}</div>
    </div>
  )
}

function SwitchRow({
  label,
  hint,
  value,
  disabled,
  testId,
  onChange,
}: {
  label: string
  hint?: string
  value: boolean
  disabled?: boolean
  testId?: string
  onChange: (value: boolean) => void
}) {
  return (
    <Row label={label} hint={hint}>
      <Toggle checked={value} disabled={disabled} testId={testId} onChange={onChange} label={label} />
    </Row>
  )
}

/** Theme, text size, startup and confirmations. */
function GeneralSection() {
  const settings = useApp((state) => state.settings)
  const update = useApp((state) => state.updateSettings)
  const updateState = useApp((state) => state.updateState)

  const oneClickUpdates = settings.previewFeatures.oneClickUpdates
  const autoUpdateDisabled = updateState.status === 'disabled' || Boolean(updateState.manualOnly) || !oneClickUpdates
  const rcDisabled = updateState.status === 'disabled'
  const disabledByEnv = updateState.disabledReason === 'env'
  const autoUpdateHint =
    updateState.status === 'disabled'
      ? disabledByEnv
        ? 'Automatic updates are disabled by environment configuration.'
        : 'Automatic updates are disabled in development builds.'
      : updateState.manualOnly
        ? 'This install format checks for updates automatically and opens the releases page when you choose to update.'
        : !oneClickUpdates
          ? 'Enable "One-click updates" in Preview features to download and install updates in-app. When off, opengit links to the latest GitHub release.'
          : 'Downloads new versions quietly in the background across all profiles. Installing always waits for you to click Update and confirm.'
  const rcHint =
    updateState.status === 'disabled'
      ? disabledByEnv
        ? 'Release candidate updates are disabled by environment configuration.'
        : 'Release candidate updates are disabled in development builds.'
      : 'Receive prerelease builds (for example, 0.2.0-rc.1) for testing across all profiles. Turning this off returns to stable on the next stable release without downgrading.'

  const updateStatusLabel = (() => {
    switch (updateState.status) {
      case 'disabled':
        return disabledByEnv ? 'Updates disabled by environment configuration' : 'Updates disabled in development builds'
      case 'checking':
        return 'Checking for updates…'
      case 'downloading':
        return `Downloading ${updateState.version ? `opengit ${updateState.version}` : 'update'}… ${updateState.percent ?? 0}%`
      case 'downloaded':
        return `${updateState.version ? `opengit ${updateState.version}` : 'Update'} is ready to install`
      case 'installing':
        return updateState.version ? `Installing opengit ${updateState.version}…` : 'Installing update…'
      case 'available':
        return updateState.version ? `Update ${updateState.version} available` : 'Update available'
      case 'up-to-date':
        return "You're up to date"
      case 'rolled-back': {
        const prefix =
          updateState.failedVersion && updateState.previousVersion
            ? `Update to ${updateState.failedVersion} failed; rolled back to ${updateState.previousVersion}`
            : updateState.previousVersion
              ? `Update failed; rolled back to ${updateState.previousVersion}`
              : 'Update failed; rolled back to previous version'
        return updateState.error ? `${prefix}: ${updateState.error}` : prefix
      }
      case 'error': {
        const label = updateState.version ? 'Update failed' : 'Update check failed'
        return updateState.error ? `${label}: ${updateState.error}` : label
      }
      default:
        return 'Checks GitHub Releases automatically for new versions.'
    }
  })()
  return (
    <Page title="General">
      <Row label="Theme" hint="Applies to the whole interface.">
        <SegmentedControl
          label="Theme"
          value={settings.theme}
          onChange={(theme) => void update({ theme })}
          options={[
            { value: 'dark', label: 'Dark' },
            { value: 'light', label: 'Light' },
          ]}
        />
      </Row>
      <Row label="Text size" hint="Size of the monospaced text in diffs and file views.">
        <SegmentedControl
          label="Text size"
          value={settings.uiScale}
          onChange={(uiScale) => void update({ uiScale })}
          options={[
            { value: 'sm', label: 'Small' },
            { value: 'md', label: 'Medium' },
            { value: 'lg', label: 'Large' },
          ]}
        />
      </Row>
      <Group title="Startup">
        <SwitchRow label="Start in the Launchpad" hint="When no repository is open at launch." value={settings.startInLaunchpad} onChange={(startInLaunchpad) => void update({ startInLaunchpad })} />
        <SwitchRow label="Reopen the repositories from last time" value={settings.reopenLastTabs} onChange={(reopenLastTabs) => void update({ reopenLastTabs })} />
      </Group>
      <Group title="Confirmations">
        <SwitchRow label="Ask before discarding changes" hint="Unstaged changes cannot be recovered once discarded." value={settings.confirmDiscardAll} onChange={(confirmDiscardAll) => void update({ confirmDiscardAll })} />
        <SwitchRow label="Ask before force pushing" hint="A force push discards commits on the remote branch." value={settings.confirmForcePush} onChange={(confirmForcePush) => void update({ confirmForcePush })} />
        <SwitchRow
          label="Extended activity log"
          hint="Record every git call the app makes in the activity log, not only the operations it starts. Useful when something goes wrong."
          value={settings.extendedActivityLog}
          onChange={(extendedActivityLog) => void update({ extendedActivityLog })}
        />
      </Group>
      <Group title="Live Server">
        <SwitchRow
          label={`Use preferred port (${LIVE_SERVER_PREFERRED_PORT})`}
          hint={`Scan upward from port ${LIVE_SERVER_PREFERRED_PORT} instead of binding a random ephemeral port. Keeps a predictable URL for newly started servers, but browser state scoped to that origin (service workers, caches, cookies, localStorage, IndexedDB) may carry over between projects.`}
          value={settings.liveServerUsePreferredPort}
          onChange={(liveServerUsePreferredPort) => void update({ liveServerUsePreferredPort })}
        />
      </Group>
      <Group title="Updates">
        <SwitchRow
          label="Download updates automatically"
          hint={autoUpdateHint}
          value={updateState.autoUpdate}
          disabled={autoUpdateDisabled}
          onChange={(enabled) => void setAutoUpdateEnabled(enabled)}
        />
        <SwitchRow
          label="Receive release candidates"
          hint={rcHint}
          value={updateState.receiveReleaseCandidates}
          disabled={rcDisabled}
          onChange={(enabled) => void setReceiveReleaseCandidatesEnabled(enabled)}
        />
        <Row label="Application updates" hint={updateStatusLabel}>
          <div className="og-pref__inline">
            {oneClickUpdates && updateState.status === 'downloaded' && (
              <Button variant="primary" size="sm" onClick={() => void promptUpdateAction()}>
                Restart now
              </Button>
            )}
            {updateState.status === 'available' &&
              (oneClickUpdates ? (
                <Button variant="primary" size="sm" onClick={() => void promptUpdateAction()}>
                  {updateState.manualOnly ? 'Open releases page' : 'Update now'}
                </Button>
              ) : (
                <a
                  href={latestReleaseUrl(updateState)}
                  target="_blank"
                  rel="noreferrer"
                  draggable={false}
                  className="og-link og-pref__release-link"
                  data-testid="preferences-release-link"
                  onClick={(event) => {
                    event.preventDefault()
                    void openLatestRelease()
                  }}
                >
                  <span>{updateState.version ? `Latest release (v${updateState.version.replace(/^[vV]/, '')})` : 'Latest release'}</span>
                  <ExternalLink className="og-pref__release-link-icon" aria-hidden />
                </a>
              ))}
            <Button
              size="sm"
              disabled={updateState.status === 'checking' || updateState.status === 'downloading' || updateState.status === 'installing'}
              onClick={checkForUpdatesNow}
            >
              Check for updates now
            </Button>
          </div>
        </Row>
      </Group>
    </Page>
  )
}

const GRAPH_COLUMN_SWITCHES: readonly { key: GraphColumnKey; label: string }[] = [
  { key: 'showRefs', label: 'Show branch / tag' },
  { key: 'showGraph', label: 'Show graph' },
  { key: 'showMessage', label: 'Show commit message' },
  { key: 'showAuthor', label: 'Show author' },
  { key: 'showDate', label: 'Show date' },
  { key: 'showSha', label: 'Show SHA' },
]

function GraphSection() {
  const graph = useApp((state) => state.settings.graph)
  const update = useApp((state) => state.updateSettings)
  const set = (patch: Partial<typeof graph>) => void update({ graph: patch })
  const visibleColumns = visibleGraphColumnCount(graph)
  return (
    <Page title="Commit graph">
      <Group title="Labels">
        <SwitchRow label="Show remote branches" value={graph.showRemoteBranches} onChange={(showRemoteBranches) => set({ showRemoteBranches })} />
        <SwitchRow label="Show tags" value={graph.showTags} onChange={(showTags) => set({ showTags })} />
        <SwitchRow label="Show stashes" value={graph.showStashes} onChange={(showStashes) => set({ showStashes })} />
        <SwitchRow label="Show HEAD refs" hint="Labels such as origin/HEAD." value={graph.showHeadRefs} onChange={(showHeadRefs) => set({ showHeadRefs })} />
        <SwitchRow
          label="Colour branches by lane"
          hint="Use each lane's colour with darker shades for older branches and tags on the same lane. Turn off for stable per-branch colours."
          value={graph.colorByLane}
          onChange={(colorByLane) => set({ colorByLane })}
        />
      </Group>
      <Group title="Columns">
        {GRAPH_COLUMN_SWITCHES.map(({ key, label }) => (
          <SwitchRow
            key={key}
            label={label}
            value={graph[key]}
            disabled={graph[key] && visibleColumns <= 1}
            onChange={(value) => set({ [key]: value })}
          />
        ))}
        <SwitchRow
          label="Compact graph column"
          hint="Draw commits as compact dots on narrower lanes instead of author avatars."
          value={graph.compactGraph}
          onChange={(compactGraph) => set({ compactGraph })}
        />
        <SwitchRow label="Use the author date" hint="Otherwise the date the commit was last rewritten is shown." value={graph.useAuthorDate} onChange={(useAuthorDate) => set({ useAuthorDate })} />
        <SwitchRow label="Show relative dates" hint='"2 hours ago" instead of the full date.' value={graph.relativeDates} onChange={(relativeDates) => set({ relativeDates })} />
      </Group>
      <Group title="History">
        <Row label="Commits loaded at a time" hint="More history loads as you scroll down.">
          <Select
            aria-label="Commits loaded at a time"
            value={String(graph.pageSize)}
            onChange={(event) => set({ pageSize: Number(event.target.value) })}
            options={[200, 500, 1000, 2000, 5000].map((size) => ({ value: String(size), label: `${size} commits` }))}
          />
        </Row>
      </Group>
    </Page>
  )
}

function DiffsSection() {
  const settings = useApp((state) => state.settings)
  const update = useApp((state) => state.updateSettings)
  return (
    <Page title="Diffs">
      <Row label="Default layout" hint="Each diff view can switch between them.">
        <SegmentedControl
          label="Default layout"
          value={settings.diffLayout}
          onChange={(diffLayout) => void update({ diffLayout })}
          options={[
            { value: 'hunk', label: 'Hunk' },
            { value: 'inline', label: 'Inline' },
            { value: 'split', label: 'Split' },
          ]}
        />
      </Row>
      <SwitchRow label="Highlight changed words" hint="Marks the words that differ within a changed line." value={settings.wordDiff} onChange={(wordDiff) => void update({ wordDiff })} />
      <SwitchRow label="Ignore whitespace changes" value={settings.ignoreWhitespace} onChange={(ignoreWhitespace) => void update({ ignoreWhitespace })} />
      <SwitchRow label="Wrap long lines" hint="Break long lines to fit the width of the diff." value={settings.diffWordWrap} onChange={(diffWordWrap) => void update({ diffWordWrap })} />
      <Row label="Context lines" hint="Unchanged lines shown around each change in the hunk view.">
        <Select
          aria-label="Context lines"
          value={String(settings.contextLines)}
          onChange={(event) => void update({ contextLines: Number(event.target.value) })}
          options={[3, 5, 10, 25, 50].map((lines) => ({ value: String(lines), label: `${lines} lines` }))}
        />
      </Row>
    </Page>
  )
}

function defaultBranchSourceLabel(resolution: DefaultBranchResolution): string {
  switch (resolution.source) {
    case 'override':
      return 'repository override'
    case 'gitflow':
      return 'from Gitflow'
    case 'remote-head':
      return 'from remote HEAD'
    case 'fallback':
      return 'automatic fallback'
    case 'current':
      return 'current branch'
    case 'none':
      return 'none detected'
  }
}

function GitSection({ repoPath }: { repoPath?: string }) {
  const settings = useApp((state) => state.settings)
  const info = useApp((state) => state.info)
  const repoStore = useApp((state) => (repoPath ? state.repoStores[repoPath] : undefined))
  const update = useApp((state) => state.updateSettings)
  const [gitPath, setGitPath] = useState(settings.gitPath)
  const [recheckingGit, setRecheckingGit] = useState(false)
  const [rerereEnabled, setRerereEnabled] = useState(false)
  const [conflictStyle, setConflictStyle] = useState<'merge' | 'diff3' | 'zdiff3'>('merge')
  const [defaultBranchOverride, setDefaultBranchOverride] = useState<string | null>(() => {
    const state = repoStore?.getState()
    return state?.loaded ? state.defaultBranchOverride : null
  })
  const [repoBranches, setRepoBranches] = useState<Branch[]>(() => {
    const state = repoStore?.getState()
    return state?.loaded ? state.branches : []
  })
  const [repoRefs, setRepoRefs] = useState<Ref[]>(() => {
    const state = repoStore?.getState()
    return state?.loaded ? state.refs : []
  })
  const [repoRemotes, setRepoRemotes] = useState<Remote[]>(() => {
    const state = repoStore?.getState()
    return state?.loaded ? state.remotes : []
  })
  const [repoGitflow, setRepoGitflow] = useState<GitflowConfig | null>(() => {
    const state = repoStore?.getState()
    return state?.loaded ? state.gitflow : null
  })
  const [savingDefaultBranch, setSavingDefaultBranch] = useState(false)

  useEffect(() => setGitPath(settings.gitPath), [settings.gitPath])

  useEffect(() => {
    if (!repoPath) return
    let cancelled = false
    void Promise.all([
      api.git.getConfig(repoPath, 'rerere.enabled').catch(() => null),
      api.git.getConfig(repoPath, 'merge.conflictStyle').catch(() => null),
      api.git.defaultBranchOverride(repoPath).catch(() => null),
      api.git.branches(repoPath).catch(() => [] as Branch[]),
      api.git.refs(repoPath).catch(() => [] as Ref[]),
      api.git.remotes(repoPath).catch(() => [] as Remote[]),
      api.git.gitflowConfig(repoPath).catch(() => null),
    ]).then(([rerere, style, override, branches, refs, remotes, gitflow]) => {
      if (cancelled) return
      setRerereEnabled(/^(true|1|yes)$/i.test((rerere ?? '').trim()))
      const normalized = (style ?? '').trim().toLowerCase()
      setConflictStyle(normalized === 'diff3' || normalized === 'zdiff3' ? normalized : 'merge')
      setDefaultBranchOverride(override)
      setRepoBranches(branches)
      setRepoRefs(refs)
      setRepoRemotes(remotes)
      setRepoGitflow(gitflow)
    })
    return () => {
      cancelled = true
    }
  }, [repoPath])

  useEffect(() => {
    if (!repoStore) return
    let prev = repoStore.getState()
    if (prev.loaded) {
      setDefaultBranchOverride(prev.defaultBranchOverride)
      setRepoBranches(prev.branches)
      setRepoRefs(prev.refs)
      setRepoRemotes(prev.remotes)
      setRepoGitflow(prev.gitflow)
    }
    return repoStore.subscribe((state) => {
      if (!state.loaded) {
        prev = state
        return
      }
      if (state.defaultBranchOverride !== prev.defaultBranchOverride) setDefaultBranchOverride(state.defaultBranchOverride)
      if (state.branches !== prev.branches) setRepoBranches(state.branches)
      if (state.refs !== prev.refs) setRepoRefs(state.refs)
      if (state.remotes !== prev.remotes) setRepoRemotes(state.remotes)
      if (state.gitflow !== prev.gitflow) setRepoGitflow(state.gitflow)
      prev = state
    })
  }, [repoStore])

  const updateRepoConfig = async (key: string, value: string) => {
    if (!repoPath) return
    await api.git.setConfig(repoPath, key, value, { scope: 'local' })
  }

  const updateDefaultBranch = async (next: string | null) => {
    if (!repoPath || savingDefaultBranch) return
    setSavingDefaultBranch(true)
    try {
      await api.git.setDefaultBranchOverride(repoPath, next)
      const persisted = await api.git.defaultBranchOverride(repoPath).catch(() => next)
      setDefaultBranchOverride(persisted)
      refreshStoresForRepo(repoPath)
    } catch (error) {
      toast('error', next ? `Could not set default branch to "${next}"` : 'Could not clear default branch override', errorMessage(error))
    } finally {
      setSavingDefaultBranch(false)
    }
  }

  const resolution = useMemo(
    () =>
      describeDefaultBranch({
        branches: repoBranches,
        refs: repoRefs,
        remotes: repoRemotes,
        gitflow: repoGitflow,
        defaultBranchOverride,
      }),
    [repoBranches, repoRefs, repoRemotes, repoGitflow, defaultBranchOverride],
  )

  const defaultBranchOptions = useMemo(() => {
    const autoLabel = resolution.autoBranch ? `Auto (${resolution.autoBranch})` : 'Auto'
    const options: { value: string; label: string }[] = [{ value: '', label: autoLabel }]
    const seen = new Set<string>()
    if (resolution.override && resolution.overrideStale) {
      seen.add(resolution.override)
      options.push({ value: resolution.override, label: `${resolution.override} (missing)` })
    }
    const localNames = [...new Set(repoBranches.filter((branch) => branch.isLocal).map((branch) => branch.name))].sort((a, b) => a.localeCompare(b))
    const remoteNames = [...new Set(repoBranches.filter((branch) => branch.isRemote).map((branch) => branch.shortName))].sort((a, b) =>
      a.localeCompare(b),
    )
    for (const name of [...localNames, ...remoteNames]) {
      if (seen.has(name)) continue
      seen.add(name)
      options.push({ value: name, label: name })
    }
    return options
  }, [repoBranches, resolution])

  const defaultBranchHint = (
    <>
      <span>
        {resolution.branch
          ? `Effective branch: ${resolution.branch} (${defaultBranchSourceLabel(resolution)}).`
          : 'No branch detected yet. Override sets opengit.defaultBranch locally without changing remote HEAD.'}
      </span>
      {resolution.overrideStale && resolution.override && (
        <div className="og-pref__warning" data-testid="preferences-default-branch-stale">
          Configured override &ldquo;{resolution.override}&rdquo; does not match any local or remote branch; falling back to{' '}
          {resolution.autoBranch ?? 'automatic detection'}.
        </div>
      )}
    </>
  )

  const gitStatusHint = (() => {
    const gs = info?.gitStatus
    if (!gs) return undefined
    if (gs.status === 'ok') {
      return <span data-testid="preferences-git-status">Using {gs.version} at {gs.path}</span>
    }
    if (gs.status === 'unsupported-version') {
      return (
        <span className="og-pref__warning" data-testid="preferences-git-status">
          {gs.version} at {gs.path} — requires Git {gs.minVersion} or newer.
        </span>
      )
    }
    if (gs.status === 'invalid-custom-path') {
      return (
        <span className="og-pref__error" data-testid="preferences-git-status">
          Configured Git executable is invalid.{gs.detail ? ` ${gs.detail}` : ''}
        </span>
      )
    }
    if (gs.status === 'error') {
      return (
        <span className="og-pref__error" data-testid="preferences-git-status">
          Could not run Git.{gs.detail ? ` ${gs.detail}` : ''}
        </span>
      )
    }
    return (
      <span className="og-pref__error" data-testid="preferences-git-status">
        Git not found.{gs.detail ? ` ${gs.detail}` : ''}
      </span>
    )
  })()

  const handleRecheckGit = async () => {
    if (recheckingGit) return
    setRecheckingGit(true)
    try {
      const trimmed = gitPath.trim()
      if (trimmed !== settings.gitPath) {
        await update({ gitPath: trimmed })
      } else {
        await useApp.getState().recheckGit()
      }
    } finally {
      setRecheckingGit(false)
    }
  }

  const commitGitPath = () => {
    const trimmed = gitPath.trim()
    if (trimmed !== settings.gitPath) void update({ gitPath: trimmed })
  }

  return (
    <Page title="Git">
      <Row label="Pull strategy" hint="How a pull integrates the upstream branch by default.">
        <SegmentedControl
          label="Pull strategy"
          value={settings.defaultPull}
          onChange={(defaultPull) => void update({ defaultPull })}
          options={[
            { value: 'merge', label: 'Merge' },
            { value: 'rebase', label: 'Rebase' },
          ]}
        />
      </Row>
      <SwitchRow
        label="Fetch automatically"
        hint="Keeps remote branches up to date while a repository is open."
        value={settings.autoFetch}
        onChange={(autoFetch) => void update({ autoFetch })}
      />
      <Row label="Fetch every" hint="How often the automatic fetch runs.">
        <Select
          aria-label="Fetch interval"
          value={String(settings.autoFetchInterval)}
          onChange={(event) => void update({ autoFetchInterval: Number(event.target.value) })}
          options={AUTO_FETCH_INTERVALS.map((minutes) => ({ value: String(minutes), label: minutes < 60 ? `${minutes} minutes` : `${minutes / 60} hour${minutes > 60 ? 's' : ''}` }))}
        />
      </Row>
      <SwitchRow label="Prune on fetch" hint="Deletes remote-tracking branches that no longer exist on the remote." value={settings.pruneOnFetch} onChange={(pruneOnFetch) => void update({ pruneOnFetch })} />
      <SwitchRow
        label="Enable proactive conflict detection with target branch"
        hint="Check the active branch against its target branch for potential merge conflicts across all repositories."
        value={settings.predictTargetConflicts}
        onChange={(predictTargetConflicts) => void update({ predictTargetConflicts })}
      />
      <SwitchRow
        label="Smart amend hint"
        hint="Default to amending HEAD in the commit panel when it is your own most recent unpushed commit."
        value={settings.smartAmendHint}
        onChange={(smartAmendHint) => void update({ smartAmendHint })}
      />
      <Row label="Git executable" hint={gitStatusHint}>
        <div className="og-pref__git-control">
          <TextField
            mono
            aria-label="Git executable"
            data-testid="preferences-git-path"
            placeholder="Leave empty to use the git on PATH"
            value={gitPath}
            onChange={(event) => setGitPath(event.target.value)}
            onBlur={commitGitPath}
            onKeyDown={(event) => {
              if (event.key === 'Enter') commitGitPath()
            }}
            pick={{
              kind: 'file',
              title: 'Choose Git executable',
              filters: info?.platform === 'win32' ? [{ name: 'Git executable', extensions: ['exe', 'cmd', 'bat'] }] : undefined,
              onPicked: (chosen) => {
                setGitPath(chosen)
                void update({ gitPath: chosen.trim() })
              },
            }}
          />
          <div className="og-pref__inline">
            <Button
              size="sm"
              icon={RefreshCw}
              disabled={recheckingGit}
              data-testid="preferences-git-recheck"
              onClick={() => void handleRecheckGit()}
            >
              {recheckingGit ? 'Checking…' : 'Re-check'}
            </Button>
            {(gitPath.trim() || settings.gitPath) && (
              <Button
                size="sm"
                data-testid="preferences-git-clear"
                onClick={() => {
                  setGitPath('')
                  void update({ gitPath: '' })
                }}
              >
                Clear
              </Button>
            )}
          </div>
        </div>
      </Row>
      {repoPath && (
        <>
          <Row label="Default branch" hint={defaultBranchHint}>
            <div className="og-pref__inline og-pref__default-branch">
              <FilterableSelect
                aria-label="Default branch"
                data-testid="preferences-default-branch"
                value={resolution.override ?? ''}
                options={defaultBranchOptions}
                filterPlaceholder="Filter branches…"
                disabled={savingDefaultBranch}
                onChange={(next) => void updateDefaultBranch(next || null)}
              />
              {resolution.override && (
                <Button
                  size="sm"
                  data-testid="preferences-default-branch-clear"
                  disabled={savingDefaultBranch}
                  onClick={() => void updateDefaultBranch(null)}
                >
                  Clear
                </Button>
              )}
            </div>
          </Row>
          <SwitchRow
            label="Reuse recorded resolutions (git rerere)"
            hint="Remember how conflicts are resolved in this repository and replay them in future merges or rebases."
            value={rerereEnabled}
            onChange={(next) => {
              setRerereEnabled(next)
              void updateRepoConfig('rerere.enabled', next ? 'true' : 'false')
            }}
          />
          <Row label="Conflict marker style" hint="diff3 and zdiff3 include the common ancestor (Base) in git conflict markers for this repository.">
            <SegmentedControl
              label="Conflict marker style"
              value={conflictStyle}
              onChange={(next) => {
                setConflictStyle(next)
                void updateRepoConfig('merge.conflictStyle', next)
              }}
              options={[
                { value: 'merge', label: 'merge' },
                { value: 'diff3', label: 'diff3' },
                { value: 'zdiff3', label: 'zdiff3' },
              ]}
            />
          </Row>
        </>
      )}
    </Page>
  )
}

function ToolsSection({ repoPath }: { repoPath?: string }) {
  const settings = useApp((state) => state.settings)
  const update = useApp((state) => state.updateSettings)
  const [terminals, setTerminals] = useState<TerminalInfo[]>([])
  const [editors, setEditors] = useState<EditorInfo[]>([])
  const [diffTools, setDiffTools] = useState<DiffToolInfo[]>([])
  const [customCommand, setCustomCommand] = useState(settings.customTerminal.command)
  const [customArgs, setCustomArgs] = useState(settings.customTerminal.args)
  const [customCommandArgs, setCustomCommandArgs] = useState(settings.customTerminal.commandArgs)
  // A tool set up in a repository's own config is listed when that repository is open.
  useEffect(() => {
    void api.app.listTerminals().then(setTerminals)
    void api.app.listEditors().then(setEditors)
  }, [])
  useEffect(() => {
    void api.git.diffTools(repoPath).then(setDiffTools)
  }, [repoPath])
  useEffect(() => {
    setCustomCommand(settings.customTerminal.command)
    setCustomArgs(settings.customTerminal.args)
    setCustomCommandArgs(settings.customTerminal.commandArgs)
  }, [settings.customTerminal.command, settings.customTerminal.args, settings.customTerminal.commandArgs])
  const saveCustom = (patch: Partial<CustomTerminalConfig> = {}) => {
    const next: CustomTerminalConfig = {
      command: (patch.command ?? customCommand).trim(),
      args: (patch.args ?? customArgs).trim(),
      commandArgs: (patch.commandArgs ?? customCommandArgs).trim(),
    }
    if (
      next.command !== settings.customTerminal.command ||
      next.args !== settings.customTerminal.args ||
      next.commandArgs !== settings.customTerminal.commandArgs
    ) {
      void update({ customTerminal: next })
    }
  }
  const terminalOptions = [
    ...terminals.map((terminal) => ({
      value: terminal.id,
      label: terminal.available ? terminal.name : `${terminal.name} (not installed)`,
      disabled: !terminal.available && terminal.id !== settings.terminal,
    })),
    ...(settings.terminal &&
    settings.terminal !== CUSTOM_TERMINAL &&
    !terminals.some((terminal) => terminal.id === settings.terminal)
      ? [{ value: settings.terminal, label: settings.terminal }]
      : []),
    { value: CUSTOM_TERMINAL, label: 'Custom…' },
  ]
  const showCustomTerminal = settings.terminal === CUSTOM_TERMINAL
  // A tool chosen before stays listed, even where git does not know it.
  const toolOptions = [
    { value: '', label: 'The one git’s config names (diff.tool, merge.tool)' },
    ...diffTools.map((tool) => ({ value: tool.id, label: tool.available ? tool.name : `${tool.name} (not installed)`, disabled: !tool.available })),
    ...(settings.diffTool && !diffTools.some((tool) => tool.id === settings.diffTool) ? [{ value: settings.diffTool, label: settings.diffTool }] : []),
  ]
  return (
    <Page title="Terminal and editor">
      <SwitchRow
        label="Use the built-in terminal"
        hint="The Terminal button, the View menu and the terminal shortcut show a terminal inside opengit. Turn this off to open the application below instead."
        value={settings.terminalInApp}
        onChange={(terminalInApp) => void update({ terminalInApp })}
      />
      <Row label="External terminal" hint={settings.terminalInApp ? 'Opened from the Terminal button’s menu, and by “Open in an external terminal”.' : 'Opened by the Terminal button, the View menu and the terminal shortcut.'}>
        <Select
          aria-label="Terminal"
          value={settings.terminal}
          onChange={(event) => void update({ terminal: event.target.value })}
          options={terminalOptions}
        />
      </Row>
      {showCustomTerminal && (
        <Group title="Custom terminal">
          <Row label="Command" hint="Executable name on PATH, full path, or macOS .app bundle.">
            <TextField
              mono
              aria-label="Custom terminal command"
              data-testid="custom-terminal-command"
              placeholder="kitty or /Applications/kitty.app"
              value={customCommand}
              onChange={(event) => setCustomCommand(event.target.value)}
              onBlur={() => saveCustom()}
              onKeyDown={(event) => {
                if (event.key === 'Enter') event.currentTarget.blur()
              }}
              pick={{
                kind: 'file',
                title: 'Choose a terminal executable',
                onPicked: (chosen) => {
                  setCustomCommand(chosen)
                  saveCustom({ command: chosen })
                },
              }}
            />
          </Row>
          <Row label="Arguments" hint="Used when opening a folder. Supports {cwd}.">
            <TextField
              mono
              aria-label="Custom terminal arguments"
              data-testid="custom-terminal-args"
              placeholder="--working-directory {cwd}"
              value={customArgs}
              onChange={(event) => setCustomArgs(event.target.value)}
              onBlur={() => saveCustom()}
              onKeyDown={(event) => {
                if (event.key === 'Enter') event.currentTarget.blur()
              }}
            />
          </Row>
          <Row label="Command arguments" hint="Used when running a command. Supports {cwd} and {command}.">
            <TextField
              mono
              aria-label="Custom terminal command arguments"
              data-testid="custom-terminal-command-args"
              placeholder="--working-directory {cwd} -e {command}"
              value={customCommandArgs}
              onChange={(event) => setCustomCommandArgs(event.target.value)}
              onBlur={() => saveCustom()}
              onKeyDown={(event) => {
                if (event.key === 'Enter') event.currentTarget.blur()
              }}
            />
          </Row>
        </Group>
      )}
      <Row label="Editor" hint="Used by “Open in editor” on files.">
        <Select
          aria-label="Editor"
          value={settings.editor}
          onChange={(event) => void update({ editor: event.target.value })}
          options={editors.map((editor) => ({ value: editor.id, label: editor.available ? editor.name : `${editor.name} (not installed)`, disabled: !editor.available }))}
        />
      </Row>
      <Row label="Diff and merge tool" hint={`Opened by ${platform() === 'darwin' ? '⌘' : 'Ctrl+'}D on the file on show: its changes in the diff tool, or a file in conflict in the merge tool. git starts it, as \`git difftool\` and \`git mergetool\` would.`}>
        <Select aria-label="Diff tool" value={settings.diffTool} onChange={(event) => void update({ diffTool: event.target.value })} options={toolOptions} />
      </Row>
    </Page>
  )
}

/** View and edit global or repository-level git configuration. */
function ConfigSection({ repoPath }: { repoPath: string }) {
  const [scope, setScope] = useState<'global' | 'local'>('local')
  const [entries, setEntries] = useState<{ key: string; value: string; file?: string }[] | null>(null)
  const [error, setError] = useState('')
  const [filter, setFilter] = useState('')

  const load = async () => {
    setEntries(null)
    setError('')
    try {
      setEntries(await api.git.listConfig(repoPath, { scope }))
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }
  useEffect(() => void load(), [repoPath, scope])

  const save = async (key: string, value: string | null) => {
    try {
      await api.git.setConfig(repoPath, key, value, { scope })
      await load()
    } catch (cause) {
      toast('error', 'Could not save the setting', errorMessage(cause))
    }
  }

  const add = async () => {
    const result = await prompt<{ key: string; value: string }>({
      title: `Add a ${scope} setting`,
      fields: [
        { name: 'key', type: 'text', label: 'Key', autoFocus: true, placeholder: 'user.name or core.autocrlf', validate: (value) => (!/^[a-z0-9-]+\.[a-zA-Z0-9-]+$/.test(value.trim()) ? 'Use the section.name form, e.g. user.name.' : undefined) },
        { name: 'value', type: 'text', label: 'Value' },
      ],
      submitLabel: 'Add',
      onSubmit: (values) => ({ key: String(values.key).trim(), value: String(values.value) }),
    })
    if (result) await save(result.key, result.value)
  }

  const edit = async (key: string, value: string) => {
    const result = await prompt<string>({
      title: `Change ${key}`,
      fields: [{ name: 'value', type: 'text', label: 'Value', value, autoFocus: true, selectOnFocus: true, mono: true }],
      submitLabel: 'Save',
      onSubmit: (values) => String(values.value),
    })
    if (result !== null) await save(key, result)
  }

  const remove = async (key: string) => {
    if (await confirm({ title: `Remove ${key}?`, confirmLabel: 'Remove', danger: true })) await save(key, null)
  }

  const visible = (entries ?? []).filter((entry) => !filter || entry.key.toLowerCase().includes(filter.toLowerCase()))
  return (
    <Page title="Git configuration">
      <Row label="Configuration file">
        <SegmentedControl
          label="Configuration file"
          value={scope}
          onChange={setScope}
          options={[
            { value: 'local', label: 'This repository' },
            { value: 'global', label: 'Global' },
          ]}
        />
      </Row>
      <div className="og-pref__toolbar">
        <TextField aria-label="Filter settings" placeholder="Filter settings…" value={filter} onChange={(event) => setFilter(event.target.value)} />
        <Button onClick={() => void add()}>Add setting…</Button>
      </div>
      {error && <div className="og-error-text">{error}</div>}
      {!error && !entries && <EmptyState title="Loading…" />}
      {entries && visible.length === 0 && <EmptyState title="No settings" />}
      {visible.length > 0 && (
        <table className="og-configtable" data-testid="config-table">
          <thead>
            <tr>
              <th>Key</th>
              <th>Value</th>
              <th />
            </tr>
          </thead>
          <tbody className="selectable">
            {visible.map((entry) => (
              <tr key={`${entry.file}:${entry.key}:${entry.value}`}>
                <td className="mono">{entry.key}</td>
                <td className="mono og-truncate" data-tip={entry.value}>
                  {entry.value}
                </td>
                <td className="og-configtable__actions">
                  <Button size="sm" variant="ghost" onClick={() => void edit(entry.key, entry.value)}>
                    Edit
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => void remove(entry.key)}>
                    Remove
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Page>
  )
}

function HooksSection({ repoPath }: { repoPath: string }) {
  const [hooks, setHooks] = useState<HookInfo[] | null>(null)
  const [error, setError] = useState('')
  const load = async () => {
    try {
      setHooks(await api.git.listHooks(repoPath))
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }
  useEffect(() => void load(), [repoPath])

  const toggle = async (hook: HookInfo, enabled: boolean) => {
    try {
      await api.git.setHookEnabled(repoPath, hook.name, enabled)
      await load()
    } catch (cause) {
      toast('error', 'Could not change the hook', errorMessage(cause))
    }
  }

  const edit = async (hook: HookInfo) => {
    const content = await prompt<string>({
      title: `${hook.name} hook`,
      description: 'A shell script that git runs at this point. It must start with a shebang, e.g. #!/bin/sh.',
      width: 'lg',
      fields: [{ name: 'content', type: 'textarea', label: 'Script', value: hook.content, mono: true, rows: 14 }],
      submitLabel: 'Save',
      onSubmit: (values) => String(values.content),
    })
    if (content === null) return
    try {
      await api.git.saveHook(repoPath, hook.name, content)
      await load()
    } catch (cause) {
      toast('error', 'Could not save the hook', errorMessage(cause))
    }
  }

  const create = async () => {
    const result = await prompt<{ name: string; content: string }>({
      title: 'Add a hook',
      fields: [
        { name: 'name', type: 'select', label: 'Hook', value: 'pre-commit', options: ['pre-commit', 'commit-msg', 'prepare-commit-msg', 'pre-push', 'post-checkout', 'post-merge', 'post-rewrite'].map((name) => ({ value: name, label: name })) },
        { name: 'content', type: 'textarea', label: 'Script', value: '#!/bin/sh\n', mono: true, rows: 10 },
      ],
      submitLabel: 'Add hook',
      onSubmit: (values) => ({ name: String(values.name), content: String(values.content) }),
    })
    if (!result) return
    try {
      await api.git.saveHook(repoPath, result.name, result.content)
      await load()
    } catch (cause) {
      toast('error', 'Could not add the hook', errorMessage(cause))
    }
  }

  return (
    <Page title="Git hooks">
      <p className="og-muted">Hooks are scripts git runs before or after actions such as committing and pushing. opengit runs them exactly like git on the command line does.</p>
      {error && <div className="og-error-text">{error}</div>}
      {!error && !hooks && <EmptyState title="Loading…" />}
      {hooks && hooks.length === 0 && <EmptyState title="No hooks in this repository" />}
      {hooks &&
        hooks.map((hook) => (
          <Row key={hook.name} label={hook.name} hint={hook.path}>
            <div className="og-pref__inline">
              <Button size="sm" onClick={() => void edit(hook)}>
                Edit
              </Button>
              <Toggle checked={hook.enabled} onChange={(enabled) => void toggle(hook, enabled)} label={`${hook.name} hook enabled`} />
            </div>
          </Row>
        ))}
      <div className="og-pref__toolbar">
        <Button onClick={() => void create()}>Add hook…</Button>
      </div>
    </Page>
  )
}

function LfsSection({ repoPath }: { repoPath: string }) {
  const [state, setState] = useState<{ installed: boolean; usesLfs: boolean } | null>(null)
  const load = async () => {
    const [installed, usesLfs] = await Promise.all([api.git.lfsInstalled(), api.git.isLfsRepo(repoPath)])
    setState({ installed, usesLfs })
  }
  useEffect(() => void load(), [repoPath])
  if (!state) return null
  // Look again afterwards: installing is what makes the repository use LFS.
  const run = (label: string, action: () => Promise<void>) => () =>
    void action()
      .then(load)
      .catch((cause: unknown) => toast('error', `${label} failed`, errorMessage(cause)))
  return (
    <Page title="Git LFS">
      <Row label="Git LFS" hint={state.installed ? 'Installed on this computer.' : 'Not installed. Install it from git-lfs.github.com to use large file storage.'}>
        <span className={cx('og-badge', state.installed ? 'og-badge--ok' : 'og-badge--danger')}>{state.installed ? 'Installed' : 'Not installed'}</span>
      </Row>
      <Row label="This repository" hint={state.usesLfs ? 'Tracks large files with LFS.' : 'Does not use LFS.'}>
        <span className="og-badge">{state.usesLfs ? 'Uses LFS' : 'No LFS'}</span>
      </Row>
      <Group>
        <div className="og-pref__inline">
          <Button disabled={!state.installed} onClick={run('Installing LFS hooks', () => api.git.installLfs(repoPath))}>
            Install LFS hooks here
          </Button>
          <Button disabled={!state.installed || !state.usesLfs} onClick={run('LFS fetch', () => api.git.lfsFetch(repoPath))}>
            Fetch LFS files
          </Button>
          <Button disabled={!state.installed || !state.usesLfs} onClick={run('LFS pull', () => api.git.lfsPull(repoPath))}>
            Pull LFS files
          </Button>
          <Button disabled={!state.installed || !state.usesLfs} onClick={run('LFS push', () => api.git.lfsPush(repoPath))}>
            Push LFS files
          </Button>
        </div>
      </Group>
    </Page>
  )
}

/** Gitflow's names for the repository, and switching it on. */
function GitflowSection({ repoPath }: { repoPath: string }) {
  const [current, setCurrent] = useState<GitflowConfig | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [form, setForm] = useState<GitflowConfig>(DEFAULT_GITFLOW)
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelled = false
    setLoaded(false)
    setError('')
    api.git.gitflowConfig(repoPath).then(
      (config) => {
        if (cancelled) return
        setCurrent(config)
        if (config) setForm(config)
        setLoaded(true)
      },
      (cause: unknown) => {
        if (!cancelled) {
          setError(errorMessage(cause))
          setLoaded(true)
        }
      },
    )
    return () => {
      cancelled = true
    }
  }, [repoPath])

  const field = (key: keyof GitflowConfig, label: string, hint?: string) => (
    <Row label={label} hint={hint}>
      <TextField mono value={form[key]} aria-label={label} onChange={(event) => setForm({ ...form, [key]: event.target.value })} />
    </Row>
  )

  const save = async () => {
    // A branch is a whole name, and a prefix the start of one.
    let problem = !form.main.trim() || !form.develop.trim() ? 'Enter a name.' : refNameError(form.main) ?? refNameError(form.develop)
    if (!problem && form.main === form.develop) problem = 'The main branch and the develop branch cannot be the same branch.'
    // What a prefix starts has to be a name too.
    if (!problem && (['feature', 'release', 'hotfix'] as const).some((kind) => refNameError(`${form[kind]}name`) !== undefined)) {
      problem = 'A prefix is the start of a branch name: letters, and usually a slash at the end.'
    }
    if (!problem) problem = refNameError(`${form.versionTag}1.0.0`)
    if (problem) {
      setError(problem)
      return
    }
    try {
      await api.git.initGitflow(repoPath, form)
      setCurrent(form)
      setError('')
      toast('success', 'Gitflow configured', `Feature and release branches start on ${form.develop}, and hotfixes on ${form.main}.`)
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  return (
    <Page title="Gitflow">
      <p className="og-muted">
        Work on feature, release and hotfix branches off two long-lived ones: {form.main || 'the main branch'} holds what is in production, and {form.develop || 'develop'} what
        is being made for the next release. A finished feature is merged into develop; a finished release or hotfix into both, with a tag.
      </p>
      {error && <div className="og-error-text">{error}</div>}
      {!loaded && !error && <EmptyState title="Loading…" />}
      {loaded && (
        <>
          {current && (
            <Row label="This repository" hint="The names are kept as git-flow keeps them, so the command-line tools agree.">
              <span className="og-badge">Gitflow initialized</span>
            </Row>
          )}
          {field('main', 'Main branch', 'What is in production. It has to exist locally for Gitflow to be initialized.')}
          {field('develop', 'Develop branch', 'What is being made for the next release. Made from main when it does not exist.')}
          {field('feature', 'Feature prefix', 'A branch whose name starts this way is a feature.')}
          {field('release', 'Release prefix')}
          {field('hotfix', 'Hotfix prefix', 'Hotfixes start from the main branch.')}
          {field('versionTag', 'Version tag prefix', 'Goes before the name of a release or a hotfix to make its tag: `v` makes `v1.0.0`.')}
          <Group>
            <Button variant="primary" onClick={() => void save()} data-testid="gitflow-save">
              {current ? 'Save configuration' : 'Initialize Gitflow'}
            </Button>
          </Group>
        </>
      )}
    </Page>
  )
}

/** Commit signing: what the repository is told to sign with, and how to change it. */
function SigningSection({ repoPath }: { repoPath: string }) {
  const [config, setConfig] = useState<SigningConfig | null>(null)
  const [keys, setKeys] = useState<SigningKey[] | null>(null)
  const [keysNote, setKeysNote] = useState('')
  const [error, setError] = useState('')

  const load = async () => {
    try {
      setConfig(await api.git.signingConfig(repoPath))
      setError('')
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }
  useEffect(() => void load(), [repoPath])

  // The keys to choose from are GPG's; nothing is asked of GPG while SSH signs.
  const format = config?.format
  useEffect(() => {
    if (format !== 'openpgp') return
    let cancelled = false
    setKeys(null)
    void api.git
      .secretKeys(repoPath)
      .then(
        (listed) => {
          if (!cancelled) {
            setKeys(listed)
            setKeysNote(listed.length === 0 ? 'GPG lists no keys of its own on this computer. Generate one, or set the program below.' : '')
          }
        },
        (cause: unknown) => {
          if (!cancelled) {
            setKeys([])
            setKeysNote(errorMessage(cause))
          }
        },
      )
    return () => {
      cancelled = true
    }
  }, [repoPath, format])

  const change = async (patch: Partial<SigningConfig>) => {
    try {
      await api.git.setSigningConfig(repoPath, patch)
      await load()
    } catch (cause) {
      toast('error', 'Could not change the signing settings', errorMessage(cause))
    }
  }

  const generate = async () => {
    const who = await prompt<{ name: string; email: string }>({
      title: 'Generate a GPG key',
      description: 'An Ed25519 key is made with the name and address git commits as, without a passphrase so that signing never has to ask for one.',
      fields: [
        { name: 'name', type: 'text', label: 'Name', autoFocus: true, validate: (value) => (value.trim() ? undefined : 'Enter a name.') },
        { name: 'email', type: 'text', label: 'Email', validate: (value) => (/^[^\s@]+@[^\s@]+$/.test(value.trim()) ? undefined : 'Enter an email address.') },
      ],
      submitLabel: 'Generate key',
      onSubmit: (values) => ({ name: String(values.name).trim(), email: String(values.email).trim() }),
    })
    if (!who) return
    try {
      const id = await api.git.generateSecretKey(repoPath, who)
      await change({ key: id })
      toast('success', 'GPG key generated', 'Upload its public key to your hosting service with the button below.')
    } catch (cause) {
      toast('error', 'Could not generate the key', errorMessage(cause))
    }
  }

  const copyPublic = async () => {
    if (!config?.key) return
    try {
      await navigator.clipboard.writeText(await api.git.exportPublicKey(repoPath, config.key))
      toast('success', 'Public key copied', 'Add it to GitHub, GitLab or your Git server.')
    } catch (cause) {
      toast('error', 'Could not export the public key', errorMessage(cause))
    }
  }

  const choose = async (title: string, filters?: { name: string; extensions: string[] }[]) => api.app.pickFile({ title, filters })

  return (
    <Page title="Commit signing">
      <p className="og-muted">
        Sign commits and tags with a GPG or an SSH key, so that GitHub, GitLab and others can show them as yours. Every commit made in this repository follows these
        settings, in opengit and on the command line alike.
      </p>
      {error && <div className="og-error-text">{error}</div>}
      {!error && !config && <EmptyState title="Loading…" />}
      {config && (
        <>
          <SwitchRow label="Sign commits" hint="commit.gpgsign" value={config.signCommits} onChange={(value) => void change({ signCommits: value })} />
          <SwitchRow label="Sign tags" hint="tag.gpgsign" value={config.signTags} onChange={(value) => void change({ signTags: value })} />
          <Row label="Format" hint="SSH needs nothing but ssh-keygen, which comes with git. OpenPGP needs GPG installed.">
            <SegmentedControl
              label="Signing format"
              value={config.format}
              onChange={(value) => void change({ format: value })}
              options={[
                { value: 'openpgp', label: 'OpenPGP' },
                { value: 'ssh', label: 'SSH' },
              ]}
            />
          </Row>
          {config.format === 'openpgp' ? (
            <>
              <Row label="Signing key" hint="user.signingkey">
                <select className="og-input" aria-label="Signing key" value={config.key} onChange={(event) => void change({ key: event.target.value })}>
                  <option value="">None chosen</option>
                  {(keys ?? []).map((key) => (
                    <option key={key.id} value={key.id}>
                      {key.id.slice(-16)} · {key.name} {key.email ? `<${key.email}>` : ''}
                    </option>
                  ))}
                </select>
              </Row>
              <Group>
                <div className="og-pref__inline">
                  <Button onClick={() => void generate()}>Generate a key…</Button>
                  <Button disabled={!config.key} onClick={() => void copyPublic()}>
                    Copy public key
                  </Button>
                </div>
                {keys === null && !keysNote && <div className="og-hint">Looking for keys…</div>}
                {keysNote && <div className="og-hint">{keysNote}</div>}
              </Group>
              <Row label="GPG program" hint="gpg.program: where gpg is, when git cannot find it by itself">
                <input
                  className="og-input"
                  aria-label="GPG program"
                  data-testid="gpg-program"
                  placeholder="gpg"
                  // Set again when the setting is, so that what is typed does not outlive a change of it.
                  key={`${repoPath}:${config.gpgProgram}`}
                  defaultValue={config.gpgProgram}
                  onBlur={(event) => {
                    if (event.target.value.trim() !== config.gpgProgram) void change({ gpgProgram: event.target.value.trim() })
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') event.currentTarget.blur()
                  }}
                />
              </Row>
            </>
          ) : (
            <>
              <Row label="Signing key" hint="user.signingkey: the .pub file of an SSH key, with its private key beside it">
                <span className="mono og-truncate" data-testid="ssh-signing-key">
                  {config.key || 'None chosen'}
                </span>
                <Button
                  onClick={() =>
                    void choose('Choose the public key to sign with', [{ name: 'Public key', extensions: ['pub'] }]).then((file) => (file ? change({ key: file }) : undefined))
                  }
                >
                  Choose…
                </Button>
              </Row>
              <Row
                label="Allowed signers"
                hint="gpg.ssh.allowedSignersFile: one line per address that may have signed, each with its key, as `you@example.com ssh-ed25519 AAAA…`. Without it, SSH signatures cannot be checked."
              >
                <span className="mono og-truncate" data-testid="allowed-signers">
                  {config.allowedSigners || 'None chosen'}
                </span>
                <Button onClick={() => void choose('Choose the file of allowed signers').then((file) => (file ? change({ allowedSigners: file }) : undefined))}>Choose…</Button>
              </Row>
            </>
          )}
        </>
      )}
    </Page>
  )
}

/** How an account's token was got, and how it is kept. */
function accountHint(account: GitHubAccount): string {
  if (account.refused) return `${account.host} · GitHub no longer accepts this token, so your gh login and your own git credentials are used until you sign in again`
  return [
    account.host,
    account.method === 'oauth' ? 'signed in through the browser' : 'signed in with a token',
    account.encrypted ? 'token encrypted with the OS keychain' : 'token stored in plain text: no OS keychain could be used',
  ].join(' · ')
}

/** Signing in to GitHub, through the browser or with a pasted token, and out again. */
function GitHubSection() {
  const [state, setState] = useState<GitHubAccounts | null>(null)
  const [error, setError] = useState('')
  const [device, setDevice] = useState<GitHubDeviceSignIn | null>(null)
  const load = async () => {
    try {
      setState(await api.github.accounts())
      setError('')
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }
  useEffect(() => {
    void load()
    // A sign-in still waiting for the browser is not waited for once the page is left.
    return () => void api.github.cancelDeviceSignIn()
  }, [])

  const signInThroughBrowser = async () => {
    try {
      const started = await api.github.startDeviceSignIn()
      setDevice(started)
      await navigator.clipboard.writeText(started.userCode).catch(() => undefined)
      await api.app.openExternal(started.verificationUri)
      const account = await api.github.finishDeviceSignIn()
      toast('success', `Signed in to GitHub as ${account.login}`)
      await load()
    } catch (cause) {
      const message = errorMessage(cause)
      if (!/cancelled/.test(message)) toast('error', 'Could not sign in to GitHub', message)
    } finally {
      setDevice(null)
    }
  }

  const signInWithToken = async () => {
    const account = await prompt<GitHubAccount>({
      title: 'Sign in with a token',
      description:
        'Paste a personal access token. A classic token needs the repo, read:org and workflow scopes; a fine-grained one, access to the repositories with Contents, Issues, Pull requests and Actions. GitHub Enterprise Server takes a token made on that server.',
      fields: [
        { name: 'host', type: 'text', label: 'Host', value: 'github.com', hint: 'github.com, or the name of your GitHub Enterprise Server.' },
        { name: 'token', type: 'password', label: 'Token', autoFocus: true },
      ],
      submitLabel: 'Sign in',
      onSubmit: (values) => api.github.signInWithToken({ host: String(values.host), token: String(values.token) }),
    })
    if (!account) return
    toast('success', `Signed in to ${account.host} as ${account.login}`)
    await load()
  }

  const signOut = async (account: GitHubAccount) => {
    const sure = await confirm({
      title: `Sign out of ${account.host}?`,
      description: 'opengit forgets the token. It stays valid on GitHub until you revoke it there. Where you are signed in with the gh CLI, opengit uses that again.',
      confirmLabel: 'Sign out',
      danger: true,
    })
    if (!sure) return
    try {
      await api.github.signOut(account.host)
      toast('success', `Signed out of ${account.host}`)
      await load()
    } catch (cause) {
      toast('error', 'Could not sign out', errorMessage(cause))
    }
  }

  // An account whose token GitHub refused is signed in to again in the same way as none.
  const onGitHubCom = state?.accounts.some((account) => account.host === 'github.com' && !account.refused) ?? false
  const hasBrowserOAuth = state?.accounts.some((account) => account.method === 'oauth' && !account.refused) ?? false
  return (
    <Page title="GitHub">
      <p className="og-muted">
        Signed in here, opengit shows pull requests, issues and Actions runs, and pushes and pulls over HTTPS, without the GitHub CLI. The token is given to opengit&apos;s own git
        commands for HTTPS remotes on its host: your git configuration and keychain are not changed, and git in a terminal is not affected. Where no account is signed in here,
        opengit uses your gh login.
      </p>
      {error && <div className="og-error-text">{error}</div>}
      {!error && !state && <EmptyState title="Loading…" />}
      {state && state.accounts.length === 0 && <EmptyState title="Not signed in" />}
      {state?.accounts.map((account) => (
        <Row key={account.host} label={account.login} hint={accountHint(account)}>
          <div className="og-pref__inline" data-testid={`github-account-${account.host}`}>
            {account.refused && (
              <span
                className="og-badge og-badge--danger"
                title={`GitHub no longer accepts this token: it was revoked, or is no longer valid. Until you sign in again, opengit uses your gh login and your own git credentials for ${account.host}.`}
              >
                Sign in again
              </span>
            )}
            <Button size="sm" onClick={() => void signOut(account)}>
              Sign out
            </Button>
          </div>
        </Row>
      ))}
      {hasBrowserOAuth && (
        <p className="og-muted">
          GitHub organizations with OAuth App access restrictions hide their private repositories from browser sign-ins until an org admin approves opengit under{' '}
          <button type="button" className="og-link" onClick={() => void openExternalUrl('https://github.com/settings/applications', 'Could not open GitHub')}>
            Authorized OAuth Apps on GitHub
          </button>
          . Otherwise, use <strong>Sign in with a token…</strong> below.
        </p>
      )}
      {device && (
        <Group title="Waiting for GitHub">
          <div data-testid="github-device-code">
            <p className="og-muted">
              Enter this code at <span className="og-pref__mono">{device.verificationUri}</span>, which has opened in your browser. It is on your clipboard too.
            </p>
            <p className="og-pref__device-code">{device.userCode}</p>
          </div>
          <div className="og-pref__toolbar">
            <Button onClick={() => void openExternalUrl(device.verificationUri, 'Could not open GitHub')}>Open GitHub again</Button>
            <Button onClick={() => void api.github.cancelDeviceSignIn()}>Cancel</Button>
          </div>
        </Group>
      )}
      {state && !device && (
        <div className="og-pref__toolbar">
          {!onGitHubCom && (
            <Button
              variant="primary"
              disabled={!state.deviceFlow}
              title={state.deviceFlow ? undefined : 'This build has no OAuth App client ID: sign in with a token instead.'}
              onClick={() => void signInThroughBrowser()}
            >
              Sign in with GitHub…
            </Button>
          )}
          <Button onClick={() => void signInWithToken()}>Sign in with a token…</Button>
        </div>
      )}
    </Page>
  )
}

function azureScopeLabel(account: AzureAccount): string {
  if (account.organization) return account.organization.replace(/^https?:\/\//i, '')
  if (account.organizations.length > 0) return account.organizations.map((org) => org.replace(/^https?:\/\//i, '')).join(', ')
  return 'dev.azure.com'
}

/** How an Azure DevOps account's token was obtained and how it is stored. */
function azureAccountHint(account: AzureAccount): string {
  const scope = azureScopeLabel(account)
  if (account.refused) return `${scope} · Azure DevOps no longer accepts this token, so your az login and your own git credentials are used until you sign in again`
  return [
    scope,
    account.method === 'oauth' ? 'signed in through the browser' : 'signed in with a token',
    account.encrypted ? 'token encrypted with the OS keychain' : 'token stored in plain text: no OS keychain could be used',
  ].join(' · ')
}

/** Signing in to Azure DevOps, through Microsoft in the browser or with a pasted PAT, and out again. */
function AzureDevOpsSection() {
  const [state, setState] = useState<AzureAccounts | null>(null)
  const [error, setError] = useState('')
  const [device, setDevice] = useState<AzureDeviceSignIn | null>(null)
  const load = async () => {
    try {
      setState(await api.azure.accounts())
      setError('')
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }
  useEffect(() => {
    void load()
    return () => void api.azure.cancelDeviceSignIn()
  }, [])

  const signInThroughBrowser = async () => {
    try {
      const started = await api.azure.startDeviceSignIn()
      setDevice(started)
      await navigator.clipboard.writeText(started.userCode).catch(() => undefined)
      await api.app.openExternal(started.verificationUri)
      const account = await api.azure.finishDeviceSignIn()
      toast('success', `Signed in to Azure DevOps as ${account.login}`)
      await load()
    } catch (cause) {
      const message = errorMessage(cause)
      if (!/cancelled/.test(message)) toast('error', 'Could not sign in to Azure DevOps', message)
    } finally {
      setDevice(null)
    }
  }

  const signInWithToken = async () => {
    const account = await prompt<AzureAccount>({
      title: 'Sign in with a token',
      description:
        'Paste a personal access token (PAT) created in Azure DevOps User Settings › Personal access tokens with Code (Read & write) and Work Items (Read & write) scopes.',
      fields: [
        {
          name: 'organization',
          type: 'text',
          label: 'Organization',
          placeholder: 'my-org or https://dev.azure.com/my-org',
          autoFocus: true,
          hint: 'Your Azure DevOps organization name or URL.',
        },
        { name: 'token', type: 'password', label: 'Personal access token' },
      ],
      submitLabel: 'Sign in',
      onSubmit: (values) => api.azure.signInWithToken({ organization: String(values.organization), token: String(values.token) }),
    })
    if (!account) return
    toast('success', `Signed in to ${azureScopeLabel(account)} as ${account.login}`)
    await load()
  }

  const signOut = async (account: AzureAccount) => {
    const label = azureScopeLabel(account)
    const sure = await confirm({
      title: `Sign out of ${label}?`,
      description: 'opengit forgets the token. A PAT stays valid on Azure DevOps until you revoke it there. Where you are signed in with the az CLI, opengit uses that again.',
      confirmLabel: 'Sign out',
      danger: true,
    })
    if (!sure) return
    try {
      await api.azure.signOut(account.id)
      toast('success', `Signed out of ${label}`)
      await load()
    } catch (cause) {
      toast('error', 'Could not sign out', errorMessage(cause))
    }
  }

  const hasBrowserOAuth = state?.accounts.some((account) => account.method === 'oauth' && !account.refused) ?? false
  return (
    <Page title="Azure DevOps">
      <p className="og-muted">
        Signed in here, opengit shows pull requests and work items, lists repositories to clone, and pushes and pulls over HTTPS, without the Azure CLI. The token is given to
        opengit&apos;s own git commands for HTTPS remotes on your organizations: your git configuration and keychain are not changed, and git in a terminal is not affected. Where no
        account is signed in here, opengit uses your az login.
      </p>
      {error && <div className="og-error-text">{error}</div>}
      {!error && !state && <EmptyState title="Loading…" />}
      {state && state.accounts.length === 0 && <EmptyState title="Not signed in" />}
      {state?.accounts.map((account) => (
        <Row key={account.id} label={account.login} hint={azureAccountHint(account)}>
          <div className="og-pref__inline" data-testid={`azure-account-${account.id}`}>
            {account.refused && (
              <span
                className="og-badge og-badge--danger"
                title="Azure DevOps no longer accepts this token: it was revoked, or expired. Until you sign in again, opengit uses your az login and your own git credentials."
              >
                Sign in again
              </span>
            )}
            <Button size="sm" onClick={() => void signOut(account)}>
              Sign out
            </Button>
          </div>
        </Row>
      ))}
      {device && (
        <Group title="Waiting for Microsoft">
          <div data-testid="azure-device-code">
            <p className="og-muted">
              Enter this code at <span className="og-pref__mono">{device.verificationUri}</span>, which has opened in your browser. It is on your clipboard too.
            </p>
            <p className="og-pref__device-code">{device.userCode}</p>
          </div>
          <div className="og-pref__toolbar">
            <Button onClick={() => void openExternalUrl(device.verificationUri, 'Could not open Microsoft')}>Open Microsoft again</Button>
            <Button onClick={() => void api.azure.cancelDeviceSignIn()}>Cancel</Button>
          </div>
        </Group>
      )}
      {state && !device && (
        <div className="og-pref__toolbar">
          {!hasBrowserOAuth && (
            <Button
              variant="primary"
              disabled={!state.deviceFlow}
              title={state.deviceFlow ? undefined : 'This build has no Entra ID client ID: sign in with a token instead.'}
              onClick={() => void signInThroughBrowser()}
            >
              Sign in with Microsoft…
            </Button>
          )}
          <Button onClick={() => void signInWithToken()}>Sign in with a token…</Button>
        </div>
      )}
    </Page>
  )
}

function jiraAccountHint(account: JiraAccount): string {
  if (account.refused) {
    return `${account.baseUrl} · Jira no longer accepts this token; sign in again to continue using Jira.`
  }
  return [
    account.baseUrl,
    account.authType === 'basic' ? `API token (${account.email})` : 'Personal access token',
    `REST API v${account.apiVersion}`,
    account.encrypted ? 'token encrypted with the OS keychain' : 'token stored in plain text: no OS keychain could be used',
  ].join(' · ')
}

/** Signing in to Jira with a personal access token (Data Center / Server) or API token (Cloud), and out again. */
function JiraSection() {
  const jiraRevision = useApp((state) => state.jiraRevision)
  const [account, setAccount] = useState<JiraAccount | null | undefined>(undefined)
  const [error, setError] = useState('')

  const load = async () => {
    try {
      setAccount(await api.jira.account())
      setError('')
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  useEffect(() => {
    void load()
  }, [jiraRevision])

  const signInWithToken = async () => {
    const signedIn = await prompt<JiraAccount>({
      title: 'Sign in to Jira with a token',
      description:
        'Connect to Jira Cloud with an Atlassian API token and your account email, or to Jira Data Center / Server with a personal access token (leave email empty).',
      fields: [
        {
          name: 'baseUrl',
          type: 'text',
          label: 'Site URL',
          value: account?.baseUrl ?? '',
          placeholder: 'https://your-site.atlassian.net',
          autoFocus: true,
          validate: (value) => {
            try {
              normalizeJiraBaseUrl(value)
              return undefined
            } catch (cause) {
              return errorMessage(cause)
            }
          },
        },
        {
          name: 'email',
          type: 'text',
          label: 'Email',
          value: account?.email ?? '',
          placeholder: 'you@example.com',
          hint: 'Required for Jira Cloud API tokens. Leave empty when using a Jira Data Center or Server personal access token.',
        },
        {
          name: 'token',
          type: 'password',
          label: 'Token',
          validate: (value) => (!value.trim() ? 'Paste a token to sign in with.' : undefined),
        },
      ],
      submitLabel: 'Sign in',
      onSubmit: (values) =>
        api.jira.signInWithToken({
          baseUrl: String(values.baseUrl),
          email: String(values.email),
          token: String(values.token),
        }),
    })
    if (!signedIn) return
    toast('success', `Signed in to Jira as ${signedIn.displayName}`)
    await load()
  }

  const signOut = async () => {
    if (!account) return
    const sure = await confirm({
      title: `Sign out of ${account.baseUrl}?`,
      description:
        'opengit forgets the token. It stays valid in Jira until you revoke it there. Where you are signed in with the acli CLI, opengit uses that again.',
      confirmLabel: 'Sign out',
      danger: true,
    })
    if (!sure) return
    try {
      await api.jira.signOut()
      toast('success', 'Signed out of Jira')
      await load()
    } catch (cause) {
      toast('error', 'Could not sign out', errorMessage(cause))
    }
  }

  return (
    <Page title="Jira">
      <p className="og-muted">
        Signed in here, opengit lists your Jira work items, views descriptions and comments, adds comments, transitions statuses, and creates work items using Jira&apos;s REST API.
        Where no token is saved here, opengit uses your <span className="og-pref__mono">acli</span> CLI login if installed.
      </p>
      {error && <div className="og-error-text">{error}</div>}
      {!error && account === undefined && <EmptyState title="Loading…" />}
      {!error && account === null && <EmptyState title="Not signed in" />}
      {account && (
        <Row label={account.displayName} hint={jiraAccountHint(account)}>
          <div className="og-pref__inline" data-testid="jira-account">
            {account.refused && (
              <span
                className="og-badge og-badge--danger"
                title="Jira no longer accepts this token: it was revoked, or is no longer valid. Sign in again to reconnect."
              >
                Sign in again
              </span>
            )}
            <Button size="sm" onClick={() => void signOut()}>
              Sign out
            </Button>
          </div>
        </Row>
      )}
      {account !== undefined && (
        <div className="og-pref__toolbar">
          <Button variant="primary" data-testid="jira-sign-in-token" onClick={() => void signInWithToken()}>
            {account ? 'Update token…' : 'Sign in with a token…'}
          </Button>
        </div>
      )}
    </Page>
  )
}

function SshSection() {
  const [keys, setKeys] = useState<SshKey[] | null>(null)
  const [error, setError] = useState('')
  const load = async () => {
    try {
      setKeys(await api.git.sshKeys())
      setError('')
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }
  useEffect(() => void load(), [])

  /** Add a public key to a GitHub account signed in to, under a title the user can change. */
  const addToGitHub = async (key: SshKey): Promise<void> => {
    const hosts = (await api.github.hosts().catch(() => [])).filter((host) => host.login)
    if (hosts.length === 0) {
      toast('error', 'Sign in to GitHub first', 'In Preferences › GitHub, or with "gh auth login" in a terminal.')
      return
    }
    const info = useApp.getState().info
    const added = await prompt<string>({
      title: 'Add the key to GitHub',
      description: `${baseName(key.privateKeyPath)}.pub is added to your account, so that git can reach GitHub over SSH with it.`,
      fields: [
        ...(hosts.length > 1
          ? [{ name: 'host', type: 'select' as const, label: 'Account', value: hosts[0].host, options: hosts.map((host) => ({ value: host.host, label: `${host.login} · ${host.host}` })) }]
          : []),
        { name: 'title', type: 'text', label: 'Title', value: `opengit · ${info ? `${info.homeDir.split('/').at(-1)}@${info.platform === 'darwin' ? 'mac' : info.platform}` : baseName(key.privateKeyPath)}`, autoFocus: true, selectOnFocus: true },
      ],
      submitLabel: 'Add key',
      onSubmit: async (values) => {
        const host = String(values.host ?? hosts[0].host)
        await api.github.addSshKey({ host, title: String(values.title).trim(), key: key.publicKey })
        return host
      },
    })
    if (added) toast('success', 'SSH key added to GitHub', `${baseName(key.privateKeyPath)} can now be used with ${added}.`)
  }

  const generate = async () => {
    const info = useApp.getState().info
    const result = await prompt<{ name: string; comment: string; passphrase: string; bits: string }>({
      title: 'Generate an SSH key',
      description: 'The key is saved to your .ssh folder. Add the public key to GitHub, GitLab or your Git server.',
      fields: [
        { name: 'name', type: 'text', label: 'File name', value: 'id_ed25519', autoFocus: true, validate: (value) => (!/^[\w.-]+$/.test(value.trim()) ? 'Use letters, digits, dots and dashes.' : undefined) },
        { name: 'comment', type: 'text', label: 'Comment', value: info ? `${info.homeDir.split('/').at(-1)}@${info.platform === 'darwin' ? 'mac' : info.platform}` : '' },
        { name: 'passphrase', type: 'password', label: 'Passphrase', hint: 'Optional. Protects the private key.' },
        { name: 'bits', type: 'select', label: 'Type', value: 'ed25519', options: [{ value: 'ed25519', label: 'Ed25519 (recommended)' }, { value: 'rsa', label: 'RSA 4096' }] },
      ],
      submitLabel: 'Generate',
      onSubmit: (values) => ({
        name: String(values.name).trim(),
        comment: String(values.comment).trim(),
        passphrase: String(values.passphrase),
        bits: String(values.bits),
      }),
    })
    if (!result) return
    try {
      const key = await api.git.generateSshKey({ name: result.name, comment: result.comment, passphrase: result.passphrase || undefined, ...(result.bits === 'rsa' ? { bits: 4096 } : {}) })
      await load()
      await navigator.clipboard.writeText(key.publicKey)
      toast('success', 'SSH key generated', 'The public key is on your clipboard. Add it to GitHub from its row.')
    } catch (cause) {
      toast('error', 'Could not generate the key', errorMessage(cause))
    }
  }

  return (
    <Page title="SSH">
      <p className="og-muted">Keys opengit finds in your .ssh folder. Git uses these to connect to remotes over SSH.</p>
      {error && <div className="og-error-text">{error}</div>}
      {!error && !keys && <EmptyState title="Loading…" />}
      {keys && keys.length === 0 && <EmptyState title="No SSH keys" />}
      {keys &&
        keys.map((key) => (
          <Row key={key.privateKeyPath} label={baseName(key.privateKeyPath)} hint={`${key.algorithm} · ${key.bits} bits · ${key.privateKeyPath}`}>
            <div className="og-pref__inline">
              <Button size="sm" onClick={() => void copyText(key.publicKey, 'Public key')}>
                Copy public key
              </Button>
              <Button size="sm" data-testid={`ssh-add-to-github-${baseName(key.privateKeyPath)}`} onClick={() => void addToGitHub(key)}>
                Add to GitHub…
              </Button>
            </div>
          </Row>
        ))}
      <div className="og-pref__toolbar">
        <Button variant="primary" onClick={() => void generate()}>
          Generate a new key…
        </Button>
        <IconButton icon={RefreshCw} label="Refresh" onClick={() => void load()} />
      </div>
    </Page>
  )
}

function AiSection() {
  return <AiPreferences />
}

function AgentConfigCard({
  agent,
  info,
  config,
  onChange,
}: {
  agent: AgentDef
  info?: AgentInfo
  config?: AgentConfig
  onChange: (patch: { allowAllTools?: boolean; defaultModel?: string }) => void
}) {
  const savedModel = config?.defaultModel ?? ''
  const [model, setModel] = useState(savedModel)
  useEffect(() => setModel(savedModel), [savedModel])

  const modelError = useMemo(() => {
    const trimmed = model.trim()
    if (!trimmed || agent.id !== 'opencode') return undefined
    const resolved = resolveOpenCodeModelSelector(trimmed, null)
    return resolved.ok ? undefined : resolved.error
  }, [agent.id, model])

  const saveModel = () => {
    const trimmed = model.trim()
    setModel(trimmed)
    if (trimmed && agent.id === 'opencode') {
      const resolved = resolveOpenCodeModelSelector(trimmed, null)
      if (!resolved.ok) return
    }
    if (trimmed !== savedModel) onChange({ defaultModel: trimmed })
  }

  const hasArgs = Boolean(agent.allowAllToolsArgs?.length)
  const versionWarning = info?.available ? info.versionWarning : null
  const isBlockedVersion = info?.available && info.versionStatus === 'blocked'
  return (
    <div className="og-agent-config" data-testid="agent-config" data-agent={agent.id}>
      <div className="og-agent-config__head">
        <span className="og-agent-config__name">{agent.name}</span>
        {info?.available && info.version && (
          <span className="og-muted og-agent-config__version" data-testid={`agent-version-${agent.id}`}>
            v{info.version}
          </span>
        )}
        {info && !info.available && <span className="og-muted">not installed</span>}
      </div>
      {versionWarning && (
        <div
          className={cx(
            'og-agent-config__version-warning',
            isBlockedVersion ? 'og-agent-config__version-warning--blocked' : 'og-agent-config__version-warning--untested',
          )}
          role={isBlockedVersion ? 'alert' : 'status'}
          data-testid={`agent-version-warning-${agent.id}`}
          data-version-status={info?.versionStatus}
        >
          <AlertTriangle size={14} aria-hidden />
          <span>{versionWarning}</span>
        </div>
      )}
      <div className="og-agent-config__body">
        <div className="og-pref__row">
          <div className="og-pref__label">
            <div>Default model</div>
            <div className="og-hint">
              Leave empty for the agent’s default ·{' '}
              {agent.modelFlag ? (
                <>
                  passes <span className="og-pref__mono">{agent.modelFlag} &lt;model&gt;</span>
                </>
              ) : (
                <>
                  sets <span className="og-pref__mono">model</span> (and optional <span className="og-pref__mono">#variant</span> via{' '}
                  <span className="og-pref__mono">agents.build.model</span>) in <span className="og-pref__mono">OPENCODE_CONFIG_CONTENT</span>
                </>
              )}
            </div>
          </div>
          <div className="og-pref__control">
            <TextField
              mono
              aria-label={`Default model for ${agent.name}`}
              data-testid={`agent-default-model-${agent.id}`}
              placeholder={agent.modelPlaceholder ?? 'Default'}
              value={model}
              error={modelError}
              onChange={(event) => setModel(event.target.value)}
              onBlur={saveModel}
              onKeyDown={(event) => {
                if (event.key === 'Enter') event.currentTarget.blur()
              }}
            />
          </div>
        </div>
        <div className="og-pref__row">
          <div className="og-pref__label">
            <div>Allow all tool calls{agent.allowAllToolsLabel ? ` (${agent.allowAllToolsLabel})` : ''}</div>
            <div className="og-hint">
              {hasArgs ? (
                <>
                  Passes <span className="og-pref__mono">{agent.allowAllToolsArgs!.join(' ')}</span>
                </>
              ) : (
                agent.allowAllToolsNote ?? 'No allow-all-tools flag available.'
              )}
            </div>
          </div>
          <div className="og-pref__control">
            {hasArgs ? (
              <Toggle
                checked={Boolean(config?.allowAllTools)}
                onChange={(allowAllTools) => onChange({ allowAllTools })}
                label={`Allow all tool calls for ${agent.name}`}
                testId={`agent-allow-all-${agent.id}`}
              />
            ) : (
              <span className="og-hint">Always allowed</span>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

/** The profiles, each a set of preferences, repositories and open tabs of its own. Switching restarts the app. */
/** Agent sessions: how the graph shows their worktrees, which agent starts, and what runs before it. */
function AgentsSection({ repoPath }: { repoPath?: string }) {
  const agents = useApp((state) => state.settings.agents)
  const update = useApp((state) => state.updateSettings)
  const [installed, setInstalled] = useState<AgentInfo[]>([])
  useEffect(() => {
    void api.app.listAgents().then(setInstalled, () => setInstalled([]))
  }, [])
  // Kept as typed and saved when the field is left, so that every key typed is not a write.
  const saved = repoPath ? (agents.setupCommands[repoPath] ?? '') : ''
  const [setup, setSetup] = useState(saved)
  useEffect(() => setSetup(saved), [saved])
  const saveSetup = () => {
    if (!repoPath || setup === saved) return
    const setupCommands = { ...agents.setupCommands, [repoPath]: setup }
    if (!setup.trim()) delete setupCommands[repoPath]
    void update({ agents: { setupCommands } })
  }
  const savedIgnoredPatterns = agents.ignoredArtifactPatterns ?? [...DEFAULT_IGNORED_ARTIFACT_PATTERNS]
  const savedIgnoredText = savedIgnoredPatterns.join('\n')
  const [ignoredPatternsText, setIgnoredPatternsText] = useState(savedIgnoredText)
  useEffect(() => setIgnoredPatternsText(savedIgnoredText), [savedIgnoredText])
  const saveIgnoredPatterns = () => {
    const parsed = parseIgnoredArtifactPatternsText(ignoredPatternsText)
    if (parsed.length === savedIgnoredPatterns.length && parsed.every((item, index) => item === savedIgnoredPatterns[index])) return
    void update({ agents: { ignoredArtifactPatterns: parsed } })
  }
  const hasCustomIgnoredPatterns =
    savedIgnoredPatterns.length !== DEFAULT_IGNORED_ARTIFACT_PATTERNS.length ||
    savedIgnoredPatterns.some((item, index) => item !== DEFAULT_IGNORED_ARTIFACT_PATTERNS[index])
  const updateAgentConfig = (agentId: string, patch: { allowAllTools?: boolean; defaultModel?: string }) => {
    const configs = { ...agents.configs }
    const current = configs[agentId] ?? { allowAllTools: false }
    const allowAllTools = patch.allowAllTools ?? current.allowAllTools
    const defaultModel = (patch.defaultModel ?? current.defaultModel ?? '').trim()
    if (!allowAllTools && !defaultModel) {
      delete configs[agentId]
    } else {
      configs[agentId] = { allowAllTools, ...(defaultModel ? { defaultModel } : {}) }
    }
    void update({ agents: { configs } })
  }
  return (
    <Page title="Agents">
      <Group>
        <SwitchRow
          label="Show worktree WIP nodes in the graph"
          hint="The graph shows a WIP row for every worktree with uncommitted changes, along with any active agent status."
          value={agents.showWorktreeWip}
          onChange={(showWorktreeWip) => void update({ agents: { showWorktreeWip } })}
        />
        <SwitchRow
          label="Switch to worktree when starting an agent session"
          hint="Open the target worktree and show its terminal when starting a session in a new or different worktree. Turn off to stay in the current worktree and run it in the background."
          value={agents.switchWorktreeOnSessionStart}
          onChange={(switchWorktreeOnSessionStart) => void update({ agents: { switchWorktreeOnSessionStart } })}
        />
        <SwitchRow
          label="Record CLI agent conversations"
          hint="Save full prompts, assistant responses, thinking, and tool calls from coding agents running in opengit terminals to the local profile database. Turning this off keeps existing history and stops recording new messages."
          value={agents.recordConversations}
          onChange={(recordConversations) => void update({ agents: { recordConversations } })}
        />
        <Row label="Default coding agent" hint="The one the Start button of the Agents view starts. Starting another from the dialog makes it the default.">
          <Select
            aria-label="Default coding agent"
            value={agents.defaultAgent}
            onChange={(event) => void update({ agents: { defaultAgent: event.target.value } })}
            options={[
              { value: '', label: 'The first one installed' },
              ...installed.map((agent) => ({
                value: agent.id,
                label: !agent.available
                  ? `${agent.name} (not installed)`
                  : agent.versionStatus === 'blocked'
                    ? `${agent.name} (blocked${agent.version ? ` v${agent.version}` : ''})`
                    : agent.name,
                disabled: !agent.available || agent.versionStatus === 'blocked',
              })),
            ]}
          />
        </Row>
        <Row
          label="Agent chat tool access"
          hint="Read-only disables edits and shell commands; Full access runs commands and edits without asking."
        >
          <SegmentedControl
            label="Agent chat tool access"
            value={agents.chatAccess}
            onChange={(chatAccess) => void update({ agents: { chatAccess } })}
            options={[
              { value: 'readonly', label: 'Read-only', tip: 'Only read-only inspection tools; no edits or shell commands' },
              { value: 'ask', label: 'Ask', tip: 'Read-only tools run at once; commands and edits ask first' },
              { value: 'full', label: 'Full access', tip: 'Run all tools without asking' },
            ]}
          />
        </Row>
        <SwitchRow
          label="Minimal agent chat view"
          hint="Hide previous thinking blocks and completed tool calls in agent chat, showing only the step currently executing."
          value={agents.chatMinimalView}
          onChange={(chatMinimalView) => void update({ agents: { chatMinimalView } })}
        />
      </Group>
      <Group title="Per-agent configuration">
        <p className="og-hint">
          Configure startup options for each coding agent. Default model is passed when starting new sessions; allowing all tool calls starts and resumes sessions with the agent’s flag to skip permission prompts.
        </p>
        <div className="og-agent-configs">
          {AGENTS.map((agent) => (
            <AgentConfigCard
              key={agent.id}
              agent={agent}
              info={installed.find((item) => item.id === agent.id)}
              config={agents.configs[agent.id]}
              onChange={(patch) => updateAgentConfig(agent.id, patch)}
            />
          ))}
        </div>
      </Group>
      <Group title="Agent plugins">
        <p className="og-hint">{PLUGINS_HINT}</p>
        <AgentPluginList />
      </Group>
      <Group title="Ignored untracked artifacts">
        <TextArea
          aria-label="Ignored artifact patterns"
          data-testid="agent-ignored-artifacts"
          mono
          rows={6}
          value={ignoredPatternsText}
          placeholder={DEFAULT_IGNORED_ARTIFACT_PATTERNS.join('\n')}
          hint="One pattern per line. Untracked files matching these directories or globs are hidden from worktree change badges by default unless “Show ignored artifacts” is enabled."
          onChange={(event) => setIgnoredPatternsText(event.target.value)}
          onBlur={saveIgnoredPatterns}
        />
        {hasCustomIgnoredPatterns && (
          <div className="og-pref__inline">
            <Button
              size="sm"
              data-testid="agent-ignored-artifacts-reset"
              onClick={() => void update({ agents: { ignoredArtifactPatterns: [...DEFAULT_IGNORED_ARTIFACT_PATTERNS] } })}
            >
              Reset to defaults
            </Button>
          </div>
        )}
      </Group>
      <Group title={repoPath ? `Setup commands for ${baseName(repoPath)}` : 'Setup commands'}>
        {repoPath ? (
          <TextArea
            aria-label="Setup commands"
            data-testid="agent-setup-commands"
            mono
            rows={8}
            value={setup}
            placeholder={'npm install\npnpm build'}
            hint="One per line. They run in turn in a new agent session's worktree before the agent starts, to install dependencies and prepare it; the agent starts once they have all succeeded."
            onChange={(event) => setSetup(event.target.value)}
            onBlur={saveSetup}
          />
        ) : (
          <p className="og-hint">Open a repository to set the commands its agent sessions run first.</p>
        )}
      </Group>
    </Page>
  )
}

function ProfilesSection() {
  const { current, profiles } = useApp((state) => state.profiles)
  return (
    <Page title="Profiles">
      <p className="og-muted">
        A profile keeps its own preferences, recent repositories, favorites and open tabs, and can have a git identity of its own. Switching restarts opengit in the other profile; opening one in a new window runs it beside this one, so work and home can be open at once.
      </p>
      {profiles.map((profile) => {
        const inUse = profile.id === current
        const notes = [profileIdentity(profile), profile.syncGitconfig ? 'Keeps .gitconfig updated' : ''].filter(Boolean).join(' · ')
        return (
          <Row
            key={profile.id}
            label={
              <span>
                {profile.name} {inUse && <span className="og-badge og-badge--accent">in use</span>}
              </span>
            }
            hint={notes || undefined}
          >
            <div className="og-pref__inline" data-testid="profile-actions" data-profile={profile.id}>
              {!inUse && (
                <Button size="sm" onClick={() => void switchProfile(profile)}>
                  Switch to
                </Button>
              )}
              {!inUse && (
                <Button size="sm" onClick={() => void openProfileWindow(profile)}>
                  Open in new window
                </Button>
              )}
              <Button size="sm" onClick={() => void editProfile(profile)}>
                Edit…
              </Button>
              {!inUse && profile.id !== DEFAULT_PROFILE.id && (
                <Button size="sm" variant="danger" onClick={() => void removeProfile(profile)}>
                  Remove
                </Button>
              )}
            </div>
          </Row>
        )
      })}
      <div className="og-pref__toolbar">
        <Button variant="primary" onClick={() => void newProfile()}>
          New profile…
        </Button>
      </div>
    </Page>
  )
}

function WorkspacesSection() {
  const workspaces = useApp((state) => state.workspaces)
  const refresh = useApp((state) => state.refreshWorkspaces)
  const remove = async (id: string) => {
    if (await confirm({ title: 'Remove this workspace?', confirmLabel: 'Remove', danger: true })) {
      await api.app.deleteWorkspace(id)
      void refresh()
    }
  }
  return (
    <Page title="Workspaces">
      <p className="og-muted">A workspace is a named group of repositories that opens together, each in its own tab.</p>
      {workspaces.length === 0 && <EmptyState title="No workspaces">Create one from the welcome screen.</EmptyState>}
      {workspaces.map((workspace) => (
        <Row key={workspace.id} label={workspace.name} hint={workspace.repoPaths.join('\n')}>
          <Button size="sm" variant="danger" onClick={() => void remove(workspace.id)}>
            Remove
          </Button>
        </Row>
      ))}
    </Page>
  )
}

/** Opt-in experimental feature toggles; all new experimental toggles live here and default to off. */
function PreviewFeaturesSection() {
  const previewFeatures = useApp((state) => state.settings.previewFeatures)
  const update = useApp((state) => state.updateSettings)
  const set = (patch: Partial<typeof previewFeatures>) => void update({ previewFeatures: patch })
  return (
    <Page title="Preview features">
      <p className="og-muted">
        Experimental features that are off by default. Turn them on to try them early; their behaviour may change.
      </p>
      {PREVIEW_FEATURES.map((feature) => (
        <SwitchRow
          key={feature.key}
          label={feature.label}
          hint={feature.hint}
          value={previewFeatures[feature.key]}
          onChange={(value) => set({ [feature.key]: value })}
        />
      ))}
    </Page>
  )
}

function AboutSection({ info }: { info: AppInfo | null }) {
  if (!info) return null
  return (
    <Page title="About">
      <p>A cross-platform Git client.</p>
      <AboutContent info={info} />
    </Page>
  )
}

function ConflictPreventionSection({
  repoPath,
  repoCommonDir,
  repoName,
}: {
  repoPath: string
  repoCommonDir?: string
  repoName: string
}) {
  const settings = useApp((state) => state.settings)
  const update = useApp((state) => state.updateSettings)
  const showPreferences = useApp((state) => state.showPreferences)
  const repoKey = normalizeConflictRepoKey(repoCommonDir ?? repoPath)
  const repoConfig = conflictPreventionFor(settings, repoKey)
  const savedText = repoConfig.baseBranches.join('\n')

  const [text, setText] = useState(savedText)
  const latestRef = useRef({ repoKey, text, dirty: false })
  latestRef.current.repoKey = repoKey
  latestRef.current.text = text

  useEffect(() => {
    setText(savedText)
    latestRef.current.dirty = false
  }, [savedText, repoKey])

  const saveText = (targetRepoKey: string, value: string) => {
    const parsed = parseBaseBranchPatternsText(value)
    const latestSettings = useApp.getState().settings
    const currentConfig = conflictPreventionFor(latestSettings, targetRepoKey)
    if (
      parsed.length === currentConfig.baseBranches.length &&
      parsed.every((item, index) => item === currentConfig.baseBranches[index])
    ) {
      return
    }
    const nextMap = normalizeConflictPrevention({
      ...latestSettings.conflictPrevention,
      [targetRepoKey]: { enabled: currentConfig.enabled, baseBranches: parsed },
    })
    void update({ conflictPrevention: nextMap })
  }

  useEffect(() => {
    if (!latestRef.current.dirty) return
    const timer = window.setTimeout(() => {
      latestRef.current.dirty = false
      saveText(repoKey, text)
    }, 250)
    return () => window.clearTimeout(timer)
  }, [text, repoKey])

  useEffect(() => {
    const capturedKey = repoKey
    return () => {
      if (latestRef.current.dirty && latestRef.current.repoKey === capturedKey) {
        latestRef.current.dirty = false
        saveText(capturedKey, latestRef.current.text)
      }
    }
  }, [repoKey])

  const toggleEnabled = (enabled: boolean) => {
    const nextMap = normalizeConflictPrevention({
      ...settings.conflictPrevention,
      [repoKey]: { enabled, baseBranches: repoConfig.baseBranches },
    })
    void update({ conflictPrevention: nextMap })
  }

  return (
    <Page title="Conflict Prevention">
      <div className="og-conflict-pref">
        <div className="og-conflict-pref__row">
          <div className="og-conflict-pref__label">Enable proactive conflict detection with target branch</div>
          <div className="og-conflict-pref__field">
            <Toggle
              checked={repoConfig.enabled}
              onChange={toggleEnabled}
              label="Enable proactive conflict detection with target branch"
            />
            <div className="og-hint">
              Turning this off will disable proactive conflict detection only for {repoName}.
              <br />
              {settings.predictTargetConflicts ? (
                <>
                  To disable it globally, go to{' '}
                  <button type="button" className="og-pref__link" onClick={() => showPreferences('git')}>
                    Preferences &gt; Git
                  </button>
                  .
                </>
              ) : (
                <>
                  Proactive conflict detection is currently disabled globally in{' '}
                  <button type="button" className="og-pref__link" onClick={() => showPreferences('git')}>
                    Preferences &gt; Git
                  </button>
                  .
                </>
              )}
            </div>
          </div>
        </div>

        <div className="og-conflict-pref__row">
          <div className="og-conflict-pref__label">Base branches</div>
          <div className="og-conflict-pref__field">
            <TextArea
              mono
              rows={7}
              aria-label="Base branches"
              data-testid="conflict-base-branches"
              value={text}
              onChange={(event) => {
                latestRef.current.dirty = true
                setText(event.target.value)
              }}
              onBlur={() => {
                if (latestRef.current.dirty) {
                  latestRef.current.dirty = false
                  saveText(repoKey, text)
                }
              }}
            />
            <div className="og-hint">(1 per line)</div>
            <p className="og-conflict-pref__desc">
              When looking for conflicts, opengit will try to determine which &quot;base branch&quot; your active branch started from. You can improve its accuracy by limiting which branches are considered as a possible base branch.
            </p>
            <p className="og-conflict-pref__desc">
              If your current branch is associated with a pull request, opengit prioritizes checking the pull request&apos;s target branch, overriding branch filtering rules to ensure the most relevant conflicts are detected.
            </p>
            <div className="og-conflict-pref__examples">
              <div className="og-conflict-pref__example">
                <span className="og-conflict-pref__ex-pattern">
                  <code className="og-conflict-pref__code">origin/main</code>
                </span>
                <span className="og-conflict-pref__ex-desc">
                  include a single branch (<code className="og-conflict-pref__code">main</code>) on{' '}
                  <code className="og-conflict-pref__code">origin</code>
                </span>
              </div>
              <div className="og-conflict-pref__example">
                <span className="og-conflict-pref__ex-pattern">
                  <code className="og-conflict-pref__code">origin/**</code>
                </span>
                <span className="og-conflict-pref__ex-desc">
                  include all branches on <code className="og-conflict-pref__code">origin</code>
                </span>
              </div>
              <div className="og-conflict-pref__example">
                <span className="og-conflict-pref__ex-pattern">
                  <code className="og-conflict-pref__code">origin/feature/**</code>
                </span>
                <span className="og-conflict-pref__ex-desc">
                  include branches on <code className="og-conflict-pref__code">origin</code> which begin with{' '}
                  <code className="og-conflict-pref__code">feature/</code>
                </span>
              </div>
              <div className="og-conflict-pref__example">
                <span className="og-conflict-pref__ex-pattern">
                  <code className="og-conflict-pref__code">!origin/abc</code>
                </span>
                <span className="og-conflict-pref__ex-desc">
                  exclude a single branch (<code className="og-conflict-pref__code">abc</code>) on{' '}
                  <code className="og-conflict-pref__code">origin</code>
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </Page>
  )
}

function parseNonNegativeWholeNumber(value: string, unit: string): { value: number } | { error: string } {
  const trimmed = value.trim()
  if (!/^\d+$/.test(trimmed)) return { error: `Enter a non-negative whole number of ${unit}.` }
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed) || parsed < 0) return { error: `Enter a non-negative whole number of ${unit}.` }
  return { value: parsed }
}

function parseMessageMaxHopsInput(value: string): { value: number } | { error: string } {
  const trimmed = value.trim()
  if (!trimmed || !/^\d+$/.test(trimmed)) {
    return { error: 'Enter a non-negative whole number of hops (0 for unlimited).' }
  }
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return {
      error: `Enter a whole number up to ${Number.MAX_SAFE_INTEGER.toLocaleString('en-US')} (0 for unlimited).`,
    }
  }
  return { value: parsed }
}

interface PreferencesTabItem<T extends string> {
  id: T
  label: string
  testId?: string
  content: ReactNode
}

/** Reusable accessible tab strip for Preferences sections with multiple sub-areas. */
function PreferencesTabs<T extends string>({
  label,
  tabs,
  activeTab,
  onChange,
  panelTestIdPrefix,
}: {
  label: string
  tabs: readonly PreferencesTabItem<T>[]
  activeTab: T
  onChange: (next: T) => void
  panelTestIdPrefix?: string
}) {
  const baseId = useId()
  const tabRefs = useRef<Partial<Record<T, HTMLButtonElement | null>>>({})
  const current = tabs.find((tab) => tab.id === activeTab) ?? tabs[0]

  const selectByIndex = (index: number) => {
    const count = tabs.length
    if (count === 0) return
    const wrapped = ((index % count) + count) % count
    const target = tabs[wrapped]
    if (!target) return
    onChange(target.id)
    tabRefs.current[target.id]?.focus()
  }

  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key === 'ArrowRight') {
      event.preventDefault()
      selectByIndex(index + 1)
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault()
      selectByIndex(index - 1)
    } else if (event.key === 'Home') {
      event.preventDefault()
      selectByIndex(0)
    } else if (event.key === 'End') {
      event.preventDefault()
      selectByIndex(tabs.length - 1)
    }
  }

  if (!current) return null
  return (
    <div className="og-pref__tabs-wrap">
      <div className="og-pref__tabs" role="tablist" aria-label={label}>
        {tabs.map((tab, index) => {
          const isActive = tab.id === current.id
          return (
            <button
              key={tab.id}
              ref={(el) => {
                tabRefs.current[tab.id] = el
              }}
              type="button"
              role="tab"
              id={`${baseId}-tab-${tab.id}`}
              aria-selected={isActive}
              aria-controls={`${baseId}-panel-${tab.id}`}
              tabIndex={isActive ? 0 : -1}
              data-testid={tab.testId}
              className={cx('og-pref__tab', isActive && 'og-pref__tab--active')}
              onClick={() => onChange(tab.id)}
              onKeyDown={(event) => onTabKeyDown(event, index)}
            >
              {tab.label}
            </button>
          )
        })}
      </div>
      <div
        role="tabpanel"
        id={`${baseId}-panel-${current.id}`}
        aria-labelledby={`${baseId}-tab-${current.id}`}
        data-testid={panelTestIdPrefix ? `${panelTestIdPrefix}-${current.id}` : undefined}
        className="og-pref__tabpanel"
      >
        {current.content}
      </div>
    </div>
  )
}

function matchesTimezoneQuery(zone: string, rawQuery: string): boolean {
  const query = rawQuery.trim().toLowerCase()
  if (!query) return true
  const lower = zone.toLowerCase()
  if (lower.includes(query)) return true
  const normalizedZone = lower.replace(/[\s/_-]+/g, ' ')
  const normalizedQuery = query.replace(/[\s/_-]+/g, ' ')
  return normalizedZone.includes(normalizedQuery)
}

/** Searchable, selectable IANA timezone combobox validated through `Intl`. */
function TimezonePicker({
  value,
  onChange,
  testId,
}: {
  value: string
  onChange: (timezone: string) => void
  testId?: string
}) {
  const listboxId = useId()
  const inputRef = useRef<HTMLInputElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)

  const allTimezones = useMemo(() => listIanaTimezones(value), [value])
  const [text, setText] = useState(value)
  const [error, setError] = useState<string | undefined>()
  const [open, setOpen] = useState(false)
  const [isFiltering, setIsFiltering] = useState(false)
  const [activeIndex, setActiveIndex] = useState(-1)

  useEffect(() => {
    setText(value)
    setError(undefined)
    setIsFiltering(false)
  }, [value])

  const filteredTimezones = useMemo(
    () => (isFiltering ? allTimezones.filter((zone) => matchesTimezoneQuery(zone, text)) : allTimezones),
    [allTimezones, isFiltering, text],
  )

  useEffect(() => {
    if (!open) {
      setActiveIndex(-1)
      return
    }
    if (filteredTimezones.length === 0) {
      setActiveIndex(-1)
      return
    }
    const currentIdx = filteredTimezones.indexOf(value)
    setActiveIndex(isFiltering ? 0 : currentIdx >= 0 ? currentIdx : 0)
  }, [open, isFiltering, filteredTimezones, value])

  useEffect(() => {
    if (!open || activeIndex < 0) return
    const optionEl = listRef.current?.querySelector<HTMLElement>(`[data-option-index="${activeIndex}"]`)
    optionEl?.scrollIntoView({ block: 'nearest' })
  }, [open, activeIndex])

  const selectZone = (zone: string) => {
    const canonical = normalizeIanaTimezone(zone)
    if (!canonical) {
      setError('Enter or choose a valid IANA timezone (for example, UTC or America/New_York).')
      return
    }
    setError(undefined)
    setText(canonical)
    setOpen(false)
    setIsFiltering(false)
    if (canonical !== value) {
      onChange(canonical)
    }
  }

  const commitTyped = (raw: string) => {
    const trimmed = raw.trim()
    if (trimmed === value) {
      setError(undefined)
      setText(value)
      return
    }
    const canonical = normalizeIanaTimezone(trimmed)
    if (!canonical) {
      setError('Enter or choose a valid IANA timezone (for example, UTC or America/New_York).')
      return
    }
    setError(undefined)
    setText(canonical)
    if (canonical !== value) {
      onChange(canonical)
    }
  }

  const onInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (!open) {
        setOpen(true)
        return
      }
      if (filteredTimezones.length > 0) {
        setActiveIndex((prev) => (prev + 1) % filteredTimezones.length)
      }
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (!open) {
        setOpen(true)
        return
      }
      if (filteredTimezones.length > 0) {
        setActiveIndex((prev) => (prev <= 0 ? filteredTimezones.length - 1 : prev - 1))
      }
    } else if (event.key === 'Enter') {
      event.preventDefault()
      const trimmed = text.trim()
      const typedCanonical = normalizeIanaTimezone(trimmed)
      if (!trimmed) {
        setOpen(false)
        setIsFiltering(false)
        commitTyped(trimmed)
      } else if (typedCanonical && (!isFiltering || filteredTimezones[activeIndex] === typedCanonical)) {
        selectZone(typedCanonical)
      } else if (open && activeIndex >= 0 && filteredTimezones[activeIndex]) {
        selectZone(filteredTimezones[activeIndex])
      } else {
        setOpen(false)
        setIsFiltering(false)
        commitTyped(trimmed)
      }
    } else if (event.key === 'Escape') {
      if (open || text !== value || error) {
        event.preventDefault()
        setOpen(false)
        setIsFiltering(false)
        setText(value)
        setError(undefined)
      }
    }
  }

  const activeOptionId = open && activeIndex >= 0 && filteredTimezones[activeIndex] ? `${listboxId}-opt-${activeIndex}` : undefined

  return (
    <div className="og-field og-tz-picker">
      <div className="og-tz-picker__control">
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          autoComplete="off"
          spellCheck={false}
          aria-label="Timezone"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={open ? listboxId : undefined}
          aria-activedescendant={activeOptionId}
          aria-invalid={error ? true : undefined}
          data-testid={testId}
          className={cx('og-input og-input--mono og-tz-picker__input', error && 'og-input--invalid')}
          value={text}
          placeholder="Search IANA timezone…"
          onFocus={() => {
            setOpen(true)
          }}
          onChange={(event) => {
            setText(event.target.value)
            setIsFiltering(true)
            setOpen(true)
            if (error) setError(undefined)
          }}
          onBlur={() => {
            setOpen(false)
            setIsFiltering(false)
            commitTyped(text)
          }}
          onKeyDown={onInputKeyDown}
        />
        <button
          type="button"
          tabIndex={-1}
          aria-label={open ? 'Close timezone list' : 'Open timezone list'}
          className="og-tz-picker__toggle"
          onMouseDown={(event) => {
            event.preventDefault()
            if (open) {
              setOpen(false)
            } else {
              setIsFiltering(false)
              setOpen(true)
              inputRef.current?.focus()
            }
          }}
        >
          <ChevronDown className={cx('og-tz-picker__chevron', open && 'og-tz-picker__chevron--open')} aria-hidden />
        </button>
      </div>
      {open && (
        <div
          ref={listRef}
          id={listboxId}
          role="listbox"
          aria-label="IANA timezones"
          data-testid={testId ? `${testId}-listbox` : undefined}
          className="og-tz-picker__menu"
        >
          {filteredTimezones.length === 0 ? (
            <div className="og-tz-picker__empty">No matching IANA timezones</div>
          ) : (
            filteredTimezones.map((zone, index) => {
              const selected = zone === value
              const active = index === activeIndex
              return (
                <div
                  key={zone}
                  id={`${listboxId}-opt-${index}`}
                  role="option"
                  aria-selected={selected}
                  data-option-index={index}
                  data-value={zone}
                  className={cx(
                    'og-tz-picker__option',
                    active && 'og-tz-picker__option--active',
                    selected && 'og-tz-picker__option--selected',
                  )}
                  onMouseEnter={() => setActiveIndex(index)}
                  onMouseDown={(event) => {
                    event.preventDefault()
                    selectZone(zone)
                  }}
                >
                  <span className="og-tz-picker__option-label og-truncate">{zone}</span>
                  {selected && <Check className="og-tz-picker__check" aria-hidden />}
                </div>
              )
            })
          )}
        </div>
      )}
      {error && (
        <div className="og-error-text" data-testid={testId ? `${testId}-error` : undefined}>
          {error}
        </div>
      )}
    </div>
  )
}

type BotsPrefTabId = 'about-me' | 'chat' | 'communication' | 'idle-compaction' | 'diagnostics'

/** Profile-level settings for persistent AI bots. */
function BotsSection() {
  const bots = useApp((state) => state.settings.bots)
  const userContext = useApp((state) => state.settings.userContext)
  const profiles = useApp((state) => state.profiles)
  const update = useApp((state) => state.updateSettings)
  const requestedSubTab = useApp((state) => state.preferencesSubTab)
  const [activeTab, setActiveTab] = useState<BotsPrefTabId>('about-me')

  useEffect(() => {
    if (
      requestedSubTab === 'about-me' ||
      requestedSubTab === 'chat' ||
      requestedSubTab === 'communication' ||
      requestedSubTab === 'idle-compaction' ||
      requestedSubTab === 'diagnostics'
    ) {
      setActiveTab(requestedSubTab)
    }
  }, [requestedSubTab])

  const activeProfile = profiles.profiles.find((profile) => profile.id === profiles.current)
  const namePlaceholder = activeProfile?.authorName.trim() || 'Optional display name'

  const savedName = userContext.name
  const savedTimezone = userContext.timezone
  const savedAboutMe = userContext.aboutMe
  const [nameText, setNameText] = useState(savedName)
  const [aboutMeText, setAboutMeText] = useState(savedAboutMe)
  const [aboutMeSaveStatus, setAboutMeSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle')
  const aboutMeSaveSeqRef = useRef(0)
  const aboutMeSavedTimerRef = useRef<number | null>(null)
  const aboutMeId = useId()
  const aboutMeHintId = `${aboutMeId}-hint`
  const aboutMeCounterId = `${aboutMeId}-counter`
  const aboutMeErrorId = `${aboutMeId}-error`

  const clearAboutMeSavedTimer = () => {
    if (aboutMeSavedTimerRef.current !== null) {
      window.clearTimeout(aboutMeSavedTimerRef.current)
      aboutMeSavedTimerRef.current = null
    }
  }

  useEffect(() => {
    return () => {
      aboutMeSaveSeqRef.current++
      clearAboutMeSavedTimer()
    }
  }, [])

  useEffect(() => {
    setNameText(savedName)
  }, [savedName, profiles.current])

  useEffect(() => {
    setAboutMeText(savedAboutMe)
  }, [savedAboutMe, profiles.current])

  useEffect(() => {
    aboutMeSaveSeqRef.current++
    clearAboutMeSavedTimer()
    setAboutMeSaveStatus('idle')
  }, [profiles.current])

  const commitUserName = () => {
    const normalized = normalizeUserContextName(nameText)
    setNameText(normalized)
    if (normalized !== savedName) {
      void update({ userContext: { name: normalized } })
    }
  }

  const aboutMeLength = aboutMeText.replace(/\r\n?/g, '\n').length
  const isAboutMeOverLimit = aboutMeLength > USER_CONTEXT_ABOUT_MAX_CHARS
  const aboutMeError = isAboutMeOverLimit
    ? `About you must be ${USER_CONTEXT_ABOUT_MAX_CHARS.toLocaleString('en-US')} characters or fewer.`
    : aboutMeSaveStatus === 'error'
      ? 'Could not save changes. Please try again.'
      : undefined
  const aboutMeDescribedBy = [aboutMeHintId, aboutMeCounterId, aboutMeError ? aboutMeErrorId : undefined]
    .filter(Boolean)
    .join(' ')

  const commitUserAboutMe = async () => {
    if (isAboutMeOverLimit) return
    const normalized = normalizeUserContextAboutMe(aboutMeText)
    setAboutMeText(normalized)
    if (normalized === savedAboutMe) {
      if (aboutMeSaveStatus === 'error') setAboutMeSaveStatus('idle')
      return
    }
    const seq = ++aboutMeSaveSeqRef.current
    clearAboutMeSavedTimer()
    setAboutMeSaveStatus('saving')
    const ok = await update({ userContext: { aboutMe: normalized } })
    if (aboutMeSaveSeqRef.current !== seq) return
    if (ok) {
      setAboutMeSaveStatus('saved')
      aboutMeSavedTimerRef.current = window.setTimeout(() => {
        aboutMeSavedTimerRef.current = null
        if (aboutMeSaveSeqRef.current === seq) {
          setAboutMeSaveStatus('idle')
        }
      }, 2500)
    } else {
      setAboutMeSaveStatus('error')
    }
  }

  const defaultIdleMinutes = Math.round(DEFAULT_BOTS_SETTINGS.resumeCompactIdleMs / 60_000)
  const savedIdleMinutes = String(Math.round(bots.resumeCompactIdleMs / 60_000))
  const savedMinTokens = String(bots.resumeCompactMinTokens)
  const savedMaxHops = String(bots.messageMaxHops)
  const savedCollapseMaxLines = String(bots.messageCollapseMaxLines)

  const [idleMinutesText, setIdleMinutesText] = useState(savedIdleMinutes)
  const [idleMinutesError, setIdleMinutesError] = useState<string | undefined>()
  const [minTokensText, setMinTokensText] = useState(savedMinTokens)
  const [minTokensError, setMinTokensError] = useState<string | undefined>()
  const [maxHopsText, setMaxHopsText] = useState(savedMaxHops)
  const [maxHopsError, setMaxHopsError] = useState<string | undefined>()
  const [collapseMaxLinesText, setCollapseMaxLinesText] = useState(savedCollapseMaxLines)
  const [collapseMaxLinesError, setCollapseMaxLinesError] = useState<string | undefined>()

  useEffect(() => {
    setIdleMinutesText(savedIdleMinutes)
    setIdleMinutesError(undefined)
  }, [savedIdleMinutes])

  useEffect(() => {
    setMinTokensText(savedMinTokens)
    setMinTokensError(undefined)
  }, [savedMinTokens])

  useEffect(() => {
    setMaxHopsText(savedMaxHops)
    setMaxHopsError(undefined)
  }, [savedMaxHops, profiles.current])

  useEffect(() => {
    setCollapseMaxLinesText(savedCollapseMaxLines)
    setCollapseMaxLinesError(undefined)
  }, [savedCollapseMaxLines, profiles.current])

  const commitMessageCollapseMaxLines = () => {
    const parsed = parseMessageCollapseMaxLinesInput(collapseMaxLinesText)
    if ('error' in parsed) {
      setCollapseMaxLinesError(parsed.error)
      return
    }
    setCollapseMaxLinesError(undefined)
    setCollapseMaxLinesText(String(parsed.value))
    if (parsed.value !== bots.messageCollapseMaxLines) {
      void update({ bots: { messageCollapseMaxLines: parsed.value } })
    }
  }

  const resetMessageCollapseMaxLines = () => {
    setCollapseMaxLinesError(undefined)
    setCollapseMaxLinesText(String(DEFAULT_BOTS_SETTINGS.messageCollapseMaxLines))
    if (bots.messageCollapseMaxLines !== DEFAULT_BOTS_SETTINGS.messageCollapseMaxLines) {
      void update({ bots: { messageCollapseMaxLines: DEFAULT_BOTS_SETTINGS.messageCollapseMaxLines } })
    }
  }

  const commitMessageMaxHops = () => {
    const parsed = parseMessageMaxHopsInput(maxHopsText)
    if ('error' in parsed) {
      setMaxHopsError(parsed.error)
      return
    }
    setMaxHopsError(undefined)
    setMaxHopsText(String(parsed.value))
    if (parsed.value !== bots.messageMaxHops) {
      void update({ bots: { messageMaxHops: parsed.value } })
    }
  }

  const resetMessageMaxHops = () => {
    setMaxHopsError(undefined)
    setMaxHopsText(String(DEFAULT_BOTS_SETTINGS.messageMaxHops))
    if (bots.messageMaxHops !== DEFAULT_BOTS_SETTINGS.messageMaxHops) {
      void update({ bots: { messageMaxHops: DEFAULT_BOTS_SETTINGS.messageMaxHops } })
    }
  }

  const commitIdleMinutes = () => {
    const trimmed = idleMinutesText.trim()
    if (!trimmed) {
      setIdleMinutesError(undefined)
      setIdleMinutesText(String(defaultIdleMinutes))
      if (bots.resumeCompactIdleMs !== DEFAULT_BOTS_SETTINGS.resumeCompactIdleMs) {
        void update({ bots: { resumeCompactIdleMs: DEFAULT_BOTS_SETTINGS.resumeCompactIdleMs } })
      }
      return
    }
    const parsed = parseNonNegativeWholeNumber(trimmed, 'minutes')
    if ('error' in parsed) {
      setIdleMinutesError(parsed.error)
      return
    }
    setIdleMinutesError(undefined)
    if (trimmed === savedIdleMinutes) {
      setIdleMinutesText(trimmed)
      return
    }
    setIdleMinutesText(String(parsed.value))
    const nextMs = parsed.value * 60_000
    if (nextMs !== bots.resumeCompactIdleMs) {
      void update({ bots: { resumeCompactIdleMs: nextMs } })
    }
  }

  const commitMinTokens = () => {
    const trimmed = minTokensText.trim()
    if (!trimmed) {
      setMinTokensError(undefined)
      setMinTokensText(String(DEFAULT_BOTS_SETTINGS.resumeCompactMinTokens))
      if (bots.resumeCompactMinTokens !== DEFAULT_BOTS_SETTINGS.resumeCompactMinTokens) {
        void update({ bots: { resumeCompactMinTokens: DEFAULT_BOTS_SETTINGS.resumeCompactMinTokens } })
      }
      return
    }
    const parsed = parseNonNegativeWholeNumber(trimmed, 'tokens')
    if ('error' in parsed) {
      setMinTokensError(parsed.error)
      return
    }
    setMinTokensError(undefined)
    setMinTokensText(String(parsed.value))
    if (parsed.value !== bots.resumeCompactMinTokens) {
      void update({ bots: { resumeCompactMinTokens: parsed.value } })
    }
  }

  const idleDisabled = bots.resumeCompactIdleMs <= 0
  const tabs: readonly PreferencesTabItem<BotsPrefTabId>[] = [
    {
      id: 'about-me',
      label: 'About me',
      testId: 'bots-tab-about-me',
      content: (
        <Group>
          <Row
            label="Your name"
            hint="Optional. Bots use this to know what to call you; it is written into each bot's generated AGENTS.md."
          >
            <TextField
              aria-label="Your name"
              data-testid="bots-user-name"
              placeholder={namePlaceholder}
              maxLength={USER_CONTEXT_NAME_MAX_CHARS}
              value={nameText}
              onChange={(event) => setNameText(event.target.value)}
              onBlur={commitUserName}
              onKeyDown={(event) => {
                if (event.key === 'Enter') event.currentTarget.blur()
                else if (event.key === 'Escape') setNameText(savedName)
              }}
            />
          </Row>
          <Row
            label="Timezone"
            hint="IANA timezone used by bots to interpret dates and times. Defaults to your detected system timezone and is stored per profile."
          >
            <TimezonePicker
              value={savedTimezone}
              testId="bots-user-timezone"
              onChange={(timezone) => void update({ userContext: { timezone } })}
            />
          </Row>
          <div className="og-pref__row og-pref__row--stack og-pref__bots-about">
            <div className="og-pref__label">
              <label className="og-pref__bots-about-label" htmlFor={aboutMeId}>
                About you
              </label>
              <div id={aboutMeHintId} className="og-hint">
                Optional. Free-form plain text or Markdown shared with every bot in this profile and written into each
                bot&apos;s generated AGENTS.md (up to {USER_CONTEXT_ABOUT_MAX_CHARS.toLocaleString('en-US')} characters).
                Do not include secrets or credentials.
              </div>
            </div>
            <div className="og-pref__bots-about-field">
              <textarea
                id={aboutMeId}
                data-testid="bots-user-about"
                rows={6}
                className={cx('og-textarea og-pref__bots-about-textarea', aboutMeError && 'og-input--invalid')}
                aria-describedby={aboutMeDescribedBy}
                aria-invalid={aboutMeError ? true : undefined}
                placeholder="Role, working preferences, tech stack, or standing context every bot should know…"
                value={aboutMeText}
                onChange={(event) => {
                  aboutMeSaveSeqRef.current++
                  setAboutMeText(event.target.value)
                  if (aboutMeSaveStatus !== 'idle') {
                    clearAboutMeSavedTimer()
                    setAboutMeSaveStatus('idle')
                  }
                }}
                onBlur={() => void commitUserAboutMe()}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    if (aboutMeText !== savedAboutMe || aboutMeSaveStatus !== 'idle') {
                      event.preventDefault()
                      event.stopPropagation()
                      aboutMeSaveSeqRef.current++
                      clearAboutMeSavedTimer()
                      setAboutMeText(savedAboutMe)
                      setAboutMeSaveStatus('idle')
                    }
                  }
                }}
              />
              <div className="og-pref__bots-about-meta">
                <div className="og-pref__bots-about-feedback">
                  {aboutMeError ? (
                    <span id={aboutMeErrorId} role="alert" className="og-error-text" data-testid="bots-user-about-error">
                      {aboutMeError}
                    </span>
                  ) : aboutMeSaveStatus === 'saving' ? (
                    <span className="og-pref__bots-about-status" role="status" aria-live="polite" data-testid="bots-user-about-status">
                      Saving…
                    </span>
                  ) : aboutMeSaveStatus === 'saved' ? (
                    <span
                      className="og-pref__bots-about-status og-pref__bots-about-status--saved"
                      role="status"
                      aria-live="polite"
                      data-testid="bots-user-about-saved"
                    >
                      Saved
                    </span>
                  ) : (
                    <span className="og-pref__bots-about-status">Saves when you leave this field. Press Escape to revert.</span>
                  )}
                </div>
                <span
                  id={aboutMeCounterId}
                  className={cx('og-pref__bots-about-counter', isAboutMeOverLimit && 'og-pref__bots-about-counter--over')}
                  data-testid="bots-user-about-counter"
                >
                  {aboutMeLength.toLocaleString('en-US')} / {USER_CONTEXT_ABOUT_MAX_CHARS.toLocaleString('en-US')}
                </span>
              </div>
            </div>
          </div>
        </Group>
      ),
    },
    {
      id: 'chat',
      label: 'Chat',
      testId: 'bots-tab-chat',
      content: (
        <Group>
          <Row
            label="Collapse long messages after (lines)"
            hint={`Collapse long bot chat messages after this many rendered visual lines with a Show more / Show less toggle (default ${DEFAULT_BOTS_SETTINGS.messageCollapseMaxLines}; enter 0 for unlimited / collapsing disabled). Applies to Desktop and Remote Web bot chats.`}
          >
            <div className="og-pref__inline og-pref__default-branch og-pref__bots-hops">
              <TextField
                mono
                inputMode="numeric"
                aria-label="Collapse long messages after (lines)"
                data-testid="bots-message-collapse-max-lines"
                placeholder={String(DEFAULT_BOTS_SETTINGS.messageCollapseMaxLines)}
                value={collapseMaxLinesText}
                error={collapseMaxLinesError}
                hint={
                  !collapseMaxLinesError && bots.messageCollapseMaxLines === 0 ? (
                    <span data-testid="bots-message-collapse-max-lines-status">Unlimited (collapsing disabled)</span>
                  ) : undefined
                }
                onChange={(event) => {
                  setCollapseMaxLinesText(event.target.value)
                  if (collapseMaxLinesError) setCollapseMaxLinesError(undefined)
                }}
                onBlur={commitMessageCollapseMaxLines}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.currentTarget.blur()
                  } else if (event.key === 'Escape') {
                    setCollapseMaxLinesText(savedCollapseMaxLines)
                    setCollapseMaxLinesError(undefined)
                  }
                }}
              />
              <Button
                size="sm"
                data-testid="bots-message-collapse-max-lines-reset"
                disabled={
                  bots.messageCollapseMaxLines === DEFAULT_BOTS_SETTINGS.messageCollapseMaxLines &&
                  collapseMaxLinesText === String(DEFAULT_BOTS_SETTINGS.messageCollapseMaxLines) &&
                  !collapseMaxLinesError
                }
                onClick={resetMessageCollapseMaxLines}
              >
                Reset
              </Button>
            </div>
          </Row>
        </Group>
      ),
    },
    {
      id: 'communication',
      label: 'Communication',
      testId: 'bots-tab-communication',
      content: (
        <Group>
          <Row
            label="Maximum bot-to-bot chain hops"
            hint={`Maximum hops allowed in a bot-to-bot message chain before stopping (default ${DEFAULT_BOTS_SETTINGS.messageMaxHops}; enter 0 for unlimited chain depth). Cycle detection, hourly budgets, and team fan-out limits remain enforced.`}
          >
            <div className="og-pref__inline og-pref__default-branch og-pref__bots-hops">
              <TextField
                mono
                inputMode="numeric"
                aria-label="Maximum bot-to-bot chain hops"
                data-testid="bots-message-max-hops"
                placeholder={String(DEFAULT_BOTS_SETTINGS.messageMaxHops)}
                value={maxHopsText}
                error={maxHopsError}
                hint={
                  !maxHopsError && bots.messageMaxHops === 0 ? (
                    <span data-testid="bots-message-max-hops-status">Unlimited (hop-depth cap disabled)</span>
                  ) : undefined
                }
                onChange={(event) => {
                  setMaxHopsText(event.target.value)
                  if (maxHopsError) setMaxHopsError(undefined)
                }}
                onBlur={commitMessageMaxHops}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.currentTarget.blur()
                  } else if (event.key === 'Escape') {
                    setMaxHopsText(savedMaxHops)
                    setMaxHopsError(undefined)
                  }
                }}
              />
              <Button
                size="sm"
                data-testid="bots-message-max-hops-reset"
                disabled={
                  bots.messageMaxHops === DEFAULT_BOTS_SETTINGS.messageMaxHops &&
                  maxHopsText === String(DEFAULT_BOTS_SETTINGS.messageMaxHops) &&
                  !maxHopsError
                }
                onClick={resetMessageMaxHops}
              >
                Reset
              </Button>
            </div>
          </Row>
        </Group>
      ),
    },
    {
      id: 'idle-compaction',
      label: 'Idle compaction',
      testId: 'bots-tab-idle-compaction',
      content: (
        <Group>
          <Row
            label="Idle compaction threshold (minutes)"
            hint={`Compact idle bot sessions after this many minutes to avoid uncached full-context turns (default ${defaultIdleMinutes}; 0 disables idle compaction).`}
          >
            <TextField
              mono
              inputMode="numeric"
              aria-label="Idle compaction threshold (minutes)"
              data-testid="bots-idle-threshold-minutes"
              placeholder={String(defaultIdleMinutes)}
              value={idleMinutesText}
              error={idleMinutesError}
              onChange={(event) => {
                setIdleMinutesText(event.target.value)
                if (idleMinutesError) setIdleMinutesError(undefined)
              }}
              onBlur={commitIdleMinutes}
              onKeyDown={(event) => {
                if (event.key === 'Enter') event.currentTarget.blur()
              }}
            />
          </Row>
          <Row
            label="Idle compaction token floor"
            hint={`Skip idle compaction when estimated active context is below this token count (default ${DEFAULT_BOTS_SETTINGS.resumeCompactMinTokens.toLocaleString()}).`}
          >
            <TextField
              mono
              inputMode="numeric"
              aria-label="Idle compaction token floor"
              data-testid="bots-idle-min-tokens"
              placeholder={String(DEFAULT_BOTS_SETTINGS.resumeCompactMinTokens)}
              value={minTokensText}
              error={minTokensError}
              onChange={(event) => {
                setMinTokensText(event.target.value)
                if (minTokensError) setMinTokensError(undefined)
              }}
              onBlur={commitMinTokens}
              onKeyDown={(event) => {
                if (event.key === 'Enter') event.currentTarget.blur()
              }}
            />
          </Row>
          <SwitchRow
            label="Compact proactively while idle"
            hint={
              idleDisabled
                ? 'Disabled while the idle compaction threshold is 0. Your preference is preserved.'
                : 'Enabled by default: arm a background timer after each reply to compact once the idle threshold elapses. Turn off to fall back to lazy compact-on-resume when sending the next message.'
            }
            value={bots.proactiveIdleCompact}
            disabled={idleDisabled}
            testId="bots-proactive-idle-compact"
            onChange={(proactiveIdleCompact) => void update({ bots: { proactiveIdleCompact } })}
          />
        </Group>
      ),
    },
    {
      id: 'diagnostics',
      label: 'Diagnostics',
      testId: 'bots-tab-diagnostics',
      content: (
        <Group>
          <SwitchRow
            label="Record full AI requests and responses"
            hint="Enabled by default: full AI provider requests and responses are recorded locally in the bot activity log for diagnostics (newest 200 or 7 days per bot; image bytes elided, headers excluded). Turning this off stops new captures without deleting existing exchanges."
            value={bots.recordAiExchanges}
            testId="bots-record-ai-exchanges"
            onChange={(recordAiExchanges) => void update({ bots: { recordAiExchanges } })}
          />
          <SwitchRow
            label="Record AI usage and cost metrics"
            hint="Enabled by default: lightweight token, cost, latency, delegation lineage, tool usage, offered-tool, and skill lookup metrics are recorded locally for the Bots Dashboard (90 days raw, 2 years rollups; no prompts, tool arguments/outputs, skill instructions, or secrets), independent of full request/response capture. Turning this off stops new metric recording without deleting existing metrics."
            value={bots.recordAiMetrics}
            testId="bots-record-ai-metrics"
            onChange={(recordAiMetrics) => void update({ bots: { recordAiMetrics } })}
          />
        </Group>
      ),
    },
  ]

  return (
    <Page title="Bots">
      <PreferencesTabs
        label="Bots preferences"
        tabs={tabs}
        activeTab={activeTab}
        onChange={setActiveTab}
        panelTestIdPrefix="bots-tabpanel"
      />
    </Page>
  )
}

/** Application preferences. */
export function PreferencesView() {
  const tabs = useApp((state) => state.tabs)
  const requested = useApp((state) => state.preferencesSection)
  const preferencesRepoPath = useApp((state) => state.preferencesRepoPath)
  const showPreferences = useApp((state) => state.showPreferences)
  const info = useApp((state) => state.info)
  // Repository-level sections act on the selected repository tab, or the most recently opened one.
  const repoTab =
    (preferencesRepoPath
      ? tabs.find((tab): tab is Extract<Tab, { kind: 'repo' }> => tab.kind === 'repo' && samePath(tab.repoPath, preferencesRepoPath))
      : undefined) ?? [...tabs].reverse().find((tab): tab is Extract<Tab, { kind: 'repo' }> => tab.kind === 'repo')
  const repoPath = repoTab?.repoPath
  const current = NAV.find((item) => item.id === requested) ?? NAV[0]

  let content: ReactNode
  if (current.repo && !repoPath) {
    content = <EmptyState title="Open a repository first">These settings belong to a repository.</EmptyState>
  } else {
    switch (current.id) {
      case 'general':
        content = <GeneralSection />
        break
      case 'profiles':
        content = <ProfilesSection />
        break
      case 'graph':
        content = <GraphSection />
        break
      case 'diffs':
        content = <DiffsSection />
        break
      case 'git':
        content = <GitSection repoPath={repoPath} />
        break
      case 'tools':
        content = <ToolsSection repoPath={repoPath} />
        break
      case 'config':
        content = <ConfigSection repoPath={repoPath!} />
        break
      case 'hooks':
        content = <HooksSection repoPath={repoPath!} />
        break
      case 'lfs':
        content = <LfsSection repoPath={repoPath!} />
        break
      case 'gitflow':
        content = <GitflowSection repoPath={repoPath!} />
        break
      case 'conflict-prevention':
        content = (
          <ConflictPreventionSection
            repoPath={repoPath!}
            repoCommonDir={repoTab?.commonDir}
            repoName={repoTab?.worktree ?? repoTab?.name ?? baseName(repoPath!)}
          />
        )
        break
      case 'signing':
        content = <SigningSection repoPath={repoPath!} />
        break
      case 'github':
        content = <GitHubSection />
        break
      case 'azure':
        content = <AzureDevOpsSection />
        break
      case 'jira':
        content = <JiraSection />
        break
      case 'ssh':
        content = <SshSection />
        break
      case 'ai':
        content = <AiSection />
        break
      case 'agents':
        content = <AgentsSection repoPath={repoPath} />
        break
      case 'cli-agent-templates':
        content = <CliAgentTemplatesPreferences />
        break
      case 'bots':
        content = <BotsSection />
        break
      case 'bot-templates':
        content = <BotTemplatesPreferences />
        break
      case 'notifications':
        content = <NotificationPreferences />
        break
      case 'remote-access':
        content = <RemoteAccessPreferences />
        break
      case 'mcp':
        content = <McpPreferences />
        break
      case 'prompts':
        content = <PromptsPreferences repoPath={repoPath} repoCommonDir={repoTab?.commonDir} />
        break
      case 'secrets':
        content = <SecretsPreferences />
        break
      case 'workspaces':
        content = <WorkspacesSection />
        break
      case 'preview':
        content = <PreviewFeaturesSection />
        break
      case 'about':
        content = <AboutSection info={info} />
        break
    }
  }

  return (
    <div className="og-pref" data-testid="preferences">
      <nav className="og-pref__nav" aria-label="Preferences sections">
        {NAV.map((item) => (
          <button key={item.id} type="button" className={cx('og-pref__navitem', item.id === current.id && 'og-pref__navitem--active')} onClick={() => showPreferences(item.id)}>
            {item.label}
          </button>
        ))}
      </nav>
      <div className="og-pref__content">{content}</div>
    </div>
  )
}
