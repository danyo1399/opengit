/**
 * Profile-scoped Bot Templates management in Preferences › Bot Templates (FR-1, FR-7, Addendum).
 *
 * Owner-only CRUD for reusable creation-time bot presets:
 * - identity & bot-facing selection guidance (`about`)
 * - backend (`pi` or `cli-agent` / Antigravity) with required backend-specific model & optional effort
 * - editable seeded behavior instructions (32 KiB UTF-8 / no NUL)
 * - capability-gated profile MCP server selection (Pi only in v1)
 * - managed Skill Library multi-select (with stale reference repair)
 * - template-authored text-only bot-local skills editor
 * - ordered rules editor (up to 500 rules)
 * - recurring cron-only routines editor (up to 50 routines, live next-run preview, initial enabled/paused toggle)
 * - profile-wide "Assign to all bots" toggle with effective-bot/exclusion counts
 * - blocked-delete / explicit unassign-and-delete confirmation flow
 */
import { useCallback, useEffect, useId, useMemo, useState } from 'react'
import { ArrowDown, ArrowUp, Pencil, Plus, Trash2, TriangleAlert, X } from 'lucide-react'
import type { AgentModelInfo } from '@shared/agentChat'
import type { BotTemplateCronPreviewResult } from '@shared/api'
import {
  ANTIGRAVITY_CLI_REASONING_EFFORTS,
  ANTIGRAVITY_CLI_REASONING_EFFORT_LABELS,
  BOT_RULE_MAX_PER_BOT,
  type BotBackendKind,
  type BotCliHarnessInfo,
} from '@shared/bots'
import {
  MAX_BOT_INSTRUCTIONS_BYTES,
  validateBotTemplateInput,
  type BotTemplateLocalSkill,
  type BotTemplateRoutine,
  type BotTemplateSummary,
  type SaveBotTemplateInput,
} from '@shared/botTemplates'
import { utf8ByteLength } from '@shared/cliAgentTemplates'
import type { McpServerRecord } from '@shared/mcp'
import { MAX_ROUTINES_PER_BOT, formatLocalDateTimeWithZone } from '@shared/routines'
import { AI_REASONING_EFFORTS, modelRefKey, parseModelRefKey } from '@shared/settings'
import type { ProfileSkillSummary } from '@shared/skillLibrary'
import { api, errorMessage, useAppEvent } from '@renderer/api/client'
import { useBots } from '@renderer/state/botStore'
import { useMcp } from '@renderer/state/mcpStore'
import { toast } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { Checkbox, Select, TextArea, TextField, Toggle } from '@renderer/ui/Field'
import { confirm } from '@renderer/ui/confirm'
import { countLabel } from '@renderer/util/format'

interface BotTemplateEditorDraft {
  name: string
  about: string
  backend: BotBackendKind
  piModelKey: string
  piReasoningEffort: string
  cliModel: string
  cliReasoningEffort: string
  instructions: string
  mcpServers: string[]
  librarySkillIds: number[]
  localSkills: BotTemplateLocalSkill[]
  rules: string[]
  routines: BotTemplateRoutine[]
  assignToAllBots: boolean
}

function emptyDraft(models: readonly AgentModelInfo[], defaultModel: AgentModelInfo | null): BotTemplateEditorDraft {
  const initialModel = defaultModel ?? models[0] ?? null
  return {
    name: '',
    about: '',
    backend: 'pi',
    piModelKey: initialModel ? modelRefKey(initialModel) : '',
    piReasoningEffort: '',
    cliModel: '',
    cliReasoningEffort: '',
    instructions: '',
    mcpServers: [],
    librarySkillIds: [],
    localSkills: [],
    rules: [],
    routines: [],
    assignToAllBots: false,
  }
}

function draftFromTemplate(tpl: BotTemplateSummary): BotTemplateEditorDraft {
  return {
    name: tpl.name,
    about: tpl.about,
    backend: tpl.backend,
    piModelKey: tpl.model ? modelRefKey(tpl.model) : '',
    piReasoningEffort: tpl.reasoningEffort ?? '',
    cliModel: tpl.cliModel ?? '',
    cliReasoningEffort: tpl.cliReasoningEffort ?? '',
    instructions: tpl.instructions ?? '',
    mcpServers: [...tpl.mcpServers],
    librarySkillIds: [...tpl.librarySkillIds],
    localSkills: tpl.localSkills.map((s) => ({ ...s })),
    rules: [...tpl.rules],
    routines: tpl.routines.map((r) => ({
      name: r.name,
      instructions: r.instructions,
      schedule: { kind: 'cron', expression: r.schedule.expression },
      enabled: r.enabled,
    })),
    assignToAllBots: tpl.assignToAllBots,
  }
}

function RoutineCronPreview({ expression }: { expression: string }) {
  const [preview, setPreview] = useState<BotTemplateCronPreviewResult | null>(null)
  const trimmed = expression.trim()

  useEffect(() => {
    if (!trimmed) {
      setPreview(null)
      return
    }
    let cancelled = false
    const timer = setTimeout(() => {
      void api.botTemplates
        .previewCron(trimmed)
        .then((res) => {
          if (!cancelled) setPreview(res)
        })
        .catch(() => {
          if (!cancelled) setPreview(null)
        })
    }, 180)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [trimmed])

  if (!trimmed || !preview) return null
  if (!preview.ok) {
    return (
      <div className="og-field__error" data-testid="bot-template-routine-cron-error">
        {preview.error}
      </div>
    )
  }
  const nextRun = preview.nextRuns[0]
  return (
    <div className="og-hint" data-testid="bot-template-routine-cron-preview">
      {preview.humanSchedule}
      {nextRun !== undefined ? ` · Next: ${formatLocalDateTimeWithZone(nextRun, preview.timezone)}` : ''}
    </div>
  )
}

export function BotTemplateEditorDialog({
  editing,
  models,
  defaultModel,
  cliHarnesses,
  managedSkills,
  mcpServers,
  onClose,
  onSaved,
}: {
  editing: BotTemplateSummary | null
  models: readonly AgentModelInfo[]
  defaultModel: AgentModelInfo | null
  cliHarnesses: readonly BotCliHarnessInfo[]
  managedSkills: readonly ProfileSkillSummary[]
  mcpServers: readonly McpServerRecord[]
  onClose: () => void
  onSaved: (saved: BotTemplateSummary) => void
}) {
  const titleId = useId()
  const [draft, setDraft] = useState<BotTemplateEditorDraft>(() =>
    editing ? draftFromTemplate(editing) : emptyDraft(models, defaultModel),
  )
  const [busy, setBusy] = useState(false)
  const [submitError, setSubmitError] = useState('')
  const [touched, setTouched] = useState(false)

  const antigravityInfo = useMemo(
    () => cliHarnesses.find((h) => h.id === 'antigravity') ?? null,
    [cliHarnesses],
  )

  const piModelOptions = useMemo(() => {
    const opts: Array<{ value: string; label: string }> = [{ value: '', label: 'Select a model…' }]
    const seen = new Set<string>()
    for (const model of models) {
      const key = modelRefKey(model)
      if (seen.has(key)) continue
      seen.add(key)
      opts.push({ value: key, label: `${model.providerName || model.provider} — ${model.name}` })
    }
    if (draft.piModelKey && !seen.has(draft.piModelKey)) {
      const parsed = parseModelRefKey(draft.piModelKey)
      if (parsed) {
        opts.push({ value: draft.piModelKey, label: `${parsed.provider}/${parsed.id} (unavailable)` })
      }
    }
    return opts
  }, [models, draft.piModelKey])

  const inputPayload: SaveBotTemplateInput = useMemo(() => {
    const isCli = draft.backend === 'cli-agent'
    return {
      name: draft.name,
      about: draft.about,
      backend: draft.backend,
      ...(isCli
        ? {
            cliHarnessId: 'antigravity',
            cliModel: draft.cliModel.trim() || null,
            cliReasoningEffort: draft.cliReasoningEffort.trim() || null,
          }
        : {
            model: draft.piModelKey ? parseModelRefKey(draft.piModelKey) : null,
            reasoningEffort: draft.piReasoningEffort.trim() || null,
          }),
      instructions: draft.instructions || null,
      mcpServers: isCli ? draft.mcpServers : draft.mcpServers,
      librarySkillIds: draft.librarySkillIds,
      localSkills: draft.localSkills,
      rules: draft.rules,
      routines: draft.routines,
      assignToAllBots: draft.assignToAllBots,
    }
  }, [draft])

  const validation = useMemo(() => validateBotTemplateInput(inputPayload), [inputPayload])
  const fieldErrors = validation.ok ? {} : validation.fieldErrors
  const instructionsBytes = useMemo(() => utf8ByteLength(draft.instructions), [draft.instructions])

  const staleSkillIds = useMemo(() => {
    const existingIds = new Set(managedSkills.map((s) => s.id))
    return draft.librarySkillIds.filter((id) => !existingIds.has(id))
  }, [draft.librarySkillIds, managedSkills])

  const staleMcpServers = useMemo(() => {
    const byName = new Map(mcpServers.map((s) => [s.name, s]))
    return draft.mcpServers.filter((name) => {
      const srv = byName.get(name)
      return !srv || srv.enabled === false
    })
  }, [draft.mcpServers, mcpServers])

  const staleSkillError = useMemo(() => {
    if (staleSkillIds.length === 0) return undefined
    return `References ${staleSkillIds.length} deleted Skill Library ${staleSkillIds.length === 1 ? 'skill' : 'skills'} (${staleSkillIds.map((id) => `#${id}`).join(', ')}). Remove missing references before saving.`
  }, [staleSkillIds])

  const staleMcpError = useMemo(() => {
    if (draft.backend !== 'pi' || staleMcpServers.length === 0) return undefined
    return `References missing or disabled MCP ${staleMcpServers.length === 1 ? 'server' : 'servers'} (${staleMcpServers.join(', ')}). Uncheck them or re-enable in Preferences › MCP.`
  }, [draft.backend, staleMcpServers])

  const toggleSkill = (skillId: number, checked: boolean) => {
    setDraft((prev) => {
      const exists = prev.librarySkillIds.includes(skillId)
      if (checked && !exists) return { ...prev, librarySkillIds: [...prev.librarySkillIds, skillId] }
      if (!checked && exists) return { ...prev, librarySkillIds: prev.librarySkillIds.filter((id) => id !== skillId) }
      return prev
    })
  }

  const toggleMcp = (serverName: string, checked: boolean) => {
    setDraft((prev) => {
      const exists = prev.mcpServers.includes(serverName)
      if (checked && !exists) return { ...prev, mcpServers: [...prev.mcpServers, serverName] }
      if (!checked && exists) return { ...prev, mcpServers: prev.mcpServers.filter((n) => n !== serverName) }
      return prev
    })
  }

  const handleBackendChange = (nextBackend: BotBackendKind) => {
    setDraft((prev) => ({
      ...prev,
      backend: nextBackend,
      // Clear MCP selections when switching to CLI-agent so owner isn't stuck, or keep if they prefer to see error?
      // Keeping explicit clear when switching via UI avoids confusing hidden state.
      ...(nextBackend === 'cli-agent' ? { mcpServers: [] } : {}),
    }))
  }

  const addLocalSkill = () => {
    setDraft((prev) => ({
      ...prev,
      localSkills: [...prev.localSkills, { name: '', description: '', content: '' }],
    }))
  }

  const updateLocalSkill = (index: number, patch: Partial<BotTemplateLocalSkill>) => {
    setDraft((prev) => ({
      ...prev,
      localSkills: prev.localSkills.map((s, idx) => (idx === index ? { ...s, ...patch } : s)),
    }))
  }

  const removeLocalSkill = (index: number) => {
    setDraft((prev) => ({
      ...prev,
      localSkills: prev.localSkills.filter((_, idx) => idx !== index),
    }))
  }

  const addRule = () => {
    setDraft((prev) => ({
      ...prev,
      rules: [...prev.rules, ''],
    }))
  }

  const updateRule = (index: number, value: string) => {
    setDraft((prev) => ({
      ...prev,
      rules: prev.rules.map((r, idx) => (idx === index ? value : r)),
    }))
  }

  const moveRule = (index: number, delta: -1 | 1) => {
    setDraft((prev) => {
      const target = index + delta
      if (target < 0 || target >= prev.rules.length) return prev
      const next = [...prev.rules]
      const [item] = next.splice(index, 1)
      next.splice(target, 0, item!)
      return { ...prev, rules: next }
    })
  }

  const removeRule = (index: number) => {
    setDraft((prev) => ({
      ...prev,
      rules: prev.rules.filter((_, idx) => idx !== index),
    }))
  }

  const addRoutine = () => {
    setDraft((prev) => ({
      ...prev,
      routines: [
        ...prev.routines,
        {
          name: '',
          instructions: '',
          schedule: { kind: 'cron', expression: '0 9 * * *' },
          enabled: true,
        },
      ],
    }))
  }

  const updateRoutine = (
    index: number,
    patch: Partial<{ name: string; instructions: string; expression: string; enabled: boolean }>,
  ) => {
    setDraft((prev) => ({
      ...prev,
      routines: prev.routines.map((r, idx) =>
        idx === index
          ? {
              name: patch.name !== undefined ? patch.name : r.name,
              instructions: patch.instructions !== undefined ? patch.instructions : r.instructions,
              schedule: {
                kind: 'cron',
                expression: patch.expression !== undefined ? patch.expression : r.schedule.expression,
              },
              enabled: patch.enabled !== undefined ? patch.enabled : r.enabled,
            }
          : r,
      ),
    }))
  }

  const removeRoutine = (index: number) => {
    setDraft((prev) => ({
      ...prev,
      routines: prev.routines.filter((_, idx) => idx !== index),
    }))
  }

  const handleSave = async () => {
    setTouched(true)
    setSubmitError('')
    if (!validation.ok) {
      setSubmitError(validation.error)
      return
    }
    if (staleSkillError) {
      setSubmitError(staleSkillError)
      return
    }
    if (staleMcpError) {
      setSubmitError(staleMcpError)
      return
    }
    setBusy(true)
    try {
      const saved = editing
        ? await api.botTemplates.update(editing.id, inputPayload)
        : await api.botTemplates.create(inputPayload)
      onSaved(saved)
    } catch (cause) {
      setSubmitError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const canSave = validation.ok && !staleSkillError && !staleMcpError && !busy

  return (
    <div
      className="og-dialog-backdrop"
      data-escape-layer
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="og-dialog og-dialog--lg og-tpl-editor"
        data-testid="bot-template-editor"
      >
        <div className="og-dialog__head">
          <h2 id={titleId} className="og-dialog__title">
            {editing ? `Edit bot template "${editing.name}"` : 'New Bot Template'}
          </h2>
          <IconButton icon={X} label="Close" onClick={onClose} disabled={busy} />
        </div>

        <div className="og-dialog__body og-tpl-editor__body">
          <div className="og-tpl-editor__grid">
            <TextField
              label="Template name"
              value={draft.name}
              onChange={(e) => setDraft((prev) => ({ ...prev, name: e.target.value }))}
              placeholder="e.g. Code Reviewer, Media Analyst"
              error={touched ? fieldErrors.name : undefined}
              autoFocus
              data-testid="bot-template-name-input"
            />

            <Select
              label="Implementation backend"
              value={draft.backend}
              onChange={(e) => handleBackendChange(e.target.value as BotBackendKind)}
              options={[
                { value: 'pi', label: 'Pi SDK (built-in)' },
                {
                  value: 'cli-agent',
                  label: `Antigravity CLI${antigravityInfo && !antigravityInfo.available ? ' (not installed)' : ''}`,
                },
              ]}
              data-testid="bot-template-backend-select"
            />
          </div>

          <TextArea
            label="Selection guidance (About)"
            rows={2}
            value={draft.about}
            onChange={(e) => setDraft((prev) => ({ ...prev, about: e.target.value }))}
            placeholder="Describe when a parent bot or owner should choose this template…"
            error={touched ? fieldErrors.about : undefined}
            data-testid="bot-template-about-input"
          />

          <div className="og-tpl-toggle-row">
            <div>
              <div className="og-field__label">Assign to all bots</div>
              <div className="og-hint">
                Every existing and future bot inherits this template unless explicitly excluded in Edit bot.
              </div>
            </div>
            <Toggle
              checked={draft.assignToAllBots}
              label="Assign to all bots"
              testId="bot-template-assign-all-toggle"
              onChange={(checked) => setDraft((prev) => ({ ...prev, assignToAllBots: checked }))}
            />
          </div>

          {draft.backend === 'pi' ? (
            <div className="og-tpl-editor__grid">
              <div className="og-tpl-field-block">
                <Select
                  label="Pi model (required)"
                  value={draft.piModelKey}
                  onChange={(e) => setDraft((prev) => ({ ...prev, piModelKey: e.target.value }))}
                  options={piModelOptions}
                  data-testid="bot-template-pi-model-select"
                />
                {touched && fieldErrors.model && <div className="og-field__error">{fieldErrors.model}</div>}
              </div>
              <div className="og-tpl-field-block">
                <Select
                  label="Reasoning effort (optional)"
                  value={draft.piReasoningEffort}
                  onChange={(e) => setDraft((prev) => ({ ...prev, piReasoningEffort: e.target.value }))}
                  options={[
                    { value: '', label: 'Default' },
                    ...AI_REASONING_EFFORTS.map((level) => ({ value: level, label: level })),
                  ]}
                  data-testid="bot-template-pi-effort-select"
                />
                {touched && fieldErrors.reasoningEffort && (
                  <div className="og-field__error">{fieldErrors.reasoningEffort}</div>
                )}
              </div>
            </div>
          ) : (
            <div className="og-tpl-editor__grid">
              <TextField
                label="Antigravity CLI model (required)"
                value={draft.cliModel}
                onChange={(e) => setDraft((prev) => ({ ...prev, cliModel: e.target.value }))}
                placeholder="e.g. gemini-2.5-pro"
                error={touched ? fieldErrors.cliModel : undefined}
                data-testid="bot-template-cli-model-input"
              />
              <div className="og-tpl-field-block">
                <Select
                  label="CLI reasoning effort (optional)"
                  value={draft.cliReasoningEffort}
                  onChange={(e) => setDraft((prev) => ({ ...prev, cliReasoningEffort: e.target.value }))}
                  options={[
                    { value: '', label: 'Harness default' },
                    ...ANTIGRAVITY_CLI_REASONING_EFFORTS.map((level) => ({
                      value: level,
                      label: ANTIGRAVITY_CLI_REASONING_EFFORT_LABELS[level],
                    })),
                  ]}
                  data-testid="bot-template-cli-effort-select"
                />
                {touched && fieldErrors.cliReasoningEffort && (
                  <div className="og-field__error">{fieldErrors.cliReasoningEffort}</div>
                )}
              </div>
            </div>
          )}

          {draft.backend === 'cli-agent' && antigravityInfo && !antigravityInfo.available && (
            <div className="og-tpl-callout og-tpl-callout--warn" data-testid="bot-template-cli-unavailable-warning">
              <TriangleAlert className="og-tpl-callout__icon" aria-hidden />
              <span>
                Antigravity CLI is not currently installed or available
                {antigravityInfo.reason ? `: ${antigravityInfo.reason}` : '.'} Sub-bot creation with this template will
                fail preflight until installed.
              </span>
            </div>
          )}

          <div className="og-tpl-field-block">
            <TextArea
              label={`Seeded behavior instructions (optional · ${instructionsBytes.toLocaleString()} / ${MAX_BOT_INSTRUCTIONS_BYTES.toLocaleString()} bytes)`}
              rows={4}
              value={draft.instructions}
              onChange={(e) => setDraft((prev) => ({ ...prev, instructions: e.target.value }))}
              placeholder="Reusable standing instructions seeded into the created bot's editable Instructions field and rendered under ## Instructions in AGENTS.md…"
              error={touched ? fieldErrors.instructions : undefined}
              data-testid="bot-template-instructions-input"
            />
          </div>

          <div className="og-tpl-section">
            <div className="og-field__label">Profile MCP servers</div>
            {draft.backend === 'cli-agent' ? (
              <div className="og-hint" data-testid="bot-template-mcp-unsupported">
                Per-bot MCP server assignment is supported for Pi bot templates only in v1.
              </div>
            ) : mcpServers.length === 0 && draft.mcpServers.length === 0 ? (
              <div className="og-hint">No profile MCP servers configured in Preferences › MCP.</div>
            ) : (
              <div className="og-tpl-checklist" data-testid="bot-template-mcp-list">
                {mcpServers.map((server) => {
                  const checked = draft.mcpServers.includes(server.name)
                  const disabled = server.enabled === false
                  return (
                    <Checkbox
                      key={server.name}
                      checked={checked}
                      disabled={disabled && !checked}
                      onChange={(c) => toggleMcp(server.name, c)}
                      label={disabled ? `${server.name} (disabled)` : server.name}
                      data-testid={`bot-template-mcp-${server.name}`}
                    />
                  )
                })}
                {draft.mcpServers
                  .filter((name) => !mcpServers.some((s) => s.name === name))
                  .map((missingName) => (
                    <Checkbox
                      key={missingName}
                      checked
                      onChange={(c) => toggleMcp(missingName, c)}
                      label={`${missingName} (deleted — uncheck to remove)`}
                      data-testid={`bot-template-mcp-stale-${missingName}`}
                    />
                  ))}
              </div>
            )}
            {(staleMcpError || (touched && fieldErrors.mcpServers)) && (
              <div className="og-field__error">{staleMcpError ?? fieldErrors.mcpServers}</div>
            )}
          </div>

          <div className="og-tpl-section">
            <div className="og-field__label">Managed Skill Library skills</div>
            {managedSkills.length === 0 && staleSkillIds.length === 0 ? (
              <div className="og-hint">No managed skills in the profile Skill Library yet.</div>
            ) : (
              <div className="og-tpl-checklist" data-testid="bot-template-library-skills-list">
                {managedSkills.map((skill) => (
                  <Checkbox
                    key={skill.id}
                    checked={draft.librarySkillIds.includes(skill.id)}
                    onChange={(c) => toggleSkill(skill.id, c)}
                    label={`${skill.name}${skill.includeInAllBots ? ' (all bots)' : ''}`}
                    data-testid={`bot-template-lib-skill-${skill.id}`}
                  />
                ))}
                {staleSkillIds.map((missingId) => (
                  <Checkbox
                    key={missingId}
                    checked
                    onChange={(c) => toggleSkill(missingId, c)}
                    label={`Deleted skill #${missingId} (uncheck to remove)`}
                    data-testid={`bot-template-lib-skill-stale-${missingId}`}
                  />
                ))}
              </div>
            )}
            {(staleSkillError || (touched && fieldErrors.librarySkillIds)) && (
              <div className="og-field__error">{staleSkillError ?? fieldErrors.librarySkillIds}</div>
            )}
          </div>

          <div className="og-tpl-section">
            <div className="og-tpl-section__head">
              <div>
                <div className="og-field__label">Template-authored bot-local skills (text-only)</div>
                <div className="og-hint">Copied into newly created bots as editable bot-local skills.</div>
              </div>
              <Button size="sm" icon={Plus} onClick={addLocalSkill} data-testid="bot-template-add-local-skill">
                Add skill
              </Button>
            </div>
            {draft.localSkills.length > 0 && (
              <div className="og-tpl-sublist" data-testid="bot-template-local-skills-list">
                {draft.localSkills.map((skill, idx) => (
                  <div key={idx} className="og-tpl-subcard" data-testid={`bot-template-local-skill-${idx}`}>
                    <div className="og-tpl-subcard__head">
                      <span className="og-hint">Local skill #{idx + 1}</span>
                      <IconButton
                        icon={Trash2}
                        label={`Remove local skill #${idx + 1}`}
                        onClick={() => removeLocalSkill(idx)}
                      />
                    </div>
                    <div className="og-tpl-editor__grid">
                      <TextField
                        label="Skill slug name"
                        value={skill.name}
                        placeholder="e.g. code-review-checklist"
                        onChange={(e) => updateLocalSkill(idx, { name: e.target.value })}
                        data-testid={`bot-template-local-skill-name-${idx}`}
                      />
                      <TextField
                        label="Short description"
                        value={skill.description}
                        placeholder="Concise single-line routing description"
                        onChange={(e) => updateLocalSkill(idx, { description: e.target.value })}
                        data-testid={`bot-template-local-skill-desc-${idx}`}
                      />
                    </div>
                    <TextArea
                      label="Skill instructions (Markdown)"
                      rows={3}
                      value={skill.content}
                      onChange={(e) => updateLocalSkill(idx, { content: e.target.value })}
                      data-testid={`bot-template-local-skill-content-${idx}`}
                    />
                  </div>
                ))}
              </div>
            )}
            {touched && fieldErrors.localSkills && <div className="og-field__error">{fieldErrors.localSkills}</div>}
          </div>

          <div className="og-tpl-section">
            <div className="og-tpl-section__head">
              <div>
                <div className="og-field__label">
                  Rules ({draft.rules.length} / {BOT_RULE_MAX_PER_BOT})
                </div>
                <div className="og-hint">Copied in preserved order as editable rules rendered in AGENTS.md.</div>
              </div>
              <Button
                size="sm"
                icon={Plus}
                disabled={draft.rules.length >= BOT_RULE_MAX_PER_BOT}
                onClick={addRule}
                data-testid="bot-template-add-rule"
              >
                Add rule
              </Button>
            </div>
            {draft.rules.length > 0 && (
              <div className="og-tpl-sublist" data-testid="bot-template-rules-list">
                {draft.rules.map((rule, idx) => (
                  <div key={idx} className="og-tpl-rule-row" data-testid={`bot-template-rule-${idx}`}>
                    <TextField
                      aria-label={`Rule #${idx + 1}`}
                      value={rule}
                      placeholder="Concise standing rule statement…"
                      onChange={(e) => updateRule(idx, e.target.value)}
                      data-testid={`bot-template-rule-input-${idx}`}
                    />
                    <div className="og-tpl-rule-row__actions">
                      <IconButton
                        icon={ArrowUp}
                        label={`Move rule #${idx + 1} up`}
                        disabled={idx === 0}
                        onClick={() => moveRule(idx, -1)}
                      />
                      <IconButton
                        icon={ArrowDown}
                        label={`Move rule #${idx + 1} down`}
                        disabled={idx === draft.rules.length - 1}
                        onClick={() => moveRule(idx, 1)}
                      />
                      <IconButton
                        icon={Trash2}
                        label={`Remove rule #${idx + 1}`}
                        onClick={() => removeRule(idx)}
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}
            {touched && fieldErrors.rules && <div className="og-field__error">{fieldErrors.rules}</div>}
          </div>

          <div className="og-tpl-section">
            <div className="og-tpl-section__head">
              <div>
                <div className="og-field__label">
                  Recurring cron routines ({draft.routines.length} / {MAX_ROUTINES_PER_BOT})
                </div>
                <div className="og-hint">
                  Standard 5-field cron schedules only (one-off schedules are not supported in templates).
                </div>
              </div>
              <Button
                size="sm"
                icon={Plus}
                disabled={draft.routines.length >= MAX_ROUTINES_PER_BOT}
                onClick={addRoutine}
                data-testid="bot-template-add-routine"
              >
                Add cron routine
              </Button>
            </div>
            {draft.routines.length > 0 && (
              <div className="og-tpl-sublist" data-testid="bot-template-routines-list">
                {draft.routines.map((routine, idx) => (
                  <div key={idx} className="og-tpl-subcard" data-testid={`bot-template-routine-${idx}`}>
                    <div className="og-tpl-subcard__head">
                      <span className="og-hint">Cron routine #{idx + 1}</span>
                      <div className="og-tpl-subcard__head-actions">
                        <Toggle
                          checked={routine.enabled}
                          label={routine.enabled ? 'Enabled on creation' : 'Paused on creation'}
                          testId={`bot-template-routine-enabled-${idx}`}
                          onChange={(checked) => updateRoutine(idx, { enabled: checked })}
                        />
                        <IconButton
                          icon={Trash2}
                          label={`Remove routine #${idx + 1}`}
                          onClick={() => removeRoutine(idx)}
                        />
                      </div>
                    </div>
                    <div className="og-tpl-editor__grid">
                      <TextField
                        label="Routine name"
                        value={routine.name}
                        placeholder="e.g. Morning Triage"
                        onChange={(e) => updateRoutine(idx, { name: e.target.value })}
                        data-testid={`bot-template-routine-name-${idx}`}
                      />
                      <div>
                        <TextField
                          mono
                          label="5-field cron expression"
                          value={routine.schedule.expression}
                          placeholder="0 9 * * 1-5"
                          onChange={(e) => updateRoutine(idx, { expression: e.target.value })}
                          data-testid={`bot-template-routine-cron-${idx}`}
                        />
                        <RoutineCronPreview expression={routine.schedule.expression} />
                      </div>
                    </div>
                    <TextArea
                      label="Routine instructions"
                      rows={2}
                      value={routine.instructions}
                      placeholder="What the bot should do when this routine fires…"
                      onChange={(e) => updateRoutine(idx, { instructions: e.target.value })}
                      data-testid={`bot-template-routine-instructions-${idx}`}
                    />
                  </div>
                ))}
              </div>
            )}
            {touched && fieldErrors.routines && <div className="og-field__error">{fieldErrors.routines}</div>}
          </div>

          {submitError && (
            <div className="og-tpl-callout og-tpl-callout--warn" role="alert" data-testid="bot-template-editor-error">
              <TriangleAlert className="og-tpl-callout__icon" aria-hidden />
              <span>{submitError}</span>
            </div>
          )}
        </div>

        <div className="og-dialog__foot">
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={!canSave && touched}
            onClick={() => void handleSave()}
            data-testid="bot-template-save"
          >
            {busy ? 'Saving…' : editing ? 'Save changes' : 'Create template'}
          </Button>
        </div>
      </div>
    </div>
  )
}

export function BotTemplatesPreferences() {
  const [templates, setTemplates] = useState<BotTemplateSummary[]>([])
  const [managedSkills, setManagedSkills] = useState<ProfileSkillSummary[]>([])
  const models = useBots((state) => state.models)
  const defaultModel = useBots((state) => state.defaultModel)
  const cliHarnesses = useBots((state) => state.cliHarnesses)
  const mcpServers = useMcp((state) => state.servers)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [editorState, setEditorState] = useState<{ open: boolean; editing: BotTemplateSummary | null }>({
    open: false,
    editing: null,
  })
  const [busyId, setBusyId] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      const [tplList, skillsRes] = await Promise.all([
        api.botTemplates.list(),
        api.bots.listSkillLibrary({ kind: 'managed' }).catch(() => ({ managed: [], external: [], sources: [] })),
        useBots.getState().hydrate().catch(() => null),
        useMcp.getState().hydrate().catch(() => null),
      ])
      setTemplates(tplList)
      setManagedSkills(skillsRes.managed)
      setLoadError('')
    } catch (cause) {
      setLoadError(errorMessage(cause))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useAppEvent('bot_templates:changed', () => {
    void refresh()
  })

  const handleToggleAssignAll = async (tpl: BotTemplateSummary, next: boolean) => {
    setBusyId(tpl.id)
    try {
      await api.botTemplates.update(tpl.id, {
        name: tpl.name,
        about: tpl.about,
        backend: tpl.backend,
        ...(tpl.backend === 'cli-agent'
          ? {
              cliHarnessId: tpl.cliHarnessId,
              cliModel: tpl.cliModel,
              cliReasoningEffort: tpl.cliReasoningEffort,
            }
          : {
              model: tpl.model,
              reasoningEffort: tpl.reasoningEffort,
            }),
        instructions: tpl.instructions,
        mcpServers: tpl.mcpServers,
        librarySkillIds: tpl.librarySkillIds,
        localSkills: tpl.localSkills,
        rules: tpl.rules,
        routines: tpl.routines,
        assignToAllBots: next,
      })
      toast(
        'info',
        next ? `"${tpl.name}" assigned to all bots` : `"${tpl.name}" no longer assigned to all bots`,
        next
          ? 'Existing and future top-level bots can create sub-bots from this template unless excluded.'
          : 'Bots without an explicit Include override can no longer create new sub-bots from this template. Existing sub-bots are unchanged.',
      )
      await refresh()
    } catch (cause) {
      toast('error', `Could not update "${tpl.name}"`, errorMessage(cause))
    } finally {
      setBusyId(null)
    }
  }

  const handleDelete = async (tpl: BotTemplateSummary) => {
    setBusyId(tpl.id)
    try {
      const probe = await api.botTemplates.delete(tpl.id)
      if (probe.blocked) {
        const botNames = (probe.assignedBots ?? []).map((b) => b.name)
        const botSummary =
          botNames.length > 0
            ? `Currently assigned to ${countLabel(botNames.length, 'bot')} (${botNames.slice(0, 6).join(', ')}${botNames.length > 6 ? '…' : ''}).`
            : probe.assignToAllBots
              ? '"Assign to all bots" is currently enabled.'
              : 'Currently assigned to one or more bots.'
        const confirmed = await confirm({
          title: `Unassign and delete "${tpl.name}"?`,
          description: `${botSummary} Unassigning will disable "Assign to all bots", remove per-bot overrides, and delete the template. Existing bots created from this template will remain untouched with their configuration and read-only provenance intact.`,
          confirmLabel: 'Unassign and delete',
          danger: true,
        })
        if (!confirmed) return
        const deleted = await api.botTemplates.delete(tpl.id, { unassignFirst: true })
        if (deleted.deleted) {
          toast('success', `Deleted bot template "${tpl.name}"`)
          await refresh()
        }
        return
      }

      if (probe.deleted) {
        toast('success', `Deleted bot template "${tpl.name}"`)
        await refresh()
      }
    } catch (cause) {
      toast('error', `Could not delete "${tpl.name}"`, errorMessage(cause))
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="og-pref__page" data-testid="preferences-bot-templates">
      <div className="og-tpl-header">
        <div>
          <h1>Bot Templates</h1>
          <p className="og-muted">
            Define reusable creation presets for bots and sub-bots. Top-level bots may create direct sub-bots only from
            their effectively assigned templates; once created, every sub-bot is edited normally with no template lock.
          </p>
        </div>
        <Button
          variant="primary"
          icon={Plus}
          onClick={() => setEditorState({ open: true, editing: null })}
          data-testid="bot-template-new"
        >
          New template
        </Button>
      </div>

      {loadError && (
        <div className="og-tpl-callout og-tpl-callout--warn" role="alert" data-testid="bot-templates-error">
          <TriangleAlert className="og-tpl-callout__icon" aria-hidden />
          <span>{loadError}</span>
        </div>
      )}

      {loading ? (
        <div className="og-muted">Loading bot templates…</div>
      ) : templates.length === 0 ? (
        <div className="og-tpl-empty" data-testid="bot-templates-empty">
          <p>No Bot Templates configured for this profile yet.</p>
          <p className="og-hint">
            Top-level bots cannot create sub-bots via create_bot until at least one template is created and assigned
            (either per bot in Edit bot or globally via &ldquo;Assign to all bots&rdquo;). Owner bot creation in New bot
            remains unrestricted.
          </p>
        </div>
      ) : (
        <div className="og-tpl-list" data-testid="bot-templates-list">
          {templates.map((tpl) => {
            const summaryParts = [
              tpl.assignToAllBots ? 'All bots' : 'Explicit only',
              countLabel(tpl.effectiveBotCount, 'effective bot'),
              ...(tpl.explicitExcludeCount > 0 ? [`${tpl.explicitExcludeCount} excluded`] : []),
            ]
            const modelBadge =
              tpl.backend === 'cli-agent'
                ? `${tpl.cliHarnessId ?? 'antigravity'} · ${tpl.cliModel ?? 'default'}`
                : tpl.model
                  ? `${tpl.model.provider}/${tpl.model.id}`
                  : 'Pi'
            const effortBadge = tpl.backend === 'cli-agent' ? tpl.cliReasoningEffort : tpl.reasoningEffort
            return (
              <div key={tpl.id} className="og-tpl-card" data-testid={`bot-template-row-${tpl.id}`}>
                <div className="og-tpl-card__main">
                  <div className="og-tpl-card__title-row">
                    <span className="og-tpl-card__name" data-testid="bot-template-name">
                      {tpl.name}
                    </span>
                    <span className="og-tpl-badge">{tpl.backend === 'cli-agent' ? 'CLI' : 'Pi'}</span>
                    <span className="og-tpl-badge mono">{modelBadge}</span>
                    {effortBadge && <span className="og-tpl-badge">effort: {effortBadge}</span>}
                    <span className="og-tpl-badge">rev {tpl.currentRevision}</span>
                  </div>
                  {tpl.about && <div className="og-tpl-card__about">{tpl.about}</div>}
                  <div className="og-tpl-card__meta">
                    <span>{summaryParts.join(' · ')}</span>
                    {tpl.instructionsBytes > 0 && <span>· Instructions ({tpl.instructionsBytes.toLocaleString()} B)</span>}
                    {tpl.rules.length > 0 && <span>· {countLabel(tpl.rules.length, 'rule')}</span>}
                    {tpl.localSkills.length > 0 && <span>· {countLabel(tpl.localSkills.length, 'local skill')}</span>}
                    {tpl.librarySkillIds.length > 0 && (
                      <span>· {countLabel(tpl.librarySkillIds.length, 'library skill')}</span>
                    )}
                    {tpl.routines.length > 0 && <span>· {countLabel(tpl.routines.length, 'routine')}</span>}
                    {tpl.mcpServers.length > 0 && <span>· {countLabel(tpl.mcpServers.length, 'MCP server')}</span>}
                  </div>
                </div>

                <div className="og-tpl-card__actions">
                  <div className="og-tpl-card__toggle">
                    <span className="og-hint">All bots</span>
                    <Toggle
                      checked={tpl.assignToAllBots}
                      disabled={busyId === tpl.id}
                      label={`Assign ${tpl.name} to all bots`}
                      testId={`bot-template-row-assign-all-${tpl.id}`}
                      onChange={(next) => void handleToggleAssignAll(tpl, next)}
                    />
                  </div>
                  <IconButton
                    icon={Pencil}
                    label={`Edit ${tpl.name}`}
                    disabled={busyId === tpl.id}
                    onClick={() => setEditorState({ open: true, editing: tpl })}
                    data-testid={`bot-template-row-edit-${tpl.id}`}
                  />
                  <IconButton
                    icon={Trash2}
                    label={`Delete ${tpl.name}`}
                    disabled={busyId === tpl.id}
                    onClick={() => void handleDelete(tpl)}
                    data-testid={`bot-template-row-delete-${tpl.id}`}
                  />
                </div>
              </div>
            )
          })}
        </div>
      )}

      {editorState.open && (
        <BotTemplateEditorDialog
          editing={editorState.editing}
          models={models}
          defaultModel={defaultModel}
          cliHarnesses={cliHarnesses}
          managedSkills={managedSkills}
          mcpServers={mcpServers}
          onClose={() => setEditorState({ open: false, editing: null })}
          onSaved={(saved) => {
            setEditorState({ open: false, editing: null })
            toast(
              'success',
              editorState.editing ? `Updated bot template "${saved.name}"` : `Created bot template "${saved.name}"`,
            )
            void refresh()
          }}
        />
      )}
    </div>
  )
}
