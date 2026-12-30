/**
 * Profile-scoped MCP server management in Preferences › MCP.
 *
 * Manages stdio and HTTP MCP servers persisted in `<profileDataDir>/agent-runtime/mcp.json`,
 * opengit-only `defaultForNewBots` metadata, connection testing, secret placeholder picking,
 * raw JSON editing, and interactive OAuth browser sign-in / sign-out.
 */
import { useEffect, useId, useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  LogIn,
  LogOut,
  Plug,
  Plus,
  RefreshCw,
  Trash2,
  TriangleAlert,
  X,
} from 'lucide-react'
import {
  findPiCommandSyntaxInMcpConfig,
} from '@shared/cliAgentTemplates'
import {
  describeMcpServerTransport,
  isHttpMcpServerConfig,
  isStdioMcpServerConfig,
  sanitizeMcpServerConfigForPi,
  serverUsesOAuth,
  validateMcpServerName,
  type McpOAuthClientRegistration,
  type McpServerConfig,
  type McpServerRecord,
  type McpTransportType,
} from '@shared/mcp'
import { api, errorMessage } from '@renderer/api/client'
import { SecretPlaceholderInput } from '@renderer/components/secrets/SecretPlaceholderInput'
import { useMcp } from '@renderer/state/mcpStore'
import { useSecrets } from '@renderer/state/secretsStore'
import { toast } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { Checkbox, Select, TextArea, TextField, Toggle } from '@renderer/ui/Field'
import { SegmentedControl } from '@renderer/ui/Misc'
import { confirm } from '@renderer/ui/confirm'
import { cx } from '@renderer/util/cx'
import { countLabel } from '@renderer/util/format'

interface KeyValueEntry {
  id: number
  key: string
  value: string
}

let kvSeq = 1
function nextKvId(): number {
  return kvSeq++
}

function recordToPairs(record: Record<string, string> | undefined): KeyValueEntry[] {
  if (!record) return []
  return Object.entries(record).map(([key, value]) => ({ id: nextKvId(), key, value }))
}

function pairsToRecord(pairs: readonly KeyValueEntry[]): Record<string, string> | undefined {
  const out: Record<string, string> = {}
  for (const item of pairs) {
    const key = item.key.trim()
    if (!key) continue
    out[key] = item.value
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function parseArgsLines(text: string): string[] | undefined {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  return lines.length > 0 ? lines : undefined
}

function statusBadgeInfo(server: McpServerRecord): {
  label: string
  tone: 'ok' | 'warn' | 'error' | 'muted'
} {
  if (!server.enabled || server.status.state === 'disabled') {
    return { label: 'Disabled', tone: 'muted' }
  }
  switch (server.status.state) {
    case 'connected': {
      const count = server.status.tools.length
      return {
        label: `Connected · ${countLabel(count, 'tool')}${server.status.hasResources ? ' · resources' : ''}`,
        tone: 'ok',
      }
    }
    case 'needs-auth':
      return { label: 'Needs sign-in', tone: 'warn' }
    case 'failed':
      return { label: 'Error', tone: 'error' }
    case 'disconnected':
      return { label: 'Disconnected', tone: 'muted' }
    default:
      return { label: 'Not tested', tone: 'muted' }
  }
}

interface EditorState {
  mode: 'form' | 'json'
  name: string
  transport: McpTransportType
  enabled: boolean
  defaultForNewBots: boolean
  description: string
  timeout: string
  // stdio
  command: string
  argsText: string
  cwd: string
  envPairs: KeyValueEntry[]
  // http
  url: string
  headerPairs: KeyValueEntry[]
  oauthOpen: boolean
  oauthClientId: string
  oauthClientSecret: string
  oauthCallbackPort: string
  oauthCallbackUrl: string
  oauthClientName: string
  oauthClientRegistration: McpOAuthClientRegistration
  oauthScopesText: string
  // advanced fields preserved across form/json switches
  extraFields: Record<string, unknown>
  rawJson: string
}

const KNOWN_FORM_KEYS = new Set([
  'enabled',
  'description',
  'timeout',
  'command',
  'args',
  'env',
  'cwd',
  'url',
  'headers',
  'oauth',
])

function buildConfigFromForm(state: EditorState): Record<string, unknown> {
  const base: Record<string, unknown> = { ...state.extraFields }
  base.enabled = state.enabled
  if (state.description.trim()) base.description = state.description.trim()
  else delete base.description
  if (state.timeout.trim()) {
    const parsed = Number(state.timeout.trim())
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new Error('Timeout must be a positive number of seconds.')
    }
    base.timeout = parsed
  } else {
    delete base.timeout
  }

  if (state.transport === 'stdio') {
    delete base.url
    delete base.headers
    delete base.oauth
    base.command = state.command.trim()
    const args = parseArgsLines(state.argsText)
    if (args) base.args = args
    else delete base.args
    const env = pairsToRecord(state.envPairs)
    if (env) base.env = env
    else delete base.env
    if (state.cwd.trim()) base.cwd = state.cwd.trim()
    else delete base.cwd
    return base
  }

  delete base.command
  delete base.args
  delete base.env
  delete base.cwd
  base.url = state.url.trim()
  const headers = pairsToRecord(state.headerPairs)
  if (headers) base.headers = headers
  else delete base.headers

  const oauth: Record<string, unknown> = {}
  if (state.oauthClientId.trim()) oauth.clientId = state.oauthClientId.trim()
  if (state.oauthClientSecret) oauth.clientSecret = state.oauthClientSecret
  if (state.oauthCallbackPort.trim()) {
    const port = Number(state.oauthCallbackPort.trim())
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('OAuth callback port must be an integer between 1 and 65535.')
    }
    oauth.callbackPort = port
  }
  if (state.oauthCallbackUrl.trim()) oauth.callbackUrl = state.oauthCallbackUrl.trim()
  if (state.oauthClientName.trim()) oauth.clientName = state.oauthClientName.trim()
  if (state.oauthClientRegistration !== 'auto') oauth.clientRegistration = state.oauthClientRegistration
  const scopes = state.oauthScopesText
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  if (scopes.length > 0) oauth.scopes = scopes

  if (Object.keys(oauth).length > 0) base.oauth = oauth
  else delete base.oauth

  return base
}

function editorStateFromRecord(record: McpServerRecord | null): EditorState {
  if (!record) {
    const initialConfig: Record<string, unknown> = { command: '', enabled: true }
    return {
      mode: 'form',
      name: '',
      transport: 'stdio',
      enabled: true,
      defaultForNewBots: true,
      description: '',
      timeout: '',
      command: '',
      argsText: '',
      cwd: '',
      envPairs: [],
      url: '',
      headerPairs: [],
      oauthOpen: false,
      oauthClientId: '',
      oauthClientSecret: '',
      oauthCallbackPort: '',
      oauthCallbackUrl: '',
      oauthClientName: '',
      oauthClientRegistration: 'auto',
      oauthScopesText: '',
      extraFields: {},
      rawJson: JSON.stringify(initialConfig, null, 2),
    }
  }

  const config = record.config
  const extraFields: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(config)) {
    if (!KNOWN_FORM_KEYS.has(k)) extraFields[k] = v
  }

  const isHttp = isHttpMcpServerConfig(config)
  const oauth = isHttp ? config.oauth : undefined
  const hasOAuthAdvanced = Boolean(
    oauth &&
      (oauth.clientId ||
        oauth.clientSecret ||
        oauth.callbackPort !== undefined ||
        oauth.callbackUrl ||
        oauth.clientName ||
        (oauth.clientRegistration && oauth.clientRegistration !== 'auto') ||
        oauth.scopes?.length),
  )

  return {
    mode: 'form',
    name: record.name,
    transport: isHttp ? 'http' : 'stdio',
    enabled: record.enabled,
    defaultForNewBots: record.defaultForNewBots,
    description: config.description ?? '',
    timeout: config.timeout !== undefined ? String(config.timeout) : '',
    command: isStdioMcpServerConfig(config) ? config.command : '',
    argsText: isStdioMcpServerConfig(config) ? (config.args ?? []).join('\n') : '',
    cwd: isStdioMcpServerConfig(config) ? (config.cwd ?? '') : '',
    envPairs: isStdioMcpServerConfig(config) ? recordToPairs(config.env) : [],
    url: isHttp ? config.url : '',
    headerPairs: isHttp ? recordToPairs(config.headers) : [],
    oauthOpen: hasOAuthAdvanced,
    oauthClientId: oauth?.clientId ?? '',
    oauthClientSecret: oauth?.clientSecret ?? '',
    oauthCallbackPort: oauth?.callbackPort !== undefined ? String(oauth.callbackPort) : '',
    oauthCallbackUrl: oauth?.callbackUrl ?? '',
    oauthClientName: oauth?.clientName ?? '',
    oauthClientRegistration: oauth?.clientRegistration ?? 'auto',
    oauthScopesText: oauth?.scopes?.join(' ') ?? '',
    extraFields,
    rawJson: JSON.stringify(config, null, 2),
  }
}

function hydrateFormFromParsedConfig(prev: EditorState, parsed: McpServerConfig): EditorState {
  const extraFields: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(parsed)) {
    if (!KNOWN_FORM_KEYS.has(k)) extraFields[k] = v
  }
  const isHttp = isHttpMcpServerConfig(parsed)
  const oauth = isHttp ? parsed.oauth : undefined
  return {
    ...prev,
    mode: 'form',
    transport: isHttp ? 'http' : 'stdio',
    enabled: parsed.enabled !== false,
    description: parsed.description ?? '',
    timeout: parsed.timeout !== undefined ? String(parsed.timeout) : '',
    command: isStdioMcpServerConfig(parsed) ? parsed.command : '',
    argsText: isStdioMcpServerConfig(parsed) ? (parsed.args ?? []).join('\n') : '',
    cwd: isStdioMcpServerConfig(parsed) ? (parsed.cwd ?? '') : '',
    envPairs: isStdioMcpServerConfig(parsed) ? recordToPairs(parsed.env) : [],
    url: isHttp ? parsed.url : '',
    headerPairs: isHttp ? recordToPairs(parsed.headers) : [],
    oauthClientId: oauth?.clientId ?? '',
    oauthClientSecret: oauth?.clientSecret ?? '',
    oauthCallbackPort: oauth?.callbackPort !== undefined ? String(oauth.callbackPort) : '',
    oauthCallbackUrl: oauth?.callbackUrl ?? '',
    oauthClientName: oauth?.clientName ?? '',
    oauthClientRegistration: oauth?.clientRegistration ?? 'auto',
    oauthScopesText: oauth?.scopes?.join(' ') ?? '',
    extraFields,
  }
}

function KeyValueEditor({
  title,
  hint,
  pairs,
  keyPlaceholder,
  valuePlaceholder,
  testIdPrefix,
  onChange,
}: {
  title: string
  hint?: string
  pairs: readonly KeyValueEntry[]
  keyPlaceholder: string
  valuePlaceholder: string
  testIdPrefix: string
  onChange: (next: KeyValueEntry[]) => void
}) {
  const addRow = () => {
    onChange([...pairs, { id: nextKvId(), key: '', value: '' }])
  }
  const updateRow = (id: number, patch: Partial<KeyValueEntry>) => {
    onChange(pairs.map((row) => (row.id === id ? { ...row, ...patch } : row)))
  }
  const removeRow = (id: number) => {
    onChange(pairs.filter((row) => row.id !== id))
  }

  return (
    <div className="og-mcp-kv">
      <div className="og-mcp-kv__head">
        <div>
          <div className="og-field__label">{title}</div>
          {hint && <div className="og-hint">{hint}</div>}
        </div>
        <Button size="sm" icon={Plus} data-testid={`${testIdPrefix}-add`} onClick={addRow}>
          Add
        </Button>
      </div>
      {pairs.length > 0 && (
        <div className="og-mcp-kv__rows">
          {pairs.map((row, idx) => (
            <div key={row.id} className="og-mcp-kv__row" data-testid={`${testIdPrefix}-row`}>
              <input
                type="text"
                className="og-input og-input--mono og-mcp-kv__key"
                placeholder={keyPlaceholder}
                aria-label={`${title} key ${idx + 1}`}
                data-testid={`${testIdPrefix}-key`}
                value={row.key}
                onChange={(event) => updateRow(row.id, { key: event.target.value })}
              />
              <SecretPlaceholderInput
                className="og-mcp-kv__val"
                placeholder={valuePlaceholder}
                aria-label={`${title} value ${idx + 1}`}
                data-testid={`${testIdPrefix}-value`}
                value={row.value}
                onValueChange={(value) => updateRow(row.id, { value })}
              />
              <IconButton
                icon={Trash2}
                label={`Remove ${title.toLowerCase()} row`}
                onClick={() => removeRow(row.id)}
              />
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function McpServerEditorModal({
  editing,
  onClose,
  onSaved,
}: {
  editing: McpServerRecord | null
  onClose: () => void
  onSaved: (record: McpServerRecord) => void
}) {
  const titleId = useId()
  const [state, setState] = useState<EditorState>(() => editorStateFromRecord(editing))
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  const switchMode = (nextMode: 'form' | 'json') => {
    if (nextMode === state.mode) return
    setError('')
    if (nextMode === 'json') {
      try {
        const draft = buildConfigFromForm(state)
        setState((prev) => ({ ...prev, mode: 'json', rawJson: JSON.stringify(draft, null, 2) }))
      } catch (cause) {
        setError(errorMessage(cause))
      }
      return
    }
    try {
      const parsed = JSON.parse(state.rawJson) as unknown
      const sanitized = sanitizeMcpServerConfigForPi(parsed)
      setState((prev) => hydrateFormFromParsedConfig(prev, sanitized))
    } catch (cause) {
      setError(`Fix JSON before switching to form view: ${errorMessage(cause)}`)
    }
  }

  const submit = async () => {
    setError('')
    const nameErr = validateMcpServerName(state.name)
    if (nameErr) {
      setError(nameErr)
      return
    }
    let parsedConfig: McpServerConfig
    try {
      if (state.mode === 'json') {
        const parsed = JSON.parse(state.rawJson) as unknown
        parsedConfig = sanitizeMcpServerConfigForPi(parsed)
      } else {
        parsedConfig = sanitizeMcpServerConfigForPi(buildConfigFromForm(state))
      }
    } catch (cause) {
      setError(errorMessage(cause))
      return
    }
    const rawConfig = parsedConfig as Record<string, unknown>

    if (editing) {
      const [impactedCli, impactedBot] = await Promise.all([
        api.cliAgentTemplates.getMcpServerImpact(editing.name).catch(() => []),
        api.botTemplates.getMcpServerImpact(editing.name).catch(() => []),
      ])
      const renamed = editing.name !== state.name.trim()
      const disabled = parsedConfig.enabled === false
      const usesOAuthNow = isHttpMcpServerConfig(parsedConfig) && (serverUsesOAuth(parsedConfig) || Boolean(parsedConfig.oauth))
      const usesPiCmdNow = findPiCommandSyntaxInMcpConfig(parsedConfig).length > 0

      const warnings: string[] = []
      if (impactedCli.length > 0 && (renamed || disabled || usesOAuthNow || usesPiCmdNow)) {
        const issues: string[] = []
        if (renamed) issues.push(`renaming "${editing.name}" to "${state.name.trim()}"`)
        if (disabled) issues.push('disabling this server')
        if (usesOAuthNow) issues.push('using OAuth authentication')
        if (usesPiCmdNow) issues.push('using Pi "!command" value syntax')
        warnings.push(
          `Referenced by CLI Agent ${impactedCli.length === 1 ? 'Template' : 'Templates'} (${impactedCli.map((t) => t.name).join(', ')}); ${issues.join(', ')} will cause those templates to fail launch/resume preflight until updated.`,
        )
      }
      if (impactedBot.length > 0 && (renamed || disabled)) {
        const issues: string[] = []
        if (renamed) issues.push(`renaming "${editing.name}" to "${state.name.trim()}"`)
        if (disabled) issues.push('disabling this server')
        warnings.push(
          `Referenced by Bot ${impactedBot.length === 1 ? 'Template' : 'Templates'} (${impactedBot.map((t) => t.name).join(', ')}); ${issues.join(', ')} will cause those templates to fail creation preflight until updated.`,
        )
      }
      if (warnings.length > 0) {
        const confirmed = await confirm({
          title: `Update MCP server "${editing.name}"?`,
          description: `Warning: ${warnings.join(' ')}`,
          confirmLabel: 'Save anyway',
          danger: true,
        })
        if (!confirmed) return
      }
    }

    setBusy(true)
    try {
      const saved = await useMcp.getState().saveServer({
        name: state.name.trim(),
        ...(editing && editing.name !== state.name.trim() ? { previousName: editing.name } : {}),
        config: rawConfig,
        defaultForNewBots: state.defaultForNewBots,
      })
      onSaved(saved)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="og-dialog-backdrop"
      data-escape-layer
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="og-dialog og-dialog--lg og-mcp-editor"
        data-testid="mcp-server-editor-dialog"
      >
        <div className="og-dialog__header">
          <div className="og-dialog__icon" aria-hidden>
            <Plug />
          </div>
          <div className="og-dialog__heading">
            <h2 id={titleId} className="og-dialog__title">
              {editing ? `Edit MCP server "${editing.name}"` : 'Add MCP server'}
            </h2>
            <div className="og-dialog__description">
              Saved to this profile&apos;s <code className="og-pref__mono">agent-runtime/mcp.json</code>. Reference
              profile secrets with <code className="og-pref__mono">${'{secret:NAME}'}</code>.
            </div>
          </div>
        </div>

        <div className="og-dialog__body og-mcp-editor__body">
          <div className="og-mcp-editor__top">
            <TextField
              label="Server name"
              mono
              autoFocus={!editing}
              placeholder="e.g. github, docs, local-tools"
              data-testid="mcp-editor-name"
              value={state.name}
              onChange={(event) => setState((prev) => ({ ...prev, name: event.target.value }))}
            />
            <div className="og-mcp-editor__mode">
              <div className="og-field__label">Editor</div>
              <SegmentedControl
                label="Editor mode"
                value={state.mode}
                onChange={switchMode}
                options={[
                  { value: 'form', label: 'Form' },
                  { value: 'json', label: 'Raw JSON' },
                ]}
              />
            </div>
          </div>

          <div className="og-mcp-editor__flags">
            <Checkbox
              label="Enabled"
              checked={state.enabled}
              onChange={(enabled) => setState((prev) => ({ ...prev, enabled }))}
            />
            <Checkbox
              label="Include by default for new bots"
              checked={state.defaultForNewBots}
              onChange={(defaultForNewBots) => setState((prev) => ({ ...prev, defaultForNewBots }))}
            />
          </div>

          {state.mode === 'json' ? (
            <TextArea
              label="Server configuration JSON"
              mono
              rows={14}
              data-testid="mcp-editor-raw-json"
              hint="Pi-compatible mcpServers entry (stdio or HTTP). opengit metadata is managed separately."
              value={state.rawJson}
              onChange={(event) => setState((prev) => ({ ...prev, rawJson: event.target.value }))}
            />
          ) : (
            <>
              <div className="og-field">
                <div className="og-field__label">Transport</div>
                <SegmentedControl
                  label="Transport"
                  value={state.transport}
                  onChange={(transport) => setState((prev) => ({ ...prev, transport }))}
                  options={[
                    { value: 'stdio', label: 'stdio (command)' },
                    { value: 'http', label: 'HTTP (URL)' },
                  ]}
                />
              </div>

              {state.transport === 'stdio' ? (
                <>
                  <TextField
                    label="Command"
                    mono
                    placeholder="e.g. npx, node, uvx"
                    data-testid="mcp-editor-command"
                    value={state.command}
                    onChange={(event) => setState((prev) => ({ ...prev, command: event.target.value }))}
                  />
                  <TextArea
                    label="Arguments"
                    mono
                    rows={3}
                    placeholder={'One argument per line\n-y\n@modelcontextprotocol/server-filesystem'}
                    hint="Enter one command-line argument per line."
                    data-testid="mcp-editor-args"
                    value={state.argsText}
                    onChange={(event) => setState((prev) => ({ ...prev, argsText: event.target.value }))}
                  />
                  <TextField
                    label="Working directory (optional)"
                    mono
                    placeholder="Defaults to the bot's home folder"
                    data-testid="mcp-editor-cwd"
                    value={state.cwd}
                    onChange={(event) => setState((prev) => ({ ...prev, cwd: event.target.value }))}
                  />
                  <KeyValueEditor
                    title="Environment variables"
                    hint="Supports ${secret:NAME}, ${ENV_VAR}, and !command."
                    pairs={state.envPairs}
                    keyPlaceholder="GITHUB_TOKEN"
                    valuePlaceholder="${secret:GITHUB_MCP_TOKEN}"
                    testIdPrefix="mcp-editor-env"
                    onChange={(envPairs) => setState((prev) => ({ ...prev, envPairs }))}
                  />
                </>
              ) : (
                <>
                  <TextField
                    label="Server URL"
                    mono
                    placeholder="https://example.com/mcp"
                    hint="HTTP servers without an Authorization header automatically support OAuth sign-in."
                    data-testid="mcp-editor-url"
                    value={state.url}
                    onChange={(event) => setState((prev) => ({ ...prev, url: event.target.value }))}
                  />
                  <KeyValueEditor
                    title="HTTP headers"
                    hint="Leave Authorization unset to use OAuth sign-in, or pass Bearer ${secret:NAME}."
                    pairs={state.headerPairs}
                    keyPlaceholder="Authorization"
                    valuePlaceholder="Bearer ${secret:API_TOKEN}"
                    testIdPrefix="mcp-editor-header"
                    onChange={(headerPairs) => setState((prev) => ({ ...prev, headerPairs }))}
                  />

                  <div className="og-mcp-oauth-advanced">
                    <button
                      type="button"
                      className="og-mcp-oauth-advanced__toggle"
                      data-testid="mcp-editor-oauth-toggle"
                      onClick={() => setState((prev) => ({ ...prev, oauthOpen: !prev.oauthOpen }))}
                    >
                      {state.oauthOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                      <span>OAuth (advanced)</span>
                    </button>
                    {state.oauthOpen && (
                      <div className="og-mcp-oauth-advanced__fields">
                        <TextField
                          label="Client ID"
                          mono
                          placeholder="Optional pre-registered OAuth client ID"
                          data-testid="mcp-editor-oauth-client-id"
                          value={state.oauthClientId}
                          onChange={(event) => setState((prev) => ({ ...prev, oauthClientId: event.target.value }))}
                        />
                        <SecretPlaceholderInput
                          label="Client secret"
                          placeholder="Optional OAuth client secret or ${secret:NAME}"
                          data-testid="mcp-editor-oauth-client-secret"
                          value={state.oauthClientSecret}
                          onValueChange={(oauthClientSecret) =>
                            setState((prev) => ({ ...prev, oauthClientSecret }))
                          }
                        />
                        <div className="og-mcp-editor__grid2">
                          <TextField
                            label="Callback port"
                            mono
                            placeholder="Optional fixed port"
                            data-testid="mcp-editor-oauth-callback-port"
                            value={state.oauthCallbackPort}
                            onChange={(event) =>
                              setState((prev) => ({ ...prev, oauthCallbackPort: event.target.value }))
                            }
                          />
                          <Select
                            label="Client registration"
                            value={state.oauthClientRegistration}
                            onChange={(event) =>
                              setState((prev) => ({
                                ...prev,
                                oauthClientRegistration: event.target.value as McpOAuthClientRegistration,
                              }))
                            }
                            options={[
                              { value: 'auto', label: 'Automatic (CIMD / DCR)' },
                              { value: 'dcr', label: 'Dynamic Client Registration (DCR)' },
                              { value: 'cimd', label: 'Client ID Metadata Document (CIMD)' },
                            ]}
                          />
                        </div>
                        <TextField
                          label="Callback URL"
                          mono
                          placeholder="Optional explicit callback URL"
                          value={state.oauthCallbackUrl}
                          onChange={(event) => setState((prev) => ({ ...prev, oauthCallbackUrl: event.target.value }))}
                        />
                        <div className="og-mcp-editor__grid2">
                          <TextField
                            label="Client name"
                            placeholder="Optional DCR client name"
                            value={state.oauthClientName}
                            onChange={(event) => setState((prev) => ({ ...prev, oauthClientName: event.target.value }))}
                          />
                          <TextField
                            label="Scopes"
                            mono
                            placeholder="Space-separated scopes"
                            value={state.oauthScopesText}
                            onChange={(event) => setState((prev) => ({ ...prev, oauthScopesText: event.target.value }))}
                          />
                        </div>
                      </div>
                    )}
                  </div>
                </>
              )}

              <div className="og-mcp-editor__grid2">
                <TextField
                  label="Description (optional)"
                  placeholder="Short note about what this server provides"
                  value={state.description}
                  onChange={(event) => setState((prev) => ({ ...prev, description: event.target.value }))}
                />
                <TextField
                  label="Timeout in seconds (optional)"
                  mono
                  placeholder="60"
                  value={state.timeout}
                  onChange={(event) => setState((prev) => ({ ...prev, timeout: event.target.value }))}
                />
              </div>
            </>
          )}
        </div>

        <div className="og-dialog__footer">
          {error && (
            <div className="og-error-text" role="alert" data-testid="mcp-editor-error">
              {error}
            </div>
          )}
          <div className="og-dialog__actions">
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" disabled={busy} data-testid="mcp-editor-save" onClick={() => void submit()}>
              {busy ? 'Saving…' : editing ? 'Save server' : 'Add server'}
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}

function McpServerRow({
  server,
  testing,
  signingIn,
  onToggleEnabled,
  onToggleDefault,
  onTest,
  onSignIn,
  onCancelSignIn,
  onSignOut,
  onEdit,
  onDelete,
}: {
  server: McpServerRecord
  testing: boolean
  signingIn: boolean
  onToggleEnabled: (enabled: boolean) => void
  onToggleDefault: (defaultForNewBots: boolean) => void
  onTest: () => void
  onSignIn: () => void
  onCancelSignIn: () => void
  onSignOut: () => void
  onEdit: () => void
  onDelete: () => void
}) {
  const badge = statusBadgeInfo(server)
  const transportText = describeMcpServerTransport(server.config)
  const showSignOut = server.usesOAuth && (server.hasOAuthCredentials || server.status.state === 'connected')

  return (
    <div className="og-mcp-row" data-testid="mcp-server-row" data-mcp-server={server.name}>
      <div className="og-mcp-row__main">
        <div className="og-mcp-row__head">
          <span className="og-mcp-row__name" data-testid="mcp-server-name">
            {server.name}
          </span>
          <span className="og-mcp-pill">{server.transport === 'http' ? 'HTTP' : 'stdio'}</span>
          <span
            className={cx('og-mcp-status', `og-mcp-status--${badge.tone}`)}
            data-testid="mcp-server-status"
            data-status-state={server.status.state}
          >
            {badge.label}
          </span>
        </div>

        <div className="og-mcp-row__transport" title={transportText}>
          {transportText}
        </div>
        {server.config.description && <div className="og-mcp-row__description">{server.config.description}</div>}

        {(server.missingSecrets?.length || server.invalidSecretReferences?.length) ? (
          <div className="og-secret-missing" role="status" data-testid="mcp-server-missing-secrets">
            <TriangleAlert className="og-secret-missing__icon" aria-hidden />
            <span>
              {server.invalidSecretReferences?.length
                ? `Invalid secret placeholder: ${server.invalidSecretReferences.join(', ')}`
                : `Missing secret${server.missingSecrets!.length === 1 ? '' : 's'}: ${server.missingSecrets!.join(', ')}`}
            </span>
          </div>
        ) : null}

        {signingIn && (
          <div className="og-mcp-signin-banner" role="status" data-testid="mcp-signin-waiting">
            <span>Waiting for browser sign-in…</span>
            <Button size="sm" icon={X} data-testid="mcp-cancel-signin" onClick={onCancelSignIn}>
              Cancel
            </Button>
          </div>
        )}

        {server.status.error && server.enabled && (
          <pre className="og-mcp-row__error" data-testid="mcp-server-error">
            {server.status.error}
          </pre>
        )}

        <div className="og-mcp-row__toggles">
          <div className="og-mcp-row__toggle-item">
            <Toggle
              checked={server.enabled}
              label={`Enable ${server.name}`}
              testId="mcp-server-enabled"
              onChange={onToggleEnabled}
            />
            <span className="og-mcp-row__toggle-label">Enabled</span>
          </div>
          <Checkbox
            label="Include by default for new bots"
            checked={server.defaultForNewBots}
            data-testid="mcp-server-default-for-new-bots"
            onChange={onToggleDefault}
          />
        </div>
      </div>

      <div className="og-mcp-row__actions">
        <Button
          size="sm"
          disabled={!server.enabled || testing || signingIn}
          data-testid="mcp-server-test"
          onClick={onTest}
        >
          {testing ? 'Testing…' : 'Test connection'}
        </Button>
        {server.usesOAuth && server.enabled && !signingIn && (
          <Button size="sm" icon={LogIn} data-testid="mcp-server-signin" onClick={onSignIn}>
            Sign in…
          </Button>
        )}
        {showSignOut && !signingIn && (
          <Button size="sm" icon={LogOut} data-testid="mcp-server-signout" onClick={onSignOut}>
            Sign out
          </Button>
        )}
        <Button size="sm" data-testid="mcp-server-edit" onClick={onEdit}>
          Edit…
        </Button>
        <Button size="sm" variant="danger" data-testid="mcp-server-delete" onClick={onDelete}>
          Delete
        </Button>
      </div>
    </div>
  )
}

export function McpPreferences() {
  const servers = useMcp((state) => state.servers)
  const errors = useMcp((state) => state.errors)
  const cliAvailable = useMcp((state) => state.cliAvailable)
  const loaded = useMcp((state) => state.loaded)
  const probing = useMcp((state) => state.probing)
  const testingByName = useMcp((state) => state.testingByName)
  const signingInByName = useMcp((state) => state.signingInByName)
  const [editorTarget, setEditorTarget] = useState<{ open: boolean; server: McpServerRecord | null }>({
    open: false,
    server: null,
  })

  useEffect(() => {
    void useMcp.getState().hydrate()
    void useSecrets.getState().hydrate()
  }, [])

  const handleToggleEnabled = async (server: McpServerRecord, enabled: boolean) => {
    if (!enabled) {
      const [impactedCli, impactedBot] = await Promise.all([
        api.cliAgentTemplates.getMcpServerImpact(server.name).catch(() => []),
        api.botTemplates.getMcpServerImpact(server.name).catch(() => []),
      ])
      const warnings: string[] = []
      if (impactedCli.length > 0) {
        warnings.push(
          `Referenced by CLI Agent ${impactedCli.length === 1 ? 'Template' : 'Templates'} (${impactedCli.map((t) => t.name).join(', ')}), which will fail launch/resume preflight until updated or re-enabled.`,
        )
      }
      if (impactedBot.length > 0) {
        warnings.push(
          `Referenced by Bot ${impactedBot.length === 1 ? 'Template' : 'Templates'} (${impactedBot.map((t) => t.name).join(', ')}), which will fail creation preflight until updated or re-enabled.`,
        )
      }
      if (warnings.length > 0) {
        const confirmed = await confirm({
          title: `Disable MCP server "${server.name}"?`,
          description: `Warning: ${warnings.join(' ')}`,
          confirmLabel: 'Disable server',
          danger: true,
        })
        if (!confirmed) return
      }
    }
    try {
      await useMcp.getState().setEnabled(server, enabled)
    } catch (cause) {
      toast('error', `Could not update "${server.name}"`, errorMessage(cause))
    }
  }

  const handleToggleDefault = async (server: McpServerRecord, value: boolean) => {
    try {
      await useMcp.getState().setDefaultForNewBots(server.name, value)
    } catch (cause) {
      toast('error', `Could not update "${server.name}"`, errorMessage(cause))
    }
  }

  const handleTestConnection = async (server: McpServerRecord) => {
    try {
      const result = await useMcp.getState().testConnection(server.name)
      if (result.ok) {
        toast('success', `Connected to ${server.name}`, countLabel(result.status.tools.length, 'tool'))
      } else if (result.status.state === 'needs-auth') {
        toast('info', `${server.name} requires sign-in`, 'Click Sign in… to authorize in your browser.')
      } else {
        toast('error', `Could not connect to ${server.name}`, result.status.error || 'Connection failed.')
      }
    } catch (cause) {
      toast('error', `Could not test ${server.name}`, errorMessage(cause))
    }
  }

  const handleSignIn = async (server: McpServerRecord) => {
    try {
      const result = await useMcp.getState().signIn(server.name)
      if (result.ok) {
        toast('success', `Signed in to ${server.name}`, countLabel(result.status.tools.length, 'tool'))
      } else if (result.cancelled) {
        toast('info', 'Sign-in cancelled', server.name)
      } else {
        toast('error', `Sign-in failed for ${server.name}`, result.error || result.status.error || 'Sign-in failed.')
      }
    } catch (cause) {
      toast('error', `Sign-in failed for ${server.name}`, errorMessage(cause))
    }
  }

  const handleCancelSignIn = async (server: McpServerRecord) => {
    try {
      await useMcp.getState().cancelSignIn(server.name)
    } catch {
      // Ignore cancellation race.
    }
  }

  const handleSignOut = async (server: McpServerRecord) => {
    try {
      await useMcp.getState().signOut(server.name)
      toast('info', `Signed out of ${server.name}`)
    } catch (cause) {
      toast('error', `Could not sign out of ${server.name}`, errorMessage(cause))
    }
  }

  const handleDelete = async (server: McpServerRecord) => {
    const [impactedCli, impactedBot] = await Promise.all([
      api.cliAgentTemplates.getMcpServerImpact(server.name).catch(() => []),
      api.botTemplates.getMcpServerImpact(server.name).catch(() => []),
    ])
    const warnings: string[] = []
    if (impactedCli.length > 0) {
      warnings.push(
        `Referenced by CLI Agent ${impactedCli.length === 1 ? 'Template' : 'Templates'} (${impactedCli.map((t) => t.name).join(', ')}), which will fail launch/resume preflight until updated.`,
      )
    }
    if (impactedBot.length > 0) {
      warnings.push(
        `Referenced by Bot ${impactedBot.length === 1 ? 'Template' : 'Templates'} (${impactedBot.map((t) => t.name).join(', ')}), which will fail creation preflight until updated.`,
      )
    }
    const templateWarning = warnings.length > 0 ? ` Warning: ${warnings.join(' ')}` : ''
    const confirmed = await confirm({
      title: `Delete MCP server "${server.name}"?`,
      description: `This removes the server from this profile’s mcp.json. Bots currently using it will reload without its tools.${templateWarning}`,
      confirmLabel: 'Delete server',
      danger: true,
    })
    if (!confirmed) return
    try {
      await useMcp.getState().deleteServer(server.name)
      toast('success', 'MCP server deleted', server.name)
    } catch (cause) {
      toast('error', `Could not delete "${server.name}"`, errorMessage(cause))
    }
  }

  return (
    <div className="og-pref__page" data-testid="preferences-mcp">
      <h1>MCP</h1>
      <p className="og-muted">
        Configure profile-scoped Model Context Protocol (MCP) servers for your bots. Tools from assigned servers are
        declared directly in bot chat sessions.
      </p>

      {!cliAvailable && loaded && (
        <div className="og-secrets-banner" role="alert" data-testid="mcp-cli-unavailable">
          <TriangleAlert className="og-secrets-banner__icon" aria-hidden />
          <div className="og-secrets-banner__body">
            <div className="og-secrets-banner__title">MCP command API unavailable</div>
            <div className="og-secrets-banner__detail">
              Connection testing and OAuth sign-in require the Pi SDK MCP command helpers, which could not be loaded.
            </div>
          </div>
        </div>
      )}

      {errors.length > 0 && (
        <div className="og-secrets-banner" role="alert" data-testid="mcp-config-errors">
          <TriangleAlert className="og-secrets-banner__icon" aria-hidden />
          <div className="og-secrets-banner__body">
            <div className="og-secrets-banner__title">MCP configuration issues</div>
            <div className="og-secrets-banner__detail">{errors.join('\n')}</div>
          </div>
        </div>
      )}

      <section className="og-pref__group">
        <h2>Profile MCP servers</h2>
        <p className="og-hint">
          Stored in <code className="og-pref__mono">agent-runtime/mcp.json</code> for this profile. New bots start with
          servers marked &ldquo;Include by default for new bots&rdquo;; adjust existing bots from Edit bot.
        </p>

        <div className="og-mcp-header">
          <div className="og-hint">{loaded ? countLabel(servers.length, 'server') : 'Loading servers…'}</div>
          <div className="og-pref__inline">
            <Button
              size="sm"
              icon={RefreshCw}
              disabled={probing || servers.length === 0}
              data-testid="mcp-refresh-status"
              onClick={() => void useMcp.getState().hydrate({ probe: true })}
            >
              {probing ? 'Checking…' : 'Check all'}
            </Button>
            <Button
              size="sm"
              variant="primary"
              icon={Plus}
              data-testid="mcp-add-server"
              onClick={() => setEditorTarget({ open: true, server: null })}
            >
              Add server…
            </Button>
          </div>
        </div>

        {loaded && servers.length === 0 ? (
          <div className="og-secrets-empty og-muted" data-testid="mcp-empty">
            No MCP servers configured in this profile yet.
          </div>
        ) : (
          <div className="og-mcp-list" data-testid="mcp-server-list">
            {servers.map((server) => (
              <McpServerRow
                key={server.name}
                server={server}
                testing={Boolean(testingByName[server.name])}
                signingIn={Boolean(signingInByName[server.name])}
                onToggleEnabled={(enabled) => void handleToggleEnabled(server, enabled)}
                onToggleDefault={(val) => void handleToggleDefault(server, val)}
                onTest={() => void handleTestConnection(server)}
                onSignIn={() => void handleSignIn(server)}
                onCancelSignIn={() => void handleCancelSignIn(server)}
                onSignOut={() => void handleSignOut(server)}
                onEdit={() => setEditorTarget({ open: true, server })}
                onDelete={() => void handleDelete(server)}
              />
            ))}
          </div>
        )}
      </section>

      {editorTarget.open && (
        <McpServerEditorModal
          editing={editorTarget.server}
          onClose={() => setEditorTarget({ open: false, server: null })}
          onSaved={(saved) => {
            setEditorTarget({ open: false, server: null })
            toast('success', 'MCP server saved', saved.name)
          }}
        />
      )}
    </div>
  )
}
