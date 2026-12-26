/**
 * Shipped system workflows and host/AI capability tools registered into the
 * workspace `ToolCatalog`.
 *
 * Includes the dogfooded "Assign to Agent" (`system.assign-issue-to-agent`)
 * workflow-backed issue action that replaces the bespoke renderer flow.
 */
import type { AiApi, AzureApi, GitHubApi, JiraApi } from '../shared/api'
import { azureOrgName, sameAzureOrganization } from '../shared/azure'
import { hostOf } from '../shared/github'
import { ISSUE_SUMMARY_FALLBACK_NOTICE } from '../shared/issueAssign'
import { preferencesAuthHint, type IssueProviderKind } from '../shared/issueTriage'
import { isAiConfigured } from '../shared/settings'
import type { AppSettings } from '../shared/types'
import {
  SYSTEM_ASSIGN_ACTION_ID,
  SYSTEM_ASSIGN_WORKFLOW_ID,
  type WorkflowHostActionEvent,
} from '../shared/workflows'
import type { CatalogTool, ToolCatalog, ToolContext } from './toolCatalog'
import type { SystemWorkflowSeed } from './workflows'

/** Delay before showing a sticky progress toast while AI summarizes an issue (avoids flashing on fast responses). */
export const DEFAULT_PROGRESS_TOAST_DELAY_MS = 250

export interface RegisterWorkflowCapabilityToolsOptions {
  loadSettings: () => Promise<AppSettings>
  ai: Pick<AiApi, 'summarizeIssue'>
  github?: Pick<GitHubApi, 'accounts' | 'connection'>
  gitlab?: { connection: (repoPath: string) => Promise<{ ready: boolean; slug: string | null }> }
  azure?: Pick<AzureApi, 'accounts' | 'connection'>
  jira?: Pick<JiraApi, 'account'>
  emitHostAction: (action: WorkflowHostActionEvent) => void
  /** Optional override for the progress toast delay during `ai_summarize_issue` (default: 250ms). */
  progressToastDelayMs?: number
}

function asRecord(args: unknown): Record<string, unknown> {
  return args && typeof args === 'object' ? (args as Record<string, unknown>) : {}
}

function actorRunIds(ctx: ToolContext): { runId: string; workflowId: string } {
  if (ctx.actor?.kind === 'workflow') {
    return { runId: ctx.actor.runId, workflowId: ctx.actor.workflowId }
  }
  return { runId: 'manual', workflowId: 'manual' }
}

export const WORKFLOW_CAPABILITY_TOOL_NAMES: readonly string[] = [
  'ai_summarize_issue',
  'get_provider_auth_hint',
  'ui_open_agent_session_dialog',
  'ui_show_toast',
  'ui_dismiss_toast',
]

/** Build the workspace capability tools used by workflows (AI issue summary, auth hint, host UI dialog/toast). */
export function createWorkflowCapabilityTools(options: RegisterWorkflowCapabilityToolsOptions): CatalogTool[] {
  const aiSummarizeIssueTool: CatalogTool = {
    name: 'ai_summarize_issue',
    label: 'Summarize issue with AI',
    category: 'opengit-read',
    scope: 'workspace',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    botEligible: false,
    workflowEligible: true,
    description:
      'Summarize an issue description and comments into a bounded task brief when an AI provider is configured in OpenGit settings. Returns { status: "ok" | "unconfigured" | "failed", summary?, reason? }.',
    parameters: {
      type: 'object',
      properties: {
        provider: { type: 'string', description: 'Provider display name (e.g. "GitHub", "Jira").' },
        ref: { type: 'string', description: 'Issue reference (e.g. "#7", "TEAM-7").' },
        title: { type: 'string', description: 'Issue title.' },
        labels: { type: 'array', items: { type: 'string' } },
        body: { type: 'string' },
        comments: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              author: { type: 'string' },
              createdAt: { type: 'number' },
              body: { type: 'string' },
            },
          },
        },
        progressToast: {
          type: 'boolean',
          description:
            'When true (default), shows a delayed sticky progress toast ("Summarizing <ref>…") if summarization takes longer than ~250ms and dismisses it when done.',
        },
      },
      required: ['provider', 'ref', 'title'],
      additionalProperties: false,
    },
    summarize(args) {
      const p = asRecord(args)
      return typeof p.ref === 'string' ? p.ref : ''
    },
    async handler(ctx, args) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { status: 'failed', reason: 'aborted' } }
      const p = asRecord(args)
      const settings = await options.loadSettings()
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { status: 'failed', reason: 'aborted' } }
      if (!isAiConfigured(settings.ai)) {
        return {
          text: 'AI is not configured.',
          details: { status: 'unconfigured' },
        }
      }

      const ref = typeof p.ref === 'string' ? p.ref.trim() : ''
      const rawComments = Array.isArray(p.comments) ? p.comments : []
      const comments = rawComments
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item) => ({
          author: typeof item.author === 'string' ? item.author : 'unknown',
          ...(typeof item.createdAt === 'number' ? { createdAt: item.createdAt } : {}),
          body: typeof item.body === 'string' ? item.body : '',
        }))

      const showProgressToast = p.progressToast !== false
      const { runId, workflowId } = actorRunIds(ctx)
      const progressToastKey = `ai-summarize-issue:${ref || 'issue'}`
      const progressDelayMs = Math.max(0, options.progressToastDelayMs ?? DEFAULT_PROGRESS_TOAST_DELAY_MS)
      let progressTimer: ReturnType<typeof setTimeout> | null = null
      let progressShown = false
      let progressDismissed = false

      const dismissProgressToast = () => {
        if (progressTimer !== null) {
          clearTimeout(progressTimer)
          progressTimer = null
        }
        if (progressShown && !progressDismissed) {
          progressDismissed = true
          options.emitHostAction({
            kind: 'dismiss-toast',
            runId,
            workflowId,
            key: progressToastKey,
          })
        }
      }

      if (showProgressToast) {
        progressTimer = setTimeout(() => {
          progressTimer = null
          if (progressDismissed || ctx.signal?.aborted) return
          progressShown = true
          options.emitHostAction({
            kind: 'toast',
            runId,
            workflowId,
            level: 'info',
            message: ref ? `Summarizing ${ref}…` : 'Summarizing issue…',
            key: progressToastKey,
            sticky: true,
          })
        }, progressDelayMs)
      }

      const onAbort = () => dismissProgressToast()
      ctx.signal?.addEventListener('abort', onAbort, { once: true })

      try {
        const result = await options.ai.summarizeIssue({
          provider: typeof p.provider === 'string' ? p.provider : 'Issue',
          ref,
          title: typeof p.title === 'string' ? p.title : '',
          labels: Array.isArray(p.labels) ? p.labels.filter((l): l is string => typeof l === 'string') : [],
          body: typeof p.body === 'string' ? p.body : '',
          comments,
        })
        if (result.status === 'ok') {
          return {
            text: result.summary,
            details: { status: 'ok', summary: result.summary },
          }
        }
        return {
          text: result.status === 'failed' ? result.reason : 'AI is not configured.',
          details: result,
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        return {
          text: reason,
          details: { status: 'failed', reason },
        }
      } finally {
        ctx.signal?.removeEventListener('abort', onAbort)
        dismissProgressToast()
      }
    },
  }

  const getProviderAuthHintTool: CatalogTool = {
    name: 'get_provider_auth_hint',
    label: 'Check provider auth hint',
    category: 'opengit-read',
    scope: 'workspace',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    botEligible: false,
    workflowEligible: true,
    description:
      'Resolve the repository forge slug (if missing) and check whether the issue provider relies on a Preferences token rather than CLI auth, returning any non-blocking agent session context notice.',
    parameters: {
      type: 'object',
      properties: {
        provider: { type: 'string', enum: ['github', 'gitlab', 'azure', 'jira', 'trello'] },
        repoPath: { type: 'string' },
        repoSlug: { type: 'string' },
        issueUrl: { type: 'string' },
      },
      required: ['provider'],
      additionalProperties: false,
    },
    summarize(args) {
      const p = asRecord(args)
      return typeof p.provider === 'string' ? p.provider : ''
    },
    async handler(ctx, args) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const p = asRecord(args)
      const provider = (typeof p.provider === 'string' ? p.provider.trim() : 'github') as IssueProviderKind
      const repoPath = typeof p.repoPath === 'string' ? p.repoPath.trim() : ''
      let repoSlug = typeof p.repoSlug === 'string' && p.repoSlug.trim() ? p.repoSlug.trim() : undefined
      const issueUrl = typeof p.issueUrl === 'string' ? p.issueUrl.trim() : undefined

      if (!repoSlug && repoPath) {
        if (provider === 'github' && options.github) {
          const conn = await options.github.connection(repoPath).catch(() => null)
          repoSlug = conn?.slug || undefined
        } else if (provider === 'gitlab' && options.gitlab) {
          const conn = await options.gitlab.connection(repoPath).catch(() => null)
          repoSlug = conn?.slug || undefined
        } else if (provider === 'azure' && options.azure) {
          const conn = await options.azure.connection(repoPath).catch(() => null)
          repoSlug = conn?.slug || undefined
        }
      }

      let hasPrefsToken = false
      if (provider === 'jira' && options.jira) {
        const account = await options.jira.account().catch(() => null)
        hasPrefsToken = Boolean(account && !account.refused)
      } else if (provider === 'github' && options.github) {
        const accounts = await options.github.accounts().catch(() => null)
        if (accounts) {
          const host = (repoSlug ? hostOf(repoSlug) : 'github.com').toLowerCase()
          hasPrefsToken = accounts.accounts.some((account) => !account.refused && account.host.toLowerCase() === host)
        }
      } else if (provider === 'azure' && options.azure) {
        const accounts = await options.azure.accounts().catch(() => null)
        if (accounts) {
          const org = (repoSlug ? azureOrgName(repoSlug) : null) ?? (issueUrl ? azureOrgName(issueUrl) : null)
          hasPrefsToken = accounts.accounts.some(
            (account) => !account.refused && (!org || sameAzureOrganization(account.organization, org)),
          )
        }
      }

      const contextNotice = preferencesAuthHint(provider, hasPrefsToken)
      return {
        text: contextNotice ?? 'CLI authentication or no token notice.',
        details: {
          provider,
          repoSlug: repoSlug ?? null,
          hasPrefsToken,
          contextNotice: contextNotice ?? null,
        },
      }
    },
  }

  const openAgentSessionDialogTool: CatalogTool = {
    name: 'ui_open_agent_session_dialog',
    label: 'Open agent session dialog',
    category: 'opengit-action',
    scope: 'workspace',
    approval: 'none',
    readOnlySafe: false,
    mutating: false,
    botEligible: false,
    workflowEligible: true,
    description:
      'Open the pre-filled Start Agent Session dialog in the OpenGit UI so the user can review and confirm launching a coding agent session.',
    parameters: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        title: { type: 'string' },
        submitLabel: { type: 'string' },
        initialPrompt: { type: 'string' },
        initialSessionName: { type: 'string' },
        initialNewBranch: { type: 'string' },
        issueContext: {
          type: 'object',
          properties: {
            ref: { type: 'string' },
            title: { type: 'string' },
            provider: { type: 'string' },
          },
        },
        contextNotice: { type: 'string' },
      },
      required: ['title', 'initialPrompt'],
      additionalProperties: false,
    },
    summarize(args) {
      const p = asRecord(args)
      return typeof p.title === 'string' ? p.title : 'Agent session dialog'
    },
    async handler(ctx, args) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { aborted: true } }
      const p = asRecord(args)
      const title = typeof p.title === 'string' ? p.title.trim() : ''
      const initialPrompt = typeof p.initialPrompt === 'string' ? p.initialPrompt : ''
      if (!title || !initialPrompt) {
        return { text: 'title and initialPrompt are required.', details: { opened: false }, isError: true }
      }
      const { runId, workflowId } = actorRunIds(ctx)
      const repoPath = typeof p.repoPath === 'string' && p.repoPath.trim() ? p.repoPath.trim() : undefined
      const issueCtxRaw = p.issueContext && typeof p.issueContext === 'object' ? (p.issueContext as Record<string, unknown>) : null
      const issueContext =
        issueCtxRaw &&
        typeof issueCtxRaw.ref === 'string' &&
        typeof issueCtxRaw.title === 'string' &&
        typeof issueCtxRaw.provider === 'string'
          ? { ref: issueCtxRaw.ref, title: issueCtxRaw.title, provider: issueCtxRaw.provider }
          : undefined

      options.emitHostAction({
        kind: 'open-agent-session-dialog',
        runId,
        workflowId,
        ...(repoPath ? { repoPath } : {}),
        options: {
          title,
          ...(typeof p.submitLabel === 'string' && p.submitLabel.trim() ? { submitLabel: p.submitLabel.trim() } : {}),
          initialPrompt,
          ...(typeof p.initialSessionName === 'string' && p.initialSessionName.trim()
            ? { initialSessionName: p.initialSessionName.trim() }
            : {}),
          ...(typeof p.initialNewBranch === 'string' && p.initialNewBranch.trim()
            ? { initialNewBranch: p.initialNewBranch.trim() }
            : {}),
          ...(issueContext ? { issueContext } : {}),
          ...(typeof p.contextNotice === 'string' && p.contextNotice.trim()
            ? { contextNotice: p.contextNotice.trim() }
            : {}),
        },
      })
      return {
        text: `Opened agent session dialog "${title}".`,
        details: { opened: true, title, repoPath: repoPath ?? null },
      }
    },
  }

  const showToastTool: CatalogTool = {
    name: 'ui_show_toast',
    label: 'Show UI toast notification',
    category: 'opengit-read',
    scope: 'workspace',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    botEligible: false,
    workflowEligible: true,
    description:
      'Display or update a non-blocking toast message (info, warning, error, or success) in the OpenGit UI. Pass `key` to update an existing toast in place or dismiss it later with `ui_dismiss_toast`; pass `sticky: true` for in-progress toasts that stay until dismissed or run completion.',
    parameters: {
      type: 'object',
      properties: {
        level: { type: 'string', enum: ['info', 'warning', 'error', 'success'] },
        message: { type: 'string' },
        detail: { type: 'string' },
        key: {
          type: 'string',
          description: 'Optional stable key scoped to the workflow run; repeated calls with the same key update the toast in place.',
        },
        sticky: {
          type: 'boolean',
          description: 'When true, keep the toast visible until dismissed via `ui_dismiss_toast` or when the workflow run finishes.',
        },
        durationMs: {
          type: 'number',
          description: 'Optional auto-dismiss duration in milliseconds for non-sticky, non-error toasts.',
        },
      },
      required: ['message'],
      additionalProperties: false,
    },
    summarize(args) {
      const p = asRecord(args)
      return typeof p.message === 'string' ? p.message.slice(0, 80) : ''
    },
    async handler(ctx, args) {
      if (ctx.signal?.aborted) return { text: 'Aborted.', details: { shown: false, aborted: true } }
      const p = asRecord(args)
      const message = typeof p.message === 'string' ? p.message.trim() : ''
      if (!message) return { text: 'Toast message is required.', details: { shown: false }, isError: true }
      const rawLevel = p.level
      const level: 'info' | 'warning' | 'error' | 'success' =
        rawLevel === 'warning' || rawLevel === 'error' || rawLevel === 'success' ? rawLevel : 'info'
      const detail = typeof p.detail === 'string' && p.detail.trim() ? p.detail.trim() : undefined
      const key = typeof p.key === 'string' && p.key.trim() ? p.key.trim() : undefined
      const sticky = typeof p.sticky === 'boolean' ? p.sticky : undefined
      const durationMs =
        typeof p.durationMs === 'number' && Number.isFinite(p.durationMs) && p.durationMs > 0
          ? Math.trunc(p.durationMs)
          : undefined
      const { runId, workflowId } = actorRunIds(ctx)
      options.emitHostAction({
        kind: 'toast',
        runId,
        workflowId,
        level,
        message,
        ...(detail ? { detail } : {}),
        ...(key ? { key } : {}),
        ...(sticky !== undefined ? { sticky } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      })
      return {
        text: `Displayed ${level} toast: ${message}`,
        details: {
          shown: true,
          level,
          message,
          ...(key ? { key } : {}),
          ...(sticky !== undefined ? { sticky } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
        },
      }
    },
  }

  const dismissToastTool: CatalogTool = {
    name: 'ui_dismiss_toast',
    label: 'Dismiss UI toast notification',
    category: 'opengit-read',
    scope: 'workspace',
    approval: 'none',
    readOnlySafe: true,
    mutating: false,
    botEligible: false,
    workflowEligible: true,
    description:
      'Dismiss a keyed toast notification previously displayed by this workflow run (or all keyed toasts for this run when `key` is omitted).',
    parameters: {
      type: 'object',
      properties: {
        key: {
          type: 'string',
          description: 'Key previously passed to `ui_show_toast`. Omit to dismiss all keyed toasts for this run.',
        },
      },
      additionalProperties: false,
    },
    summarize(args) {
      const p = asRecord(args)
      return typeof p.key === 'string' && p.key.trim() ? p.key.trim() : 'all'
    },
    async handler(ctx, args) {
      const p = asRecord(args)
      const key = typeof p.key === 'string' && p.key.trim() ? p.key.trim() : undefined
      const { runId, workflowId } = actorRunIds(ctx)
      options.emitHostAction({
        kind: 'dismiss-toast',
        runId,
        workflowId,
        ...(key ? { key } : {}),
      })
      return {
        text: key ? `Dismissed toast "${key}".` : 'Dismissed all workflow toasts for this run.',
        details: { dismissed: true, ...(key ? { key } : {}) },
      }
    },
  }

  return [aiSummarizeIssueTool, getProviderAuthHintTool, openAgentSessionDialogTool, showToastTool, dismissToastTool]
}

export function registerWorkflowCapabilityTools(
  catalog: ToolCatalog,
  options: RegisterWorkflowCapabilityToolsOptions,
): void {
  catalog.registerAll(createWorkflowCapabilityTools(options), { replace: true })
}

/**
 * Shipped code-mode durable workflow script for "Assign to Agent".
 * Preserves 100% parity with the previous bespoke renderer implementation
 * (`issueAssign.ts` / `assignIssueToAgent`).
 */
export const ASSIGN_ISSUE_TO_AGENT_WORKFLOW_CODE = `
const MAX_AI_SUMMARY_CHARS = 1500;
const MAX_FALLBACK_BODY_CHARS = 20000;
const MAX_FALLBACK_COMMENTS_CHARS = 20000;
const TRUNCATION_MARKER = '\\n…truncated, see URL';
const FALLBACK_NOTICE = ${JSON.stringify(ISSUE_SUMMARY_FALLBACK_NOTICE)};

function slug(text) {
  return String(text || '')
    .normalize('NFKD')
    .replace(/[\\u0300-\\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function issueRefLabel(issue) {
  const key = typeof issue.key === 'string' ? issue.key.trim() : '';
  if (key) return key;
  if (typeof issue.number === 'number' && issue.number > 0) return '#' + issue.number;
  const id = typeof issue.id === 'string' ? issue.id.trim() : '';
  return id || 'issue';
}

function providerDisplayName(provider) {
  if (provider === 'github') return 'GitHub';
  if (provider === 'gitlab') return 'GitLab';
  if (provider === 'azure') return 'Azure DevOps';
  if (provider === 'jira') return 'Jira';
  if (provider === 'trello') return 'Trello';
  return String(provider || 'Issue');
}

function providerItemWord(provider) {
  if (provider === 'jira' || provider === 'azure') return 'work item';
  if (provider === 'trello') return 'card';
  return 'issue';
}

function assignBranchForIssue(issue) {
  const titleSlug = slug(issue.title).slice(0, 48).replace(/-+$/, '');
  const key = typeof issue.key === 'string' ? issue.key.trim() : '';
  if (key) {
    const keySlug = slug(key);
    if (keySlug) return titleSlug ? keySlug + '-' + titleSlug : keySlug;
  }
  if (typeof issue.number === 'number' && issue.number > 0) {
    return titleSlug ? 'issue-' + issue.number + '-' + titleSlug : 'issue-' + issue.number;
  }
  const id = typeof issue.id === 'string' ? issue.id.trim() : '';
  if (id) {
    const idSlug = slug(id).slice(0, 24).replace(/-+$/, '');
    if (idSlug) return titleSlug ? 'issue-' + idSlug + '-' + titleSlug : 'issue-' + idSlug;
  }
  return titleSlug ? 'issue-' + titleSlug : 'issue';
}

function cleanSessionTitle(text, max) {
  const limit = max || 56;
  const lines = String(text || '').split(/\\r?\\n/).map(function (part) { return part.trim(); });
  const line = lines.find(Boolean) || '';
  const collapsed = line.replace(/\\s+/g, ' ').replace(/^["'\`]+|["'\`]+$/g, '').trim();
  if (collapsed.length <= limit) return collapsed;
  const cut = collapsed.slice(0, limit);
  const space = cut.lastIndexOf(' ');
  return (space > limit * 0.5 ? cut.slice(0, space) : cut).trim();
}

function assignSessionName(issue) {
  return cleanSessionTitle(issue.title) || issueRefLabel(issue);
}

function boundAiSummary(summary, maxChars) {
  const limit = maxChars || MAX_AI_SUMMARY_CHARS;
  const trimmed = String(summary || '').trim();
  if (!trimmed) return '';
  if (trimmed.length <= limit) return trimmed;
  const budget = Math.max(1, limit - 1);
  const slice = trimmed.slice(0, budget);
  const boundary = Math.max(slice.lastIndexOf('\\n'), slice.lastIndexOf(' '));
  const cut = boundary >= Math.floor(budget * 0.6) ? slice.slice(0, boundary) : slice;
  return cut.trimEnd() + '…';
}

function truncateWithUrlMarker(text, maxChars, marker) {
  const m = marker === undefined ? TRUNCATION_MARKER : marker;
  if (text.length <= maxChars) return text;
  const limit = Math.max(0, maxChars - m.length);
  return text.slice(0, limit).trimEnd() + m;
}

function formatIssueComments(comments, maxChars, marker) {
  const m = marker === undefined ? TRUNCATION_MARKER : marker;
  const nonEmpty = (Array.isArray(comments) ? comments : [])
    .filter(function (c) { return c && typeof c.body === 'string' && c.body.trim().length > 0; })
    .slice()
    .sort(function (a, b) { return (a.createdAt || 0) - (b.createdAt || 0); });
  if (nonEmpty.length === 0) return '';

  const parts = [];
  let currentLength = 0;
  let truncated = false;
  for (const comment of nonEmpty) {
    const author = (typeof comment.author === 'string' && comment.author.trim()) ? comment.author.trim() : 'unknown';
    const entry = author + ':\\n' + comment.body;
    const sepLength = parts.length > 0 ? 2 : 0;
    if (currentLength + sepLength + entry.length <= maxChars) {
      parts.push(entry);
      currentLength += sepLength + entry.length;
    } else {
      if (parts.length === 0) return truncateWithUrlMarker(entry, maxChars, m);
      truncated = true;
      break;
    }
  }
  const joined = parts.join('\\n\\n');
  if (!truncated) return joined;
  if (joined.length + m.length <= maxChars) return joined + m;
  const limit = Math.max(0, maxChars - m.length);
  return joined.slice(0, limit).trimEnd() + m;
}

function providerCliGuidance(provider, issue, repoSlug) {
  const trimmedSlug = typeof repoSlug === 'string' ? repoSlug.trim() : '';
  if (provider === 'github') {
    const ref = typeof issue.number === 'number' && issue.number > 0 ? String(issue.number) : issueRefLabel(issue);
    const repoFlag = trimmedSlug ? ' --repo ' + trimmedSlug : '';
    return 'Use the \`gh\` CLI (\`gh issue view ' + ref + repoFlag + '\`, \`gh issue comment ' + ref + repoFlag + '\`, \`gh issue edit ' + ref + repoFlag + '\`, \`gh label list' + repoFlag + '\`) to read the latest state, post triage comments, and update the issue title, body, or labels.';
  }
  if (provider === 'jira') {
    const key = (typeof issue.key === 'string' && issue.key.trim()) ? issue.key.trim() : issueRefLabel(issue);
    return "Use Atlassian's \`acli\` CLI (\`acli jira workitem view " + key + "\`, \`acli jira workitem comment create --key " + key + " --body ...\`, \`acli jira workitem edit --key " + key + " ...\`) to read the latest work item details, add triage comments, and update the work item.";
  }
  if (provider === 'gitlab') {
    const ref = typeof issue.number === 'number' && issue.number > 0 ? String(issue.number) : issueRefLabel(issue);
    const repoFlag = trimmedSlug ? ' -R ' + trimmedSlug : '';
    return 'Use the \`glab\` CLI (\`glab issue view ' + ref + repoFlag + '\`, \`glab issue note ' + ref + repoFlag + '\`, \`glab issue update ' + ref + repoFlag + '\`) to read the latest state, post triage comments, and update the issue.';
  }
  if (provider === 'azure') {
    const id = typeof issue.number === 'number' && issue.number > 0 ? String(issue.number) : issueRefLabel(issue);
    return 'Use the Azure CLI (\`az boards work-item show --id ' + id + '\`, \`az boards work-item update --id ' + id + ' ...\`) to inspect and update the work item and add triage comments.';
  }
  const cardId = (typeof issue.id === 'string' && issue.id.trim()) || (typeof issue.key === 'string' && issue.key.trim()) || issueRefLabel(issue);
  const urlNote = issue.url ? ', ' + issue.url : '';
  return 'Use the Trello REST API with \`$TRELLO_API_KEY\` and \`$TRELLO_TOKEN\` (card ' + cardId + urlNote + ') to read the latest card details, add comments, and update the card description or labels.';
}

const provider = input.provider || 'github';
const issue = input.issue || {};
const repoPath = typeof input.repoPath === 'string' && input.repoPath.trim() ? input.repoPath.trim() : undefined;
let repoSlug = typeof input.repoSlug === 'string' && input.repoSlug.trim() ? input.repoSlug.trim() : undefined;
const ref = issueRefLabel(issue);

// 1. Resolve forge slug & Preferences-token auth hint
const authRes = await ctx.tools.get_provider_auth_hint({
  provider,
  ...(repoPath ? { repoPath } : {}),
  ...(repoSlug ? { repoSlug } : {}),
  ...(issue.url ? { issueUrl: issue.url } : {}),
});
const authDetails = (authRes && authRes.details) || {};
if (!repoSlug && authDetails.repoSlug) {
  repoSlug = authDetails.repoSlug;
}
const contextNotice = authDetails.contextNotice || undefined;

// 2. Fetch full issue details when not already provided (non-fatal on failure)
let details = input.details || null;
if (!details) {
  let issueArg = null;
  if (provider === 'jira') {
    issueArg = (typeof issue.key === 'string' && issue.key.trim()) || (typeof issue.id === 'string' && issue.id.trim()) || null;
  } else if (provider === 'trello') {
    issueArg = (typeof issue.id === 'string' && issue.id.trim()) || (typeof issue.key === 'string' && issue.key.trim()) || null;
  } else if (typeof issue.number === 'number' && issue.number > 0) {
    issueArg = issue.number;
  }
  if (issueArg !== null) {
    try {
      const viewed = await ctx.tools.view_issue({
        provider,
        issue: issueArg,
        ...(repoPath ? { repoPath } : {}),
        ...(repoSlug && (provider === 'github' || provider === 'gitlab' || provider === 'azure')
          ? { expectedRepoSlug: repoSlug }
          : {}),
      });
      const fetched = viewed && viewed.details && viewed.details.issue;
      if (fetched && typeof fetched.body === 'string') {
        details = {
          body: fetched.body,
          comments: Array.isArray(fetched.comments) ? fetched.comments : [],
        };
      }
    } catch (_err) {
      details = null;
    }
  }
}

// 3. Summarize issue via AI when configured (fallback to verbatim + warning notice on failure)
let aiSummary = '';
if (details) {
  const sumRes = await ctx.tools.ai_summarize_issue({
    provider: providerDisplayName(provider),
    ref,
    title: issue.title || '',
    labels: Array.isArray(issue.labels) ? issue.labels : [],
    body: details.body || '',
    comments: Array.isArray(details.comments)
      ? details.comments.map(function (c) {
          return { author: c.author || 'unknown', createdAt: c.createdAt, body: c.body || '' };
        })
      : [],
  });
  const sumDetails = (sumRes && sumRes.details) || {};
  if (sumDetails.status === 'ok' && typeof sumDetails.summary === 'string') {
    aiSummary = sumDetails.summary;
  } else if (sumDetails.status === 'failed') {
    await ctx.tools.ui_show_toast({
      level: 'warning',
      message: FALLBACK_NOTICE,
    });
  }
}

// 4. Deterministically compose prompt, branch name, session name, and dialog payload
const plan = await ctx.step('build-session-plan', function () {
  const itemWord = providerItemWord(provider);
  const labels = Array.isArray(issue.labels) ? issue.labels.filter(Boolean) : [];
  const lines = [
    'Complete the work described in this ' + providerDisplayName(provider) + ' ' + itemWord + ' (' + ref + '): ' + (issue.title || ''),
  ];
  if (issue.url) lines.push('URL: ' + issue.url);
  if (labels.length > 0) lines.push('Labels: ' + labels.join(', '));

  const boundedSummary = aiSummary ? boundAiSummary(aiSummary) : '';
  if (boundedSummary) {
    lines.push('', 'Task brief:', boundedSummary);
  } else if (details) {
    const description = details.body && details.body.trim()
      ? truncateWithUrlMarker(details.body, MAX_FALLBACK_BODY_CHARS)
      : '(no description)';
    lines.push('', 'Issue description:', description);
    const commentsText = formatIssueComments(details.comments, MAX_FALLBACK_COMMENTS_CHARS, TRUNCATION_MARKER);
    if (commentsText) {
      lines.push('', 'Comments to consider:', commentsText);
    }
  }

  lines.push(
    '',
    'Requirements:',
    '- Implement the change in this repository, following its existing conventions.',
    "- Add or update tests where the project's conventions call for them, and run them.",
    '- Keep the change scoped to the issue; note anything out of scope in the final message.',
    '- Do not commit, push, or update the issue; the user reviews the work first.',
    '',
    'Tooling:',
    '- ' + providerCliGuidance(provider, issue, repoSlug),
  );

  return {
    title: 'Assign ' + ref + ' to agent',
    submitLabel: 'Start Session',
    initialPrompt: lines.join('\\n'),
    initialSessionName: assignSessionName(issue),
    initialNewBranch: assignBranchForIssue(issue),
    issueContext: {
      ref,
      title: issue.title || '',
      provider: providerDisplayName(provider),
    },
    ...(contextNotice ? { contextNotice } : {}),
  };
});

// 5. Open prefilled agent session dialog in renderer
await ctx.tools.ui_open_agent_session_dialog({
  ...(repoPath ? { repoPath } : {}),
  ...plan,
});

return {
  ref,
  branch: plan.initialNewBranch,
  sessionName: plan.initialSessionName,
  summarized: Boolean(aiSummary),
};
`.trim()

/** Return the shipped system workflow & issue-context-menu action seed for "Assign to Agent". */
export function createAssignIssueToAgentSeed(): SystemWorkflowSeed {
  return {
    workflow: {
      id: SYSTEM_ASSIGN_WORKFLOW_ID,
      name: 'Assign to Agent',
      description:
        'Fetches issue details, summarizes them with AI when configured (falling back to verbatim text on failure), and opens the pre-filled Start Agent Session dialog.',
      code: ASSIGN_ISSUE_TO_AGENT_WORKFLOW_CODE,
      permissions: ['opengit-read:*', 'ui_open_agent_session_dialog'],
    },
    action: {
      id: SYSTEM_ASSIGN_ACTION_ID,
      name: 'Assign to agent…',
      description: 'Assign this issue to a coding agent session in a dedicated worktree.',
      icon: 'bot',
      placement: 'issue.context-menu',
      order: 0,
    },
  }
}
