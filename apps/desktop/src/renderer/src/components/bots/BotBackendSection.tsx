/**
 * Implementation backend configuration section rendered inside the Desktop
 * "New bot" and "Edit bot" modal dialogs.
 *
 * - On create: lets users choose between the built-in Pi SDK backend (default)
 *   and CLI Agent (Antigravity CLI), dynamically switching between Pi model +
 *   MCP server controls vs Antigravity CLI model + reasoning effort inputs.
 * - On edit: displays the fixed backend/harness identity (changing backend is
 *   out of scope in v1) while allowing CLI model and reasoning effort edits for
 *   CLI-backed bots and Pi model + MCP server edits for Pi-backed bots.
 */
import { AlertTriangle, Terminal } from 'lucide-react'
import {
  ANTIGRAVITY_CLI_REASONING_EFFORTS,
  ANTIGRAVITY_CLI_REASONING_EFFORT_LABELS,
  cliBotHarnessDisplayName,
  type BotBackendKind,
  type BotCliHarnessInfo,
} from '@shared/bots'
import type { McpServerRecord } from '@shared/mcp'
import { BotMcpServersChecklist } from './BotMcpServersSection'

export interface BotBackendSectionProps {
  mode: 'create' | 'edit'
  backend: BotBackendKind
  harnessId: string | null
  cliModel: string
  cliReasoningEffort: string
  piModelValue: string
  piModelOptions: ReadonlyArray<{ value: string; label: string }>
  cliHarnesses: readonly BotCliHarnessInfo[]
  mcpServers: readonly McpServerRecord[]
  selectedMcpServers: readonly string[]
  parentBotName?: string | null
  inheritedSectionName?: string | null
  onBackendChange?: (next: BotBackendKind) => void
  onCliModelChange: (next: string) => void
  onCliReasoningEffortChange: (next: string) => void
  onPiModelChange: (next: string) => void
  onMcpServersChange: (next: string[]) => void
}

export function BotBackendSection({
  mode,
  backend,
  harnessId,
  cliModel,
  cliReasoningEffort,
  piModelValue,
  piModelOptions,
  cliHarnesses,
  mcpServers,
  selectedMcpServers,
  parentBotName,
  inheritedSectionName,
  onBackendChange,
  onCliModelChange,
  onCliReasoningEffortChange,
  onPiModelChange,
  onMcpServersChange,
}: BotBackendSectionProps) {
  const isCli = backend === 'cli-agent'
  const effectiveHarnessId = harnessId || 'antigravity'
  const harnessInfo = cliHarnesses.find((h) => h.id === effectiveHarnessId)
  const harnessUnavailable = isCli && harnessInfo && !harnessInfo.available
  const harnessVersionWarning = isCli && harnessInfo?.available ? harnessInfo.versionWarning : null
  const harnessVersionBlocked = isCli && harnessInfo?.available && harnessInfo.versionStatus === 'blocked'

  return (
    <div className="og-bots__backend-section" data-testid="bot-backend-section" data-backend={backend}>
      {mode === 'create' ? (
        <div className="og-field">
          <label className="og-field__label" htmlFor="og-bot-backend-select">
            Implementation backend
          </label>
          <select
            id="og-bot-backend-select"
            className="og-input og-select"
            data-testid="bot-backend-select"
            value={backend}
            onChange={(event) => {
              const next = event.target.value === 'cli-agent' ? 'cli-agent' : 'pi'
              onBackendChange?.(next)
            }}
          >
            <option value="pi">Pi (Built-in AI backend)</option>
            <option value="cli-agent">CLI Agent — Antigravity CLI (agy)</option>
          </select>
        </div>
      ) : (
        <>
          {parentBotName && (
            <div className="og-bots__subbot-readonly-meta" data-testid="bot-subbot-readonly-meta">
              <div className="og-bots__backend-fixed">
                <span className="og-field__label">Parent bot</span>
                <div className="og-bots__backend-fixed-value" data-testid="bot-edit-parent-readonly">
                  <span>{parentBotName} (fixed)</span>
                </div>
              </div>
              <div className="og-bots__backend-fixed">
                <span className="og-field__label">Section</span>
                <div className="og-bots__backend-fixed-value" data-testid="bot-edit-section-readonly">
                  <span>
                    {inheritedSectionName
                      ? `${inheritedSectionName} (inherited from ${parentBotName})`
                      : `Ungrouped (inherited from ${parentBotName})`}
                  </span>
                </div>
              </div>
            </div>
          )}
          <div className="og-bots__backend-fixed" data-testid="bot-backend-fixed">
            <span className="og-field__label">Implementation backend</span>
            <div className="og-bots__backend-fixed-value">
              {isCli ? (
                <>
                  <Terminal className="og-bots__cli-icon" aria-hidden />
                  <span>{cliBotHarnessDisplayName(effectiveHarnessId)} (fixed at creation)</span>
                </>
              ) : (
                <span>Pi (Built-in, fixed at creation)</span>
              )}
            </div>
          </div>
        </>
      )}

      {isCli ? (
        <div className="og-bots__cli-fields" data-testid="bot-cli-fields">
          <div className="og-bots__cli-identity" data-testid="bot-cli-harness-identity">
            <Terminal className="og-bots__cli-icon" aria-hidden />
            <span>
              Harness: <strong>{harnessInfo?.name ?? cliBotHarnessDisplayName(effectiveHarnessId)}</strong> (
              <code>{harnessInfo?.command ?? 'agy'}</code>
              {harnessInfo?.version ? (
                <>
                  {' '}
                  <span data-testid="bot-cli-harness-version">v{harnessInfo.version}</span>
                </>
              ) : null}
              ) — runs in the bot’s home folder with opengit bot tools over MCP.
            </span>
          </div>

          {harnessUnavailable && (
            <div className="og-bots__cli-warning" role="alert" data-testid="bot-cli-unavailable-warning">
              <AlertTriangle className="og-bots__cli-icon" aria-hidden />
              <span>
                {harnessInfo.reason || 'Antigravity CLI ("agy") is not installed or unavailable on PATH.'}
              </span>
            </div>
          )}

          {harnessVersionWarning && (
            <div
              className={harnessVersionBlocked ? 'og-bots__cli-warning' : 'og-bots__cli-warning og-bots__cli-warning--caution'}
              role={harnessVersionBlocked ? 'alert' : 'status'}
              data-testid="bot-cli-version-warning"
              data-version-status={harnessInfo?.versionStatus}
            >
              <AlertTriangle className="og-bots__cli-icon" aria-hidden />
              <span>{harnessVersionWarning}</span>
            </div>
          )}

          <div className="og-field">
            <label className="og-field__label" htmlFor="og-bot-cli-model">
              CLI model
            </label>
            <input
              id="og-bot-cli-model"
              type="text"
              className="og-input"
              data-testid="bot-cli-model"
              value={cliModel}
              placeholder={harnessInfo?.modelPlaceholder ?? 'e.g. gemini-2.5-pro (blank for default)'}
              onChange={(event) => onCliModelChange(event.target.value)}
            />
            <span className="og-field__hint">
              Passed to Antigravity CLI via <code>--model</code> on launch and resume. Leave blank to use Antigravity’s default.
            </span>
          </div>

          <div className="og-field">
            <label className="og-field__label" htmlFor="og-bot-cli-reasoning">
              Reasoning effort
            </label>
            <select
              id="og-bot-cli-reasoning"
              className="og-input og-select"
              data-testid="bot-cli-reasoning"
              value={cliReasoningEffort}
              onChange={(event) => onCliReasoningEffortChange(event.target.value)}
            >
              <option value="">Default (omit --effort)</option>
              {ANTIGRAVITY_CLI_REASONING_EFFORTS.map((level) => (
                <option key={level} value={level}>
                  {ANTIGRAVITY_CLI_REASONING_EFFORT_LABELS[level]} ({level})
                </option>
              ))}
            </select>
            <span className="og-field__hint">
              Passed to Antigravity CLI via <code>--effort</code> when selected; omitted when left at Default.
            </span>
          </div>
        </div>
      ) : (
        <>
          <div className="og-field">
            <label className="og-field__label" htmlFor="og-bot-pi-model">
              Model
            </label>
            <select
              id="og-bot-pi-model"
              className="og-input og-select"
              data-testid="bot-dialog-model"
              value={piModelValue}
              onChange={(event) => onPiModelChange(event.target.value)}
            >
              {piModelOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <BotMcpServersChecklist
            servers={mcpServers}
            selected={selectedMcpServers}
            onChange={onMcpServersChange}
          />
        </>
      )}
    </div>
  )
}
