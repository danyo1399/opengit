/**
 * AI providers and models configuration in Preferences › AI.
 *
 * Manages built-in catalog providers (API key + optional overrides) and custom
 * endpoints (OpenAI-compatible, OpenAI Responses, Anthropic Messages) used by
 * both Agent chat and Git AI utilities (commit messages, explanations, PRs,
 * merge conflict resolution).
 */
import { useEffect, useMemo, useState } from 'react'
import { ChevronRight, Plus, RefreshCw, Trash2 } from 'lucide-react'
import type { AgentModelInfo } from '@shared/agentChat'
import {
  AI_REASONING_EFFORTS,
  AI_REASONING_EFFORT_LABELS,
  CHAT_MODEL_LAST_USED,
  DEFAULT_AI_REASONING_EFFORT,
  effectiveAiReasoningEffort,
  effectivePiShellTool,
  effectivePromptCacheAffinity,
  isChatModelDisabled,
  isExplicitModelRef,
  isModelDisabled,
  isPromptCacheAffinityApi,
  isProviderUsable,
  modelReasoningLevels,
  modelRefKey,
  normalizeCustomModelReasoningLevels,
  parseModelRefKey,
  slugifyProviderId,
  validChatReasoningEffortSetting,
  validPromptCacheAffinity,
  validReasoningEffort,
  validWindowsShellTool,
} from '@shared/settings'
import type {
  AiApiProtocol,
  AiCatalogProvider,
  AiCatalogRefreshStatus,
  AiCustomModel,
  AiModelRef,
  AiPromptCacheAffinity,
  AiPromptOverrideKey,
  AiPromptOverrides,
  AiProviderConfig,
  AiReasoningEffort,
} from '@shared/types'
import { api, errorMessage, useAppEvent } from '@renderer/api/client'
import type { FieldValues } from '@renderer/ui/dialogs'
import { AiPromptOverridesSection } from '@renderer/panels/AiPromptOverrides'
import { useApp } from '@renderer/state/appStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { Checkbox, Select, TextArea, TextField, Toggle } from '@renderer/ui/Field'
import { EmptyState } from '@renderer/ui/Misc'
import { confirm } from '@renderer/ui/confirm'
import { prompt } from '@renderer/ui/prompt'
import { cx } from '@renderer/util/cx'

const PROTOCOL_OPTIONS: { value: AiApiProtocol; label: string; placeholderUrl: string; placeholderModel: string }[] = [
  { value: 'openai-completions', label: 'OpenAI-compatible', placeholderUrl: 'http://localhost:11434/v1', placeholderModel: 'llama3.1' },
  { value: 'openai-responses', label: 'OpenAI Responses', placeholderUrl: 'https://api.openai.com/v1', placeholderModel: 'gpt-5' },
  { value: 'anthropic-messages', label: 'Anthropic', placeholderUrl: 'https://api.anthropic.com', placeholderModel: 'claude-sonnet-4-5' },
]

const AFFINITY_OPTIONS: { value: AiPromptCacheAffinity; label: string }[] = [
  { value: 'auto', label: 'Auto (recommended)' },
  { value: 'openai', label: 'OpenAI-compatible' },
  { value: 'openrouter', label: 'OpenRouter' },
  { value: 'off', label: 'Off' },
]

/** Whether Preferences should show the prompt-cache affinity setting for this provider. */
export function providerSupportsPromptCacheAffinity(
  provider: Pick<AiProviderConfig, 'kind' | 'api'>,
  catalog?: Pick<AiCatalogProvider, 'supportsPromptCacheAffinity'>,
): boolean {
  if (provider.kind === 'custom') {
    return isPromptCacheAffinityApi(provider.api ?? 'openai-completions')
  }
  return Boolean(catalog?.supportsPromptCacheAffinity)
}

function protocolLabel(api: AiApiProtocol | undefined): string {
  return PROTOCOL_OPTIONS.find((item) => item.value === api)?.label ?? 'OpenAI-compatible'
}

function formatHeadersText(headers: Record<string, string> | undefined): string {
  if (!headers) return ''
  return Object.entries(headers)
    .map(([key, value]) => `${key}: ${value}`)
    .join('\n')
}

function parseHeadersText(text: string): Record<string, string> | undefined {
  const entries: [string, string][] = []
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const key = line.slice(0, colon).trim()
    const value = line.slice(colon + 1).trim()
    if (key) entries.push([key, value])
  }
  return entries.length > 0 ? Object.fromEntries(entries) : undefined
}

function ModelPicker({
  label,
  value,
  models,
  allowInherit,
  inheritLabel,
  extraOptions,
  onChange,
  testId,
}: {
  label: string
  value: string
  models: AgentModelInfo[]
  allowInherit?: boolean
  inheritLabel?: string
  extraOptions?: readonly { value: string; label: string }[]
  onChange: (value: string) => void
  testId?: string
}) {
  const groups = useMemo(() => {
    const map = new Map<string, { label: string; models: AgentModelInfo[] }>()
    for (const model of models) {
      const group = map.get(model.provider) ?? { label: model.providerName || model.provider, models: [] }
      group.models.push(model)
      map.set(model.provider, group)
    }
    return [...map.entries()]
  }, [models])

  return (
    <select
      className="og-select"
      aria-label={label}
      data-testid={testId}
      value={value}
      disabled={models.length === 0}
      onChange={(event) => onChange(event.target.value)}
    >
      {allowInherit && <option value="">{inheritLabel ?? 'Same as default'}</option>}
      {extraOptions?.map((opt) => (
        <option key={opt.value} value={opt.value}>
          {opt.label}
        </option>
      ))}
      {!allowInherit && !value && <option value="">Automatic (first available)</option>}
      {groups.map(([providerId, group]) => (
        <optgroup key={providerId} label={group.label}>
          {group.models.map((model) => (
            <option key={modelRefKey(model)} value={modelRefKey(model)}>
              {model.name}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  )
}

function CustomModelRow({
  model,
  canRemove,
  onChange,
  onRemove,
}: {
  model: AiCustomModel
  canRemove: boolean
  onChange: (next: AiCustomModel) => void
  onRemove: () => void
}) {
  const currentLevels = modelReasoningLevels(model)
  const hasXhigh = currentLevels.includes('xhigh')
  const hasMax = currentLevels.includes('max')

  const toggleExtendedEffort = (level: 'xhigh' | 'max', enabled: boolean) => {
    const nextLevels = new Set<AiReasoningEffort>(currentLevels)
    if (enabled) nextLevels.add(level)
    else nextLevels.delete(level)
    const normalized = normalizeCustomModelReasoningLevels(true, [...nextLevels])
    const { reasoningLevels: _previous, ...rest } = model
    onChange({
      ...rest,
      reasoning: true,
      ...(normalized ? { reasoningLevels: normalized } : {}),
    })
  }

  return (
    <div className="og-ai-model" data-testid="ai-model-row">
      <div className="og-ai-model__fields">
        <TextField
          mono
          aria-label="Model"
          placeholder="Model ID (e.g. llama3.1)"
          value={model.id}
          onChange={(event) => onChange({ ...model, id: event.target.value })}
        />
        <TextField
          aria-label="Model display name"
          placeholder="Display name (optional)"
          value={model.name ?? ''}
          onChange={(event) => onChange({ ...model, name: event.target.value || undefined })}
        />
        <TextField
          type="number"
          min={1024}
          step={1024}
          aria-label="Context window"
          placeholder="Context window"
          value={model.contextWindow ? String(model.contextWindow) : ''}
          onChange={(event) => {
            const parsed = Number(event.target.value)
            onChange({ ...model, contextWindow: Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined })
          }}
        />
        <TextField
          type="number"
          min={256}
          step={256}
          aria-label="Max output tokens"
          placeholder="Max tokens"
          value={model.maxTokens ? String(model.maxTokens) : ''}
          onChange={(event) => {
            const parsed = Number(event.target.value)
            onChange({ ...model, maxTokens: Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined })
          }}
        />
      </div>
      <div className="og-ai-model__flags">
        <Checkbox label="Images" checked={Boolean(model.images)} onChange={(images) => onChange({ ...model, images })} />
        <Checkbox
          label="Reasoning"
          checked={Boolean(model.reasoning)}
          onChange={(reasoning) => {
            if (reasoning) {
              onChange({ ...model, reasoning: true })
            } else {
              const { reasoningLevels: _cleared, ...rest } = model
              onChange({ ...rest, reasoning: false })
            }
          }}
        />
        {model.reasoning && (
          <div className="og-ai-model__effort-flags" data-testid="ai-model-extended-reasoning">
            <Checkbox label={AI_REASONING_EFFORT_LABELS.xhigh} checked={hasXhigh} onChange={(checked) => toggleExtendedEffort('xhigh', checked)} />
            <Checkbox label={AI_REASONING_EFFORT_LABELS.max} checked={hasMax} onChange={(checked) => toggleExtendedEffort('max', checked)} />
          </div>
        )}
        {canRemove && <IconButton className="og-ai-model__remove" icon={Trash2} label="Remove model" size="sm" onClick={onRemove} />}
      </div>
    </div>
  )
}

/** Field name of the model picker's filter input, and prefix of its per-model checkboxes. */
const MODEL_FILTER_FIELD = 'filter'
const MODEL_CHECKBOX_PREFIX = 'model:'

/** Whether a fetched model matches the picker's filter text (blank matches everything). */
function modelMatchesFilter(model: AiCustomModel, query: string): boolean {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  return model.id.toLowerCase().includes(needle) || (model.name ?? '').toLowerCase().includes(needle)
}

export function ProviderCard({
  provider,
  catalog,
  expanded,
  onToggleExpand,
  onChange,
  onRemove,
  firstModel,
  enabledModelCount,
  totalManagedModelCount,
}: {
  provider: AiProviderConfig
  catalog?: AiCatalogProvider
  expanded: boolean
  onToggleExpand: () => void
  onChange: (next: AiProviderConfig) => void
  onRemove: () => void
  firstModel?: AiModelRef
  enabledModelCount?: number
  totalManagedModelCount?: number
}) {
  const [testing, setTesting] = useState(false)
  const [testStatus, setTestStatus] = useState('')
  const [fetching, setFetching] = useState(false)
  const [fetchStatus, setFetchStatus] = useState('')
  const [headersDraft, setHeadersDraft] = useState(() => formatHeadersText(provider.headers))
  useEffect(() => {
    setHeadersDraft(formatHeadersText(provider.headers))
  }, [provider.headers])

  const usable = isProviderUsable(provider)
  const showPromptCacheAffinity = providerSupportsPromptCacheAffinity(provider, catalog)
  const protocolMeta = PROTOCOL_OPTIONS.find((item) => item.value === (provider.api ?? 'openai-completions')) ?? PROTOCOL_OPTIONS[0]
  const builtinModelCount = catalog?.models.length ?? 0
  const customCount = provider.models.filter((m) => m.id.trim().length > 0).length
  const totalModels = totalManagedModelCount ?? (provider.kind === 'builtin' ? builtinModelCount + customCount : customCount)
  const hasDisabledSubset = enabledModelCount !== undefined && enabledModelCount < totalModels

  const summary = !provider.enabled
    ? 'Disabled'
    : !usable
      ? provider.kind === 'builtin'
        ? 'API key required'
        : !provider.baseUrl?.trim()
          ? 'Base URL required'
          : 'Add at least one model'
      : hasDisabledSubset
        ? `${enabledModelCount} of ${totalModels} enabled`
        : `${totalModels} ${totalModels === 1 ? 'model' : 'models'}`

  const testProvider = async () => {
    if (!firstModel) return
    setTesting(true)
    setTestStatus('')
    try {
      const result = await api.ai.test(firstModel)
      setTestStatus(result.ok ? result.message : result.message)
    } catch (cause) {
      setTestStatus(errorMessage(cause))
    } finally {
      setTesting(false)
    }
  }

  const updateModel = (index: number, next: AiCustomModel) => {
    const models = provider.models.map((item, i) => (i === index ? next : item))
    onChange({ ...provider, models })
  }

  const removeModel = (index: number) => {
    onChange({ ...provider, models: provider.models.filter((_, i) => i !== index) })
  }

  const addModel = () => {
    onChange({ ...provider, models: [...provider.models, { id: '', images: true }] })
  }

  const canFetchModels = provider.kind === 'custom' && Boolean(provider.baseUrl?.trim())

  const fetchModels = async () => {
    if (!canFetchModels || fetching) return
    setFetching(true)
    setFetchStatus('')
    try {
      const fetched = await api.ai.fetchModels(provider)
      // The settings can change while the request is in flight; compare and merge against
      // the latest state, never the snapshot this card rendered with.
      const known = () =>
        new Set(
          (useApp.getState().settings.ai.providers.find((item) => item.id === provider.id)?.models ?? provider.models).map(
            (model) => model.id.trim(),
          ),
        )
      if (fetched.length === 0) {
        setFetchStatus('The endpoint listed no models.')
        return
      }
      const additions = fetched.filter((model) => !known().has(model.id))
      if (additions.length === 0) {
        setFetchStatus(`All ${fetched.length} listed ${fetched.length === 1 ? 'model' : 'models'} are already added.`)
        return
      }
      // Endpoints can list hundreds of models and only a handful is usually wanted, so the
      // fetch never adds anything by itself: the user picks from the list, nothing pre-checked.
      const result = await prompt<{ ids: string[] }>({
        title: 'Choose models to add',
        description: `${provider.name} lists ${fetched.length} ${fetched.length === 1 ? 'model' : 'models'}. Select the ones to add.`,
        width: 'lg',
        fields: [
          { name: MODEL_FILTER_FIELD, type: 'text', placeholder: 'Filter models…' },
          ...additions.map((model) => ({
            name: `${MODEL_CHECKBOX_PREFIX}${model.id}`,
            type: 'checkbox' as const,
            label: model.name ?? model.id,
            ...(model.name && model.name !== model.id ? { hint: model.id } : {}),
            value: false,
            shown: (values: FieldValues) => modelMatchesFilter(model, String(values[MODEL_FILTER_FIELD] ?? '')),
          })),
        ],
        submitLabel: 'Add selected',
        validate: (values) =>
          Object.entries(values).some(([name, value]) => name.startsWith(MODEL_CHECKBOX_PREFIX) && value === true)
            ? undefined
            : 'Select at least one model.',
        onSubmit: (values) => ({
          ids: Object.entries(values)
            .filter(([name, value]) => name.startsWith(MODEL_CHECKBOX_PREFIX) && value === true)
            .map(([name]) => name.slice(MODEL_CHECKBOX_PREFIX.length)),
        }),
      })
      if (!result) return
      // Merge into the provider as it is now, by id: edits made while the picker was open
      // survive, and a provider removed mid-fetch is not written back at another's index.
      const latest = useApp.getState().settings.ai
      const current = latest.providers.find((item) => item.id === provider.id)
      if (!current) {
        setFetchStatus(`${provider.name} was removed while its models were being fetched; nothing was added.`)
        return
      }
      const alreadyKnown = known()
      const chosen = additions.filter((model) => result.ids.includes(model.id) && !alreadyKnown.has(model.id))
      if (chosen.length === 0) {
        setFetchStatus('Those models were already added while the list was open.')
        return
      }
      const providers = latest.providers.map((item) => (item.id === provider.id ? { ...item, models: [...item.models, ...chosen] } : item))
      void useApp.getState().updateSettings({ ai: { providers } })
      setFetchStatus(`Added ${chosen.length} ${chosen.length === 1 ? 'model' : 'models'}.`)
    } catch (cause) {
      setFetchStatus(errorMessage(cause))
    } finally {
      setFetching(false)
    }
  }

  return (
    <div className={cx('og-ai-card', !provider.enabled && 'og-ai-card--disabled')} data-testid={`ai-provider-${provider.id}`}>
      <div className="og-ai-card__head">
        <button type="button" className="og-ai-card__toggle" onClick={onToggleExpand} aria-expanded={expanded}>
          <ChevronRight className={cx('og-ai-card__chevron', expanded && 'og-ai-card__chevron--open')} aria-hidden />
          <span className="og-ai-card__name">{provider.name}</span>
          <span className="og-badge">{provider.kind === 'builtin' ? 'Built-in' : protocolLabel(provider.api)}</span>
          <span className={cx('og-ai-card__summary', !usable && provider.enabled && 'og-ai-card__summary--warn')}>{summary}</span>
        </button>
        <div className="og-ai-card__actions">
          <Toggle checked={provider.enabled} onChange={(enabled) => onChange({ ...provider, enabled })} label={`Enable ${provider.name}`} />
          <IconButton icon={Trash2} label={`Remove ${provider.name}`} size="sm" onClick={onRemove} data-testid={`ai-provider-remove-${provider.id}`} />
        </div>
      </div>
      {expanded && (
        <div className="og-ai-card__body">
          {provider.kind === 'custom' && (
            <>
              <div className="og-pref__row">
                <div className="og-pref__label">
                  <div>Name</div>
                </div>
                <div className="og-pref__control">
                  <TextField aria-label="Provider name" value={provider.name} onChange={(event) => onChange({ ...provider, name: event.target.value })} />
                </div>
              </div>
              <div className="og-pref__row">
                <div className="og-pref__label">
                  <div>API protocol</div>
                  <div className="og-hint">The wire format this endpoint speaks.</div>
                </div>
                <div className="og-pref__control">
                  <Select
                    aria-label="API protocol"
                    value={provider.api ?? 'openai-completions'}
                    onChange={(event) => {
                      const nextApi = event.target.value as AiApiProtocol
                      if (isPromptCacheAffinityApi(nextApi)) {
                        onChange({ ...provider, api: nextApi })
                      } else {
                        const { promptCacheAffinity: _cleared, ...rest } = provider
                        onChange({ ...rest, api: nextApi })
                      }
                    }}
                    options={PROTOCOL_OPTIONS.map((item) => ({ value: item.value, label: item.label }))}
                  />
                </div>
              </div>
            </>
          )}

          <div className="og-pref__row">
            <div className="og-pref__label">
              <div>Base URL</div>
              <div className="og-hint">
                {provider.kind === 'builtin'
                  ? 'Optional. Leave empty to use the provider default.'
                  : 'Endpoint base URL (e.g. http://localhost:11434/v1 for Ollama).'}
              </div>
            </div>
            <div className="og-pref__control">
              <TextField
                mono
                aria-label="Base URL"
                placeholder={provider.kind === 'builtin' ? (catalog?.defaultBaseUrl ?? 'Default') : protocolMeta.placeholderUrl}
                value={provider.baseUrl ?? ''}
                onChange={(event) => onChange({ ...provider, baseUrl: event.target.value || undefined })}
              />
            </div>
          </div>

          <div className="og-pref__row">
            <div className="og-pref__label">
              <div>API key</div>
              <div className="og-hint">
                {provider.kind === 'builtin'
                  ? 'Encrypted in your OS keychain when available.'
                  : 'Encrypted in your OS keychain when available. Leave empty for local servers that need no key.'}
              </div>
            </div>
            <div className="og-pref__control">
              <TextField
                type="password"
                aria-label="API key"
                value={provider.apiKey}
                onChange={(event) => onChange({ ...provider, apiKey: event.target.value })}
              />
            </div>
          </div>

          {showPromptCacheAffinity && (
            <div className="og-pref__row" data-testid={`ai-affinity-row-${provider.id}`}>
              <div className="og-pref__label">
                <div>Prompt-cache affinity</div>
                <div className="og-hint">
                  Sends session affinity metadata to improve prompt-cache hits on compatible endpoints, with automatic fallback if rejected.
                </div>
              </div>
              <div className="og-pref__control">
                <Select
                  aria-label="Prompt-cache affinity"
                  data-testid={`ai-affinity-${provider.id}`}
                  value={effectivePromptCacheAffinity(provider)}
                  onChange={(event) => {
                    const next = validPromptCacheAffinity(event.target.value)
                    const { promptCacheAffinity: _previous, ...rest } = provider
                    onChange(next && next !== 'auto' ? { ...rest, promptCacheAffinity: next } : rest)
                  }}
                  options={AFFINITY_OPTIONS}
                />
              </div>
            </div>
          )}

          <div className="og-ai-card__section">
            <div className="og-ai-card__section-head">
              <div>
                <div className="og-ai-card__section-title">{provider.kind === 'builtin' ? 'Additional custom models' : 'Models'}</div>
                <div className="og-hint">
                  {provider.kind === 'builtin'
                    ? `Includes ${builtinModelCount} built-in models automatically. Add custom model IDs below if needed.`
                    : 'Models available on this endpoint.'}
                </div>
              </div>
              <div className="og-ai-card__section-actions">
                {canFetchModels && (
                  <Button
                    size="sm"
                    icon={RefreshCw}
                    disabled={fetching}
                    onClick={() => void fetchModels()}
                    data-testid={`ai-fetch-models-${provider.id}`}
                  >
                    {fetching ? 'Fetching…' : 'Fetch models'}
                  </Button>
                )}
                <Button size="sm" icon={Plus} onClick={addModel} data-testid={`ai-add-model-${provider.id}`}>
                  Add model
                </Button>
              </div>
            </div>
            {fetchStatus && (
              <div className="og-hint" data-testid={`ai-fetch-status-${provider.id}`}>
                {fetchStatus}
              </div>
            )}
            {provider.models.length > 0 && (
              <div className="og-ai-models">
                {provider.models.map((model, index) => (
                  <CustomModelRow
                    key={index}
                    model={model}
                    canRemove={provider.kind === 'builtin' || provider.models.length > 1}
                    onChange={(next) => updateModel(index, next)}
                    onRemove={() => removeModel(index)}
                  />
                ))}
              </div>
            )}
          </div>

          <details className="og-ai-card__advanced">
            <summary>Custom HTTP headers (optional)</summary>
            <TextArea
              mono
              rows={2}
              aria-label="Custom HTTP headers"
              placeholder={'X-Custom-Header: value'}
              hint="One Header: Value pair per line."
              value={headersDraft}
              onChange={(event) => setHeadersDraft(event.target.value)}
              onBlur={() => onChange({ ...provider, headers: parseHeadersText(headersDraft) })}
            />
          </details>

          <div className="og-pref__toolbar">
            <Button size="sm" disabled={testing || !usable || !firstModel} onClick={() => void testProvider()} data-testid={`ai-test-${provider.id}`}>
              {testing ? 'Testing…' : 'Test provider'}
            </Button>
            {testStatus && <span className="og-muted">{testStatus}</span>}
          </div>
        </div>
      )}
    </div>
  )
}

function formatCatalogUpdatedAt(timestamp: number): string {
  const date = new Date(timestamp)
  const now = new Date()
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  return sameDay
    ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

function formatCatalogStatusLine(
  status: AiCatalogRefreshStatus | null,
  refreshing: boolean,
  hasConfiguredBuiltin: boolean,
): string {
  if (refreshing) return 'Refreshing built-in model catalog…'
  const updatedSuffix = status?.lastSuccessAt ? ` · Last updated ${formatCatalogUpdatedAt(status.lastSuccessAt)}` : ''
  if (status?.state === 'error' && status.error) {
    return `${status.error}${updatedSuffix}`
  }
  if (status?.state === 'ready') {
    return `${status.message ?? 'Built-in model catalog is up to date.'}${updatedSuffix}`
  }
  if (status?.hasCachedCatalog) {
    return `Using cached built-in catalog${updatedSuffix}`
  }
  if (status?.message) {
    return status.message
  }
  if (!hasConfiguredBuiltin) {
    return 'Add a built-in provider with an API key to refresh its model catalog.'
  }
  return 'Using bundled built-in model catalog.'
}

export function AiPreferences() {
  const ai = useApp((state) => state.settings.ai)
  const info = useApp((state) => state.info)
  const update = useApp((state) => state.updateSettings)
  const isWindows = info?.platform === 'win32'
  const [catalog, setCatalog] = useState<AiCatalogProvider[]>([])
  const [manageableModels, setManageableModels] = useState<AgentModelInfo[]>([])
  const [catalogStatus, setCatalogStatus] = useState<AiCatalogRefreshStatus | null>(null)
  const [refreshingCatalogRequest, setRefreshingCatalogRequest] = useState(false)
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set(ai.providers.length === 1 ? [ai.providers[0].id] : []))
  const [testing, setTesting] = useState(false)
  const [status, setStatus] = useState('')
  const [enabledModelFilter, setEnabledModelFilter] = useState('')
  const [chatModelFilter, setChatModelFilter] = useState('')

  useEffect(() => {
    void api.ai.listCatalogProviders().then(setCatalog, () => setCatalog([]))
    void api.ai.getCatalogRefreshStatus().then(setCatalogStatus, () => undefined)
  }, [])

  useEffect(() => {
    let active = true
    void api.ai.listManageableModels().then(
      (list) => active && setManageableModels(list),
      () => active && setManageableModels([]),
    )
    return () => {
      active = false
    }
  }, [ai])

  useAppEvent('ai:catalog', ({ status: nextStatus, catalogChanged }) => {
    setCatalogStatus(nextStatus)
    if (catalogChanged || (!nextStatus.refreshing && nextStatus.state === 'ready')) {
      void api.ai.listCatalogProviders().then(setCatalog, () => undefined)
      void api.ai.listManageableModels().then(setManageableModels, () => undefined)
    }
  })

  const catalogById = useMemo(() => new Map(catalog.map((entry) => [entry.id, entry])), [catalog])
  const existingIds = useMemo(() => new Set(ai.providers.map((p) => p.id)), [ai.providers])
  const availableBuiltins = useMemo(() => catalog.filter((entry) => !existingIds.has(entry.id)), [catalog, existingIds])
  const hasConfiguredBuiltin = useMemo(
    () => ai.providers.some((provider) => provider.kind === 'builtin' && isProviderUsable(provider)),
    [ai.providers],
  )
  const refreshingCatalog = refreshingCatalogRequest || Boolean(catalogStatus?.refreshing)
  const catalogStatusText = formatCatalogStatusLine(catalogStatus, refreshingCatalog, hasConfiguredBuiltin)

  const refreshBuiltInCatalog = async () => {
    if (refreshingCatalog || !hasConfiguredBuiltin) return
    setRefreshingCatalogRequest(true)
    try {
      const next = await api.ai.refreshModelCatalog()
      setCatalogStatus(next)
      const [nextCatalog, nextModels] = await Promise.all([
        api.ai.listCatalogProviders().catch(() => null),
        api.ai.listManageableModels().catch(() => null),
      ])
      if (nextCatalog) setCatalog(nextCatalog)
      if (nextModels) setManageableModels(nextModels)
    } catch (cause) {
      const message = errorMessage(cause)
      setCatalogStatus((prev) => ({
        state: 'error',
        refreshing: false,
        lastAttemptAt: Date.now(),
        lastSuccessAt: prev?.lastSuccessAt ?? null,
        hasCachedCatalog: prev?.hasCachedCatalog ?? false,
        message,
        error: message,
      }))
    } finally {
      setRefreshingCatalogRequest(false)
    }
  }

  const saveAi = (patch: Partial<typeof ai>) => void update({ ai: patch })

  const savePromptOverride = (key: AiPromptOverrideKey, value: string) => {
    const latest = useApp.getState().settings.ai.promptOverrides ?? {}
    const trimmed = value.trim()
    const next: AiPromptOverrides = { ...latest }
    if (trimmed) next[key] = trimmed
    else delete next[key]
    saveAi({ promptOverrides: Object.keys(next).length > 0 ? next : undefined })
  }

  const toggleExpand = (id: string) => {
    setExpandedIds((before) => {
      const next = new Set(before)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const updateProvider = (index: number, next: AiProviderConfig) => {
    const providers = ai.providers.map((item, i) => (i === index ? next : item))
    saveAi({ providers })
  }

  const removeProvider = async (provider: AiProviderConfig) => {
    const ok = await confirm({
      title: `Remove ${provider.name}?`,
      description: 'Its configuration and stored API key will be removed from opengit.',
      confirmLabel: 'Remove',
      danger: true,
    })
    if (!ok) return
    const providers = ai.providers.filter((item) => item.id !== provider.id)
    const defaultModel = ai.defaultModel?.provider === provider.id ? null : ai.defaultModel
    const chatModel = isExplicitModelRef(ai.chatModel) && ai.chatModel.provider === provider.id ? null : ai.chatModel
    const chatDisabledModels = (ai.chatDisabledModels ?? []).filter((key) => parseModelRefKey(key)?.provider !== provider.id)
    const disabledModels = (ai.disabledModels ?? []).filter((key) => parseModelRefKey(key)?.provider !== provider.id)
    const knownBuiltinModels =
      ai.knownBuiltinModels !== undefined
        ? ai.knownBuiltinModels.filter((key) => parseModelRefKey(key)?.provider !== provider.id)
        : undefined
    saveAi({
      providers,
      defaultModel,
      chatModel,
      chatDisabledModels,
      disabledModels,
      ...(knownBuiltinModels !== undefined ? { knownBuiltinModels } : {}),
    })
  }

  const addBuiltinProvider = async () => {
    if (availableBuiltins.length === 0) return
    const result = await prompt<{ providerId: string; apiKey: string }>({
      title: 'Add AI provider',
      description: 'Choose a built-in provider and enter its API key. Its model catalog is included automatically.',
      fields: [
        {
          name: 'providerId',
          type: 'select',
          label: 'Provider',
          value: availableBuiltins[0].id,
          options: availableBuiltins.map((entry) => ({ value: entry.id, label: `${entry.name} (${entry.models.length} models)` })),
        },
        {
          name: 'apiKey',
          type: 'password',
          label: 'API key',
          hint: 'Stored encrypted in your OS keychain when available.',
          autoFocus: true,
          validate: (value) => (!value.trim() ? 'Enter an API key.' : undefined),
        },
      ],
      submitLabel: 'Add provider',
      onSubmit: (values) => ({
        providerId: String(values.providerId),
        apiKey: String(values.apiKey).trim(),
      }),
    })
    if (!result) return
    const chosen = catalogById.get(result.providerId)
    if (!chosen) return
    const provider: AiProviderConfig = {
      id: chosen.id,
      name: chosen.name,
      kind: 'builtin',
      enabled: true,
      apiKey: result.apiKey,
      models: [],
    }
    const defaultModel = ai.defaultModel ?? (chosen.models[0] ? { provider: chosen.id, id: chosen.models[0].id } : null)
    saveAi({ providers: [...ai.providers, provider], defaultModel })
    setExpandedIds((before) => new Set(before).add(provider.id))
  }

  const addCustomEndpoint = async () => {
    const result = await prompt<{ name: string; api: AiApiProtocol; baseUrl: string; modelId: string; apiKey: string }>({
      title: 'Add custom AI endpoint',
      description: 'Connect an OpenAI-compatible or Anthropic-compatible server such as Ollama, LM Studio, vLLM, or a private gateway.',
      fields: [
        {
          name: 'name',
          type: 'text',
          label: 'Name',
          value: 'Ollama',
          autoFocus: true,
          selectOnFocus: true,
          validate: (value) => (!value.trim() ? 'Enter a name for this endpoint.' : undefined),
        },
        {
          name: 'api',
          type: 'select',
          label: 'API protocol',
          value: 'openai-completions',
          options: PROTOCOL_OPTIONS.map((item) => ({ value: item.value, label: item.label })),
        },
        {
          name: 'baseUrl',
          type: 'text',
          label: 'Base URL',
          placeholder: 'http://localhost:11434/v1',
          validate: (value) => (!value.trim() ? 'Enter the endpoint base URL.' : undefined),
        },
        {
          name: 'modelId',
          type: 'text',
          label: 'Model ID',
          placeholder: 'llama3.1',
          hint: 'Leave empty to fetch the model list from the endpoint after adding it.',
        },
        {
          name: 'apiKey',
          type: 'password',
          label: 'API key',
          hint: 'Optional for local servers that require no authentication.',
        },
      ],
      submitLabel: 'Add endpoint',
      onSubmit: (values) => ({
        name: String(values.name).trim(),
        api: String(values.api) as AiApiProtocol,
        baseUrl: String(values.baseUrl).trim(),
        modelId: String(values.modelId).trim(),
        apiKey: String(values.apiKey).trim(),
      }),
    })
    if (!result) return
    const id = slugifyProviderId(result.name, existingIds)
    const provider: AiProviderConfig = {
      id,
      name: result.name,
      kind: 'custom',
      enabled: true,
      api: result.api,
      baseUrl: result.baseUrl,
      apiKey: result.apiKey,
      models: result.modelId ? [{ id: result.modelId, name: result.modelId, images: true }] : [],
    }
    const defaultModel = ai.defaultModel ?? (result.modelId ? { provider: id, id: result.modelId } : null)
    saveAi({ providers: [...ai.providers, provider], defaultModel })
    setExpandedIds((before) => new Set(before).add(provider.id))
  }

  const testDefault = async () => {
    setTesting(true)
    setStatus('')
    try {
      const result = await api.ai.test()
      setStatus(result.ok ? result.message : result.message)
    } catch (cause) {
      setStatus(errorMessage(cause))
    } finally {
      setTesting(false)
    }
  }

  const defaultModelKey = ai.defaultModel ? modelRefKey(ai.defaultModel) : ''
  const chatModelKey =
    ai.chatModel === CHAT_MODEL_LAST_USED
      ? CHAT_MODEL_LAST_USED
      : ai.chatModel
        ? modelRefKey(ai.chatModel)
        : ''
  const chatReasoningEffortKey = validReasoningEffort(ai.chatReasoningEffort) ?? ''

  const knownBuiltinSet = useMemo(
    () => (ai.knownBuiltinModels !== undefined ? new Set(ai.knownBuiltinModels) : null),
    [ai.knownBuiltinModels],
  )

  const isManagedModelDisabled = (model: AgentModelInfo): boolean => {
    if (isModelDisabled(ai, model)) return true
    if (model.disabled && model.isBuiltinCatalog && knownBuiltinSet !== null && !knownBuiltinSet.has(modelRefKey(model))) {
      return true
    }
    return false
  }

  const enabledModels = useMemo(
    () => manageableModels.filter((model) => !isManagedModelDisabled(model)),
    [manageableModels, ai.disabledModels, knownBuiltinSet],
  )

  const chatModels = useMemo(
    () => enabledModels.filter((model) => !isChatModelDisabled(ai, model)),
    [enabledModels, ai.chatDisabledModels],
  )

  const defaultModelUnavailable = Boolean(
    ai.defaultModel && !enabledModels.some((m) => modelRefKey(m) === defaultModelKey),
  )
  const chatModelUnavailable = Boolean(
    isExplicitModelRef(ai.chatModel) && !chatModels.some((m) => modelRefKey(m) === chatModelKey),
  )

  const manageableModelGroups = useMemo(() => {
    const map = new Map<string, { label: string; models: AgentModelInfo[] }>()
    for (const model of manageableModels) {
      const group = map.get(model.provider) ?? { label: model.providerName || model.provider, models: [] }
      group.models.push(model)
      map.set(model.provider, group)
    }
    return [...map.entries()]
  }, [manageableModels])

  const filteredManageableModelGroups = useMemo(() => {
    const query = enabledModelFilter.trim().toLowerCase()
    if (!query) return manageableModelGroups
    return manageableModelGroups
      .map(([providerId, group]) => {
        if (group.label.toLowerCase().includes(query)) return [providerId, group] as const
        const matched = group.models.filter((model) => model.name.toLowerCase().includes(query) || model.id.toLowerCase().includes(query))
        return matched.length > 0 ? ([providerId, { ...group, models: matched }] as const) : null
      })
      .filter((entry): entry is readonly [string, { label: string; models: AgentModelInfo[] }] => entry !== null)
  }, [manageableModelGroups, enabledModelFilter])

  const chatModelGroups = useMemo(() => {
    const map = new Map<string, { label: string; models: AgentModelInfo[] }>()
    for (const model of enabledModels) {
      const group = map.get(model.provider) ?? { label: model.providerName || model.provider, models: [] }
      group.models.push(model)
      map.set(model.provider, group)
    }
    return [...map.entries()]
  }, [enabledModels])

  const filteredChatModelGroups = useMemo(() => {
    const query = chatModelFilter.trim().toLowerCase()
    if (!query) return chatModelGroups
    return chatModelGroups
      .map(([providerId, group]) => {
        if (group.label.toLowerCase().includes(query)) return [providerId, group] as const
        const matched = group.models.filter((model) => model.name.toLowerCase().includes(query) || model.id.toLowerCase().includes(query))
        return matched.length > 0 ? ([providerId, { ...group, models: matched }] as const) : null
      })
      .filter((entry): entry is readonly [string, { label: string; models: AgentModelInfo[] }] => entry !== null)
  }, [chatModelGroups, chatModelFilter])

  const toggleGlobalModel = (model: AgentModelInfo, enabled: boolean) => {
    const key = modelRefKey(model)
    const latestDisabled = useApp.getState().settings.ai.disabledModels ?? []
    const keys = latestDisabled.filter((item) => item !== key)
    if (!enabled) keys.push(key)
    saveAi({ disabledModels: keys })
  }

  const setProviderGlobalModels = (providerModels: AgentModelInfo[], enabled: boolean) => {
    const targetKeys = new Set(providerModels.map(modelRefKey))
    const latestDisabled = useApp.getState().settings.ai.disabledModels ?? []
    const remaining = latestDisabled.filter((item) => !targetKeys.has(item))
    const disabledModels = enabled ? remaining : [...remaining, ...targetKeys]
    saveAi({ disabledModels })
  }

  const toggleChatModel = (model: AgentModelInfo, enabled: boolean) => {
    const key = modelRefKey(model)
    const latestChatDisabled = useApp.getState().settings.ai.chatDisabledModels ?? []
    const keys = latestChatDisabled.filter((item) => item !== key)
    if (!enabled) keys.push(key)
    const chatModel = !enabled && isExplicitModelRef(ai.chatModel) && modelRefKey(ai.chatModel) === key ? null : ai.chatModel
    saveAi({ chatDisabledModels: keys, chatModel })
  }

  const setProviderChatModels = (providerModels: AgentModelInfo[], enabled: boolean) => {
    const targetKeys = new Set(providerModels.map(modelRefKey))
    const latestChatDisabled = useApp.getState().settings.ai.chatDisabledModels ?? []
    const remaining = latestChatDisabled.filter((item) => !targetKeys.has(item))
    const chatDisabledModels = enabled ? remaining : [...remaining, ...targetKeys]
    const chatModel = !enabled && isExplicitModelRef(ai.chatModel) && targetKeys.has(modelRefKey(ai.chatModel)) ? null : ai.chatModel
    saveAi({ chatDisabledModels, chatModel })
  }

  return (
    <div className="og-pref__page" data-testid="preferences-ai">
      <h1>AI</h1>
      <p>
        Configure AI providers and models for Agent chat, commit messages, commit and branch explanations, pull request descriptions, and merge conflict
        resolution. Requests are sent only to the providers you configure here.
      </p>

      <section className="og-pref__group">
        <h2>Models</h2>
        <div className="og-pref__row">
          <div className="og-pref__label">
            <div>Default model</div>
            <div className="og-hint">Used for commit messages, explanations, pull request descriptions, conflict resolution, and Agent chat.</div>
            {defaultModelUnavailable && ai.defaultModel && (
              <div className="og-pref__warning" data-testid="ai-default-model-unavailable">
                Configured model ({ai.defaultModel.provider}/{ai.defaultModel.id}) is currently disabled or unavailable; using automatic fallback.
              </div>
            )}
          </div>
          <div className="og-pref__control">
            <ModelPicker
              label="Default model"
              testId="ai-default-model"
              value={enabledModels.some((m) => modelRefKey(m) === defaultModelKey) ? defaultModelKey : ''}
              models={enabledModels}
              onChange={(raw) => saveAi({ defaultModel: parseModelRefKey(raw) })}
            />
          </div>
        </div>
        <div className="og-pref__row">
          <div className="og-pref__label">
            <div>Default reasoning effort</div>
            <div className="og-hint">
              Thinking depth for reasoning-capable models (commit messages, explanations, pull requests, conflict resolution, and Agent chat). Models use their
              closest supported level.
            </div>
          </div>
          <div className="og-pref__control">
            <Select
              aria-label="Default reasoning effort"
              data-testid="ai-reasoning-effort"
              value={effectiveAiReasoningEffort(ai)}
              onChange={(event) => {
                const next = validReasoningEffort(event.target.value)
                if (next) saveAi({ reasoningEffort: next })
              }}
              options={AI_REASONING_EFFORTS.map((level) => ({
                value: level,
                label: level === DEFAULT_AI_REASONING_EFFORT ? `${AI_REASONING_EFFORT_LABELS[level]} (default)` : AI_REASONING_EFFORT_LABELS[level],
              }))}
            />
          </div>
        </div>
        <div className="og-pref__row">
          <div className="og-pref__label">
            <div>Agent chat model</div>
            <div className="og-hint">Optional separate default model for Agent chat sessions.</div>
            {chatModelUnavailable && isExplicitModelRef(ai.chatModel) && (
              <div className="og-pref__warning" data-testid="ai-chat-model-unavailable">
                Configured Agent chat model ({ai.chatModel.provider}/{ai.chatModel.id}) is currently disabled or unavailable; falling back to default.
              </div>
            )}
          </div>
          <div className="og-pref__control">
            <ModelPicker
              label="Agent chat model"
              testId="ai-chat-model"
              value={chatModelKey === CHAT_MODEL_LAST_USED || chatModels.some((m) => modelRefKey(m) === chatModelKey) ? chatModelKey : ''}
              models={chatModels}
              allowInherit
              inheritLabel="Same as default"
              extraOptions={[{ value: CHAT_MODEL_LAST_USED, label: 'Last model used' }]}
              onChange={(raw) => saveAi({ chatModel: raw === CHAT_MODEL_LAST_USED ? CHAT_MODEL_LAST_USED : parseModelRefKey(raw) })}
            />
          </div>
        </div>
        <div className="og-pref__row">
          <div className="og-pref__label">
            <div>Agent chat reasoning effort</div>
            <div className="og-hint">Optional separate reasoning effort for Agent chat. Stays in sync with the Agent chat reasoning selector for the current profile.</div>
          </div>
          <div className="og-pref__control">
            <Select
              aria-label="Agent chat reasoning effort"
              data-testid="ai-chat-reasoning-effort"
              value={chatReasoningEffortKey}
              onChange={(event) => saveAi({ chatReasoningEffort: validChatReasoningEffortSetting(event.target.value) })}
              options={[
                { value: '', label: 'Same as default' },
                ...AI_REASONING_EFFORTS.map((level) => ({ value: level, label: AI_REASONING_EFFORT_LABELS[level] })),
              ]}
            />
          </div>
        </div>
        <div className="og-pref__row og-pref__row--stack">
          <div className="og-pref__label">
            <div>Enabled models</div>
            <div className="og-hint">
              Models available across OpenGit pickers (default model, Agent chat, Bots, and Bot templates). Newly discovered built-in Pi catalog models are
              disabled by default until enabled here.
            </div>
          </div>
          {manageableModels.length === 0 ? (
            <div className="og-hint">No models configured yet.</div>
          ) : (
            <div className="og-chat-models" data-testid="ai-enabled-models">
              {manageableModels.length > 8 && (
                <TextField
                  aria-label="Filter enabled models"
                  placeholder="Filter models…"
                  value={enabledModelFilter}
                  onChange={(event) => setEnabledModelFilter(event.target.value)}
                />
              )}
              <div className="og-chat-models__list">
                {filteredManageableModelGroups.length === 0 ? (
                  <div className="og-hint">No matching models.</div>
                ) : (
                  filteredManageableModelGroups.map(([providerId, group]) => {
                    const allEnabled = group.models.every((model) => !isManagedModelDisabled(model))
                    const allDisabled = group.models.every((model) => isManagedModelDisabled(model))
                    return (
                      <div key={providerId} className="og-chat-models__group">
                        <div className="og-chat-models__provider">
                          <span>{group.label}</span>
                          <div className="og-chat-models__actions">
                            <button
                              type="button"
                              className="og-chat-models__action"
                              disabled={allEnabled}
                              onClick={() => setProviderGlobalModels(group.models, true)}
                            >
                              All
                            </button>
                            <button
                              type="button"
                              className="og-chat-models__action"
                              disabled={allDisabled}
                              onClick={() => setProviderGlobalModels(group.models, false)}
                            >
                              None
                            </button>
                          </div>
                        </div>
                        {group.models.map((model) => {
                          const key = modelRefKey(model)
                          const disabled = isManagedModelDisabled(model)
                          return (
                            <div
                              key={key}
                              className={cx('og-chat-models__item', disabled && 'og-chat-models__item--disabled')}
                              data-model-key={key}
                              data-model-disabled={disabled ? 'true' : 'false'}
                            >
                              <Checkbox
                                label={
                                  <span className="og-chat-models__item-label">
                                    <span>{model.name}</span>
                                    {disabled && <span className="og-badge og-chat-models__disabled-badge">Disabled</span>}
                                  </span>
                                }
                                checked={!disabled}
                                data-testid={`ai-model-toggle-${key}`}
                                onChange={(enabled) => toggleGlobalModel(model, enabled)}
                              />
                            </div>
                          )
                        })}
                      </div>
                    )
                  })
                )}
              </div>
            </div>
          )}
        </div>
        <div className="og-pref__row og-pref__row--stack">
          <div className="og-pref__label">
            <div>Agent chat models</div>
            <div className="og-hint">Models offered in Agent chat. Turn one off to hide it from the chat model picker; it stays available for other AI tasks.</div>
          </div>
          {enabledModels.length === 0 ? (
            <div className="og-hint">No enabled models configured yet.</div>
          ) : (
            <div className="og-chat-models" data-testid="ai-chat-models">
              {enabledModels.length > 8 && (
                <TextField
                  aria-label="Filter agent chat models"
                  placeholder="Filter models…"
                  value={chatModelFilter}
                  onChange={(event) => setChatModelFilter(event.target.value)}
                />
              )}
              <div className="og-chat-models__list">
                {filteredChatModelGroups.length === 0 ? (
                  <div className="og-hint">No matching models.</div>
                ) : (
                  filteredChatModelGroups.map(([providerId, group]) => {
                    const allEnabled = group.models.every((model) => !isChatModelDisabled(ai, model))
                    const allDisabled = group.models.every((model) => isChatModelDisabled(ai, model))
                    return (
                      <div key={providerId} className="og-chat-models__group">
                        <div className="og-chat-models__provider">
                          <span>{group.label}</span>
                          <div className="og-chat-models__actions">
                            <button
                              type="button"
                              className="og-chat-models__action"
                              disabled={allEnabled}
                              onClick={() => setProviderChatModels(group.models, true)}
                            >
                              All
                            </button>
                            <button
                              type="button"
                              className="og-chat-models__action"
                              disabled={allDisabled}
                              onClick={() => setProviderChatModels(group.models, false)}
                            >
                              None
                            </button>
                          </div>
                        </div>
                        {group.models.map((model) => (
                          <Checkbox
                            key={modelRefKey(model)}
                            label={model.name}
                            checked={!isChatModelDisabled(ai, model)}
                            onChange={(enabled) => toggleChatModel(model, enabled)}
                          />
                        ))}
                      </div>
                    )
                  })
                )}
              </div>
            </div>
          )}
        </div>
        <div className="og-pref__toolbar">
          <Button disabled={testing || enabledModels.length === 0} onClick={() => void testDefault()} data-testid="ai-test-default">
            {testing ? 'Testing…' : 'Test connection'}
          </Button>
          {status && (
            <span className="og-muted" data-testid="ai-test-status">
              {status}
            </span>
          )}
        </div>
      </section>

      {isWindows && (
        <section className="og-pref__group">
          <h2>Tools</h2>
          <div className="og-pref__row">
            <div className="og-pref__label">
              <div>Shell tool (Windows)</div>
              <div className="og-hint">
                Shell tool exposed to Agent chat and Bots on Windows. PowerShell uses <code>pwsh.exe</code> when available and falls back to Windows PowerShell;
                Bash uses Git Bash or <code>bash.exe</code> on <code>PATH</code>.
              </div>
            </div>
            <div className="og-pref__control">
              <Select
                aria-label="Shell tool (Windows)"
                data-testid="ai-windows-shell-tool"
                value={effectivePiShellTool(ai, 'win32')}
                onChange={(event) => {
                  const next = validWindowsShellTool(event.target.value)
                  if (next) saveAi({ windowsShellTool: next })
                }}
                options={[
                  { value: 'powershell', label: 'PowerShell (default)' },
                  { value: 'bash', label: 'Bash (Git Bash)' },
                ]}
              />
            </div>
          </div>
        </section>
      )}

      <section className="og-pref__group">
        <h2>Providers</h2>
        <div className="og-pref__row" data-testid="ai-catalog-refresh-row">
          <div className="og-pref__label">
            <div>Built-in model catalog</div>
            <div className="og-hint">
              Refreshes built-in provider models from Pi&apos;s catalog with local cached fallback for offline use. Custom endpoints use their own Fetch models
              action.
            </div>
            <div
              className={cx('og-ai-catalog-status', catalogStatus?.state === 'error' ? 'og-pref__warning' : 'og-hint')}
              data-testid="ai-catalog-status"
              data-state={refreshingCatalog ? 'refreshing' : (catalogStatus?.state ?? 'idle')}
              role="status"
              aria-live="polite"
            >
              {catalogStatusText}
            </div>
          </div>
          <div className="og-pref__control">
            <Button
              size="sm"
              icon={RefreshCw}
              disabled={refreshingCatalog || !hasConfiguredBuiltin}
              onClick={() => void refreshBuiltInCatalog()}
              data-testid="ai-refresh-catalog"
            >
              {refreshingCatalog ? 'Refreshing…' : 'Refresh catalog'}
            </Button>
          </div>
        </div>
        {ai.providers.length === 0 ? (
          <EmptyState title="No AI providers configured">
            Add a built-in provider with an API key, or connect a custom OpenAI- or Anthropic-compatible endpoint. Without a provider, commit and stash
            messages use a local heuristic.
          </EmptyState>
        ) : (
          <div className="og-ai-providers">
            {ai.providers.map((provider, index) => {
              const providerManaged = manageableModels.filter((m) => m.provider === provider.id)
              const providerEnabled = enabledModels.filter((m) => m.provider === provider.id)
              const first = providerEnabled[0]
              return (
                <ProviderCard
                  key={provider.id}
                  provider={provider}
                  catalog={catalogById.get(provider.id)}
                  expanded={expandedIds.has(provider.id)}
                  onToggleExpand={() => toggleExpand(provider.id)}
                  onChange={(next) => updateProvider(index, next)}
                  onRemove={() => void removeProvider(provider)}
                  firstModel={first ? { provider: first.provider, id: first.id } : undefined}
                  enabledModelCount={providerManaged.length > 0 ? providerEnabled.length : undefined}
                  totalManagedModelCount={providerManaged.length > 0 ? providerManaged.length : undefined}
                />
              )
            })}
          </div>
        )}
        <div className="og-pref__toolbar">
          <Button variant="primary" icon={Plus} disabled={availableBuiltins.length === 0} onClick={() => void addBuiltinProvider()} data-testid="ai-add-provider">
            Add provider…
          </Button>
          <Button icon={Plus} onClick={() => void addCustomEndpoint()} data-testid="ai-add-custom">
            Add custom endpoint…
          </Button>
        </div>
      </section>

      <AiPromptOverridesSection overrides={ai.promptOverrides} onSave={savePromptOverride} />
    </div>
  )
}
