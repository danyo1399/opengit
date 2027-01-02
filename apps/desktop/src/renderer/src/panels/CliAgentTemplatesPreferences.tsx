/**
 * Profile-scoped CLI Agent Templates management in Preferences › CLI Agent Templates (FR-1, FR-9, FR-11).
 *
 * Owner-only CRUD for named CLI agent templates, per-harness capability gating,
 * profile-wide "Assign to all bots" toggle with effective-bot count/exclusion summaries,
 * managed Skill Library multi-select, strict profile MCP server multi-select,
 * inline validation, and explicit unassign-before-delete confirmation flow.
 */
import { useCallback, useEffect, useId, useMemo, useState } from 'react'
import { Pencil, Plus, Trash2, TriangleAlert, X } from 'lucide-react'
import { AGENTS, findAgentById } from '@shared/agents'
import {
  MAX_CLI_AGENT_TEMPLATE_SYSTEM_PROMPT_BYTES,
  checkMcpServerTemplateCompatibility,
  utf8ByteLength,
  validateCliAgentTemplateInput,
  type CliAgentTemplateSummary,
  type SaveCliAgentTemplateInput,
} from '@shared/cliAgentTemplates'
import type { McpServerRecord } from '@shared/mcp'
import type { ProfileSkillSummary } from '@shared/skillLibrary'
import type { AgentInfo } from '@shared/types'
import { api, errorMessage, useAppEvent } from '@renderer/api/client'
import { useMcp } from '@renderer/state/mcpStore'
import { toast } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { Checkbox, Select, TextArea, TextField, Toggle } from '@renderer/ui/Field'
import { confirm } from '@renderer/ui/confirm'
import { cx } from '@renderer/util/cx'
import { countLabel } from '@renderer/util/format'

interface TemplateEditorDraft {
  name: string
  about: string
  harnessId: string
  model: string
  reasoningEffort: string
  systemPromptAddition: string
  skillIds: number[]
  mcpServerNames: string[]
  assignToAllBots: boolean
}

function emptyDraft(agents: readonly AgentInfo[]): TemplateEditorDraft {
  const firstAvailable = agents.find((a) => a.available && findAgentById(a.id))
  const defaultHarness = firstAvailable?.id ?? AGENTS[0]!.id
  return {
    name: '',
    about: '',
    harnessId: defaultHarness,
    model: '',
    reasoningEffort: '',
    systemPromptAddition: '',
    skillIds: [],
    mcpServerNames: [],
    assignToAllBots: false,
  }
}

function draftFromTemplate(tpl: CliAgentTemplateSummary): TemplateEditorDraft {
  return {
    name: tpl.name,
    about: tpl.about,
    harnessId: tpl.harnessId,
    model: tpl.model,
    reasoningEffort: tpl.reasoningEffort ?? '',
    systemPromptAddition: tpl.systemPromptAddition ?? '',
    skillIds: [...tpl.skillIds],
    mcpServerNames: [...tpl.mcpServerNames],
    assignToAllBots: tpl.assignToAllBots,
  }
}

export function TemplateEditorDialog({
  editing,
  agents,
  managedSkills,
  mcpServers,
  onClose,
  onSaved,
}: {
  editing: CliAgentTemplateSummary | null
  agents: readonly AgentInfo[]
  managedSkills: readonly ProfileSkillSummary[]
  mcpServers: readonly McpServerRecord[]
  onClose: () => void
  onSaved: (saved: CliAgentTemplateSummary) => void
}) {
  const titleId = useId()
  const [draft, setDraft] = useState<TemplateEditorDraft>(() =>
    editing ? draftFromTemplate(editing) : emptyDraft(agents),
  )
  const [busy, setBusy] = useState(false)
  const [submitError, setSubmitError] = useState('')
  const [touched, setTouched] = useState(false)

  const availableById = useMemo(
    () => new Map(agents.map((a) => [a.id, a.available])),
    [agents],
  )
  const selectedAgent = useMemo(() => findAgentById(draft.harnessId) ?? null, [draft.harnessId])
  const caps = selectedAgent?.templateCapabilities ?? null
  const harnessAvailable = availableById.get(draft.harnessId) ?? false

  const inputPayload: SaveCliAgentTemplateInput = useMemo(
    () => ({
      name: draft.name,
      about: draft.about,
      harnessId: draft.harnessId,
      model: draft.model,
      reasoningEffort: draft.reasoningEffort.trim() || null,
      systemPromptAddition: draft.systemPromptAddition || null,
      skillIds: draft.skillIds,
      mcpServerNames: draft.mcpServerNames,
      assignToAllBots: draft.assignToAllBots,
    }),
    [draft],
  )

  const validation = useMemo(() => validateCliAgentTemplateInput(inputPayload), [inputPayload])
  const fieldErrors = validation.ok ? {} : validation.fieldErrors
  const promptBytes = useMemo(() => utf8ByteLength(draft.systemPromptAddition), [draft.systemPromptAddition])

  const staleSkillIds = useMemo(() => {
    const existingIds = new Set(managedSkills.map((s) => s.id))
    return draft.skillIds.filter((id) => !existingIds.has(id))
  }, [draft.skillIds, managedSkills])

  const staleMcpServerNames = useMemo(() => {
    const existingNames = new Set(mcpServers.map((s) => s.name))
    return draft.mcpServerNames.filter((name) => !existingNames.has(name))
  }, [draft.mcpServerNames, mcpServers])

  const staleSkillError = useMemo(() => {
    if (!caps?.skills.supported || staleSkillIds.length === 0) return undefined
    return `This template references ${staleSkillIds.length} deleted Skill Library skill${
      staleSkillIds.length === 1 ? '' : 's'
    } (${staleSkillIds.map((id) => `#${id}`).join(', ')}). Remove missing skill references before saving.`
  }, [caps, staleSkillIds])

  const mcpCompatError = useMemo(() => {
    if (!caps?.mcp.supported || draft.mcpServerNames.length === 0) return undefined
    const byName = new Map(mcpServers.map((s) => [s.name, s]))
    for (const name of draft.mcpServerNames) {
      const server = byName.get(name)
      if (!server) return `MCP server "${name}" was not found in Preferences › MCP. Remove missing MCP references before saving.`
      const compat = checkMcpServerTemplateCompatibility(server.name, server.config, draft.harnessId)
      if (!compat.ok) return compat.reason
    }
    return undefined
  }, [caps, draft.harnessId, draft.mcpServerNames, mcpServers])

  const toggleSkill = (skillId: number, checked: boolean) => {
    setDraft((prev) => {
      const exists = prev.skillIds.includes(skillId)
      if (checked && !exists) return { ...prev, skillIds: [...prev.skillIds, skillId] }
      if (!checked && exists) return { ...prev, skillIds: prev.skillIds.filter((id) => id !== skillId) }
      return prev
    })
  }

  const toggleMcp = (serverName: string, checked: boolean) => {
    setDraft((prev) => {
      const exists = prev.mcpServerNames.includes(serverName)
      if (checked && !exists) return { ...prev, mcpServerNames: [...prev.mcpServerNames, serverName] }
      if (!checked && exists) return { ...prev, mcpServerNames: prev.mcpServerNames.filter((n) => n !== serverName) }
      return prev
    })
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
    if (mcpCompatError) {
      setSubmitError(mcpCompatError)
      return
    }
    setBusy(true)
    try {
      const saved = editing
        ? await api.cliAgentTemplates.update(editing.id, inputPayload)
        : await api.cliAgentTemplates.create(inputPayload)
      onSaved(saved)
    } catch (cause) {
      setSubmitError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const effortUnsupportedWithValue = Boolean(caps && !caps.reasoningEffort.supported && draft.reasoningEffort.trim())
  const promptUnsupportedWithValue = Boolean(
    caps && !caps.systemPromptAddition.supported && draft.systemPromptAddition.trim(),
  )
  const skillsUnsupportedWithValue = Boolean(caps && !caps.skills.supported && draft.skillIds.length > 0)
  const mcpUnsupportedWithValue = Boolean(
    caps && (!caps.mcp.supported || !caps.mcp.strictIsolation) && draft.mcpServerNames.length > 0,
  )

  const canSave = validation.ok && !staleSkillError && !mcpCompatError && !busy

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
        data-testid="cli-agent-template-editor"
      >
        <div className="og-dialog__head">
          <h2 id={titleId} className="og-dialog__title">
            {editing ? `Edit template "${editing.name}"` : 'New CLI Agent Template'}
          </h2>
          <IconButton icon={X} label="Close" onClick={onClose} disabled={busy} />
        </div>

        <div className="og-dialog__body og-tpl-editor__body">
          <div className="og-tpl-editor__grid">
            <TextField
              label="Template name"
              value={draft.name}
              onChange={(e) => setDraft((prev) => ({ ...prev, name: e.target.value }))}
              placeholder="e.g. Local Reviewer, Claude Coding"
              error={touched ? fieldErrors.name : undefined}
              autoFocus
              data-testid="template-name-input"
            />

            <div className="og-tpl-field-block">
              <Select
                label="CLI harness"
                value={draft.harnessId}
                onChange={(e) => setDraft((prev) => ({ ...prev, harnessId: e.target.value }))}
                options={AGENTS.map((agent) => {
                  const avail = availableById.get(agent.id)
                  return {
                    value: agent.id,
                    label: avail ? agent.name : `${agent.name} (not installed)`,
                  }
                })}
                data-testid="template-harness-select"
              />
              {touched && fieldErrors.harnessId && (
                <div className="og-field__error" role="alert">
                  {fieldErrors.harnessId}
                </div>
              )}
            </div>
          </div>

          {!harnessAvailable && selectedAgent && (
            <div className="og-tpl-callout og-tpl-callout--warn" data-testid="template-harness-unavailable-warning">
              <TriangleAlert className="og-tpl-callout__icon" aria-hidden />
              <span>
                <strong>{selectedAgent.name}</strong> is not currently installed on PATH. You can still save this
                template, but launches and resumes will fail preflight until {selectedAgent.name} is installed.
              </span>
            </div>
          )}

          {caps && (
            <div className="og-tpl-caps" data-testid="template-harness-capabilities">
              <span className={cx('og-tpl-cap-pill', caps.reasoningEffort.supported ? 'og-tpl-cap-pill--on' : 'og-tpl-cap-pill--off')}>
                Reasoning effort: {caps.reasoningEffort.supported ? 'Supported' : 'Unsupported'}
              </span>
              <span className={cx('og-tpl-cap-pill', caps.systemPromptAddition.supported ? 'og-tpl-cap-pill--on' : 'og-tpl-cap-pill--off')}>
                System prompt append: {caps.systemPromptAddition.supported ? 'Supported' : 'Unsupported'}
              </span>
              <span className={cx('og-tpl-cap-pill', caps.skills.supported ? 'og-tpl-cap-pill--on' : 'og-tpl-cap-pill--off')}>
                Managed skills: {caps.skills.supported ? 'Supported' : 'Unsupported'}
              </span>
              <span className={cx('og-tpl-cap-pill', caps.mcp.supported && caps.mcp.strictIsolation ? 'og-tpl-cap-pill--on' : 'og-tpl-cap-pill--off')}>
                Strict MCP: {caps.mcp.supported && caps.mcp.strictIsolation ? 'Supported' : 'Unsupported'}
              </span>
            </div>
          )}

          <TextArea
            label="Guidance for bots (about)"
            value={draft.about}
            onChange={(e) => setDraft((prev) => ({ ...prev, about: e.target.value }))}
            rows={2}
            placeholder="Explain when bots should choose this template (e.g. local-only code review, deep refactoring)…"
            hint="Shown to assigned bots in list_cli_agent_templates to help them select the right template."
            error={touched ? fieldErrors.about : undefined}
            data-testid="template-about-input"
          />

          <div className="og-tpl-editor__grid">
            <TextField
              label="Model (required)"
              value={draft.model}
              onChange={(e) => setDraft((prev) => ({ ...prev, model: e.target.value }))}
              placeholder={selectedAgent?.modelPlaceholder ?? 'Enter model identifier'}
              hint="Always passed to the harness on launch and resume, overriding per-harness default model Preferences."
              error={touched ? fieldErrors.model : undefined}
              data-testid="template-model-input"
            />

            <div className="og-tpl-field-block">
              {caps?.reasoningEffort.mechanism === 'model-suffix' ? (
                <>
                  <TextField
                    label="Reasoning effort (optional)"
                    mono
                    value={draft.reasoningEffort}
                    onChange={(e) => setDraft((prev) => ({ ...prev, reasoningEffort: e.target.value }))}
                    placeholder="e.g. high, xhigh, or custom variant"
                    suggestions={caps.reasoningEffort.suggestions}
                    data-testid="template-effort-input"
                  />
                  <div className="og-hint">
                    Optional OpenCode #variant token. Leave blank for default (or to preserve #variant from Model); type default to clear.
                  </div>
                </>
              ) : (
                <>
                  <Select
                    label="Reasoning effort (optional)"
                    value={draft.reasoningEffort}
                    disabled={!caps?.reasoningEffort.supported}
                    onChange={(e) => setDraft((prev) => ({ ...prev, reasoningEffort: e.target.value }))}
                    options={[
                      { value: '', label: 'Default (harness default)' },
                      ...(caps?.reasoningEffort.values ?? []).map((val) => ({ value: val, label: val })),
                      ...(draft.reasoningEffort &&
                      !(caps?.reasoningEffort.values ?? []).includes(draft.reasoningEffort)
                        ? [{ value: draft.reasoningEffort, label: `${draft.reasoningEffort} (unsupported)` }]
                        : []),
                    ]}
                    data-testid="template-effort-select"
                  />
                  <div className="og-hint">
                    {caps?.reasoningEffort.supported
                      ? 'Leave blank to use the harness default.'
                      : caps?.reasoningEffort.reason}
                  </div>
                </>
              )}
              {fieldErrors.reasoningEffort && (
                <div className="og-field__error" role="alert">
                  {fieldErrors.reasoningEffort}
                </div>
              )}
              {effortUnsupportedWithValue && (
                <div className="og-tpl-inline-action">
                  <Button
                    size="sm"
                    onClick={() => setDraft((prev) => ({ ...prev, reasoningEffort: '' }))}
                    data-testid="template-clear-effort"
                  >
                    Clear unsupported effort
                  </Button>
                </div>
              )}
            </div>
          </div>

          <div className="og-tpl-switch-box">
            <div className="og-tpl-switch-box__copy">
              <div className="og-field__label">Assign to all bots</div>
              <div className="og-hint">
                Automatically assigns this template to every existing and newly created bot and sub-bot unless
                explicitly excluded in Edit bot.
              </div>
            </div>
            <Toggle
              checked={draft.assignToAllBots}
              onChange={(assignToAllBots) => setDraft((prev) => ({ ...prev, assignToAllBots }))}
              label="Assign to all bots"
              testId="template-assign-all-toggle"
            />
          </div>

          <div className="og-tpl-field-block">
            <TextArea
              label={`System prompt addition (optional · ${promptBytes.toLocaleString()} / ${MAX_CLI_AGENT_TEMPLATE_SYSTEM_PROMPT_BYTES.toLocaleString()} bytes)`}
              value={draft.systemPromptAddition}
              disabled={!caps?.systemPromptAddition.supported}
              onChange={(e) => setDraft((prev) => ({ ...prev, systemPromptAddition: e.target.value }))}
              rows={4}
              placeholder={
                caps?.systemPromptAddition.supported
                  ? 'Supplemental owner instructions appended to the harness built-in prompt via a private session file…'
                  : 'Unsupported for this harness.'
              }
              hint={
                caps?.systemPromptAddition.supported
                  ? 'Appended natively (never replaces the harness base prompt). Never disclosed to bots via discovery tools.'
                  : caps?.systemPromptAddition.reason
              }
              error={fieldErrors.systemPromptAddition}
              data-testid="template-system-prompt-input"
            />
            {promptUnsupportedWithValue && (
              <div className="og-tpl-inline-action">
                <Button
                  size="sm"
                  onClick={() => setDraft((prev) => ({ ...prev, systemPromptAddition: '' }))}
                  data-testid="template-clear-prompt"
                >
                  Clear unsupported prompt addition
                </Button>
              </div>
            )}
          </div>

          <div className="og-tpl-field-block" data-testid="template-skills-section">
            <div className="og-field__label">Managed Skill Library skills (optional)</div>
            {caps?.skills.supported ? (
              managedSkills.length === 0 && staleSkillIds.length === 0 ? (
                <div className="og-hint">No managed skills in the profile Skill Library yet.</div>
              ) : (
                <div className="og-tpl-checklist">
                  {managedSkills.map((skill) => (
                    <Checkbox
                      key={skill.id}
                      label={skill.name}
                      hint={skill.description || undefined}
                      checked={draft.skillIds.includes(skill.id)}
                      data-testid={`template-skill-${skill.id}`}
                      onChange={(checked) => toggleSkill(skill.id, checked)}
                    />
                  ))}
                  {staleSkillIds.map((skillId) => (
                    <Checkbox
                      key={`stale-${skillId}`}
                      label={`Missing Skill Library skill #${skillId} (deleted)`}
                      hint="This skill no longer exists in the profile Skill Library. Uncheck to remove it."
                      checked
                      data-testid={`template-stale-skill-${skillId}`}
                      onChange={(checked) => toggleSkill(skillId, checked)}
                    />
                  ))}
                </div>
              )
            ) : (
              <div className="og-hint">{caps?.skills.reason ?? 'Managed skills are not supported for this harness.'}</div>
            )}
            {(fieldErrors.skillIds || staleSkillError) && (
              <div className="og-field__error" role="alert">
                {fieldErrors.skillIds ?? staleSkillError}
              </div>
            )}
            {caps?.skills.supported && staleSkillIds.length > 0 && (
              <div className="og-tpl-inline-action">
                <Button
                  size="sm"
                  onClick={() =>
                    setDraft((prev) => ({
                      ...prev,
                      skillIds: prev.skillIds.filter((id) => !staleSkillIds.includes(id)),
                    }))
                  }
                  data-testid="template-clear-stale-skills"
                >
                  Remove missing skills ({staleSkillIds.length})
                </Button>
              </div>
            )}
            {skillsUnsupportedWithValue && (
              <div className="og-tpl-inline-action">
                <Button
                  size="sm"
                  onClick={() => setDraft((prev) => ({ ...prev, skillIds: [] }))}
                  data-testid="template-clear-skills"
                >
                  Clear unsupported skills ({draft.skillIds.length})
                </Button>
              </div>
            )}
          </div>

          <div className="og-tpl-field-block" data-testid="template-mcp-section">
            <div className="og-field__label">Profile MCP servers (optional, strict isolation)</div>
            {caps?.mcp.supported && caps.mcp.strictIsolation ? (
              mcpServers.length === 0 && staleMcpServerNames.length === 0 ? (
                <div className="og-hint">No profile MCP servers configured in Preferences › MCP.</div>
              ) : (
                <div className="og-tpl-checklist">
                  {mcpServers.map((server) => {
                    const compat = checkMcpServerTemplateCompatibility(server.name, server.config, draft.harnessId)
                    const checked = draft.mcpServerNames.includes(server.name)
                    const disabledChoice = !compat.ok && !checked
                    return (
                      <Checkbox
                        key={server.name}
                        label={compat.ok ? server.name : `${server.name} (incompatible)`}
                        hint={compat.ok ? server.config.description || undefined : compat.reason}
                        checked={checked}
                        disabled={disabledChoice}
                        data-testid={`template-mcp-${server.name}`}
                        onChange={(next) => toggleMcp(server.name, next)}
                      />
                    )
                  })}
                  {staleMcpServerNames.map((serverName) => (
                    <Checkbox
                      key={`stale-${serverName}`}
                      label={`${serverName} (missing)`}
                      hint="This MCP server no longer exists in Preferences › MCP. Uncheck to remove it."
                      checked
                      data-testid={`template-stale-mcp-${serverName}`}
                      onChange={(next) => toggleMcp(serverName, next)}
                    />
                  ))}
                </div>
              )
            ) : (
              <div className="og-hint">
                {caps?.mcp.reason ?? 'Strict per-session MCP configuration is not supported for this harness.'}
              </div>
            )}
            {(fieldErrors.mcpServerNames || mcpCompatError) && (
              <div className="og-field__error" role="alert">
                {fieldErrors.mcpServerNames ?? mcpCompatError}
              </div>
            )}
            {caps?.mcp.supported && caps.mcp.strictIsolation && staleMcpServerNames.length > 0 && (
              <div className="og-tpl-inline-action">
                <Button
                  size="sm"
                  onClick={() =>
                    setDraft((prev) => ({
                      ...prev,
                      mcpServerNames: prev.mcpServerNames.filter((name) => !staleMcpServerNames.includes(name)),
                    }))
                  }
                  data-testid="template-clear-stale-mcp"
                >
                  Remove missing MCP servers ({staleMcpServerNames.length})
                </Button>
              </div>
            )}
            {mcpUnsupportedWithValue && (
              <div className="og-tpl-inline-action">
                <Button
                  size="sm"
                  onClick={() => setDraft((prev) => ({ ...prev, mcpServerNames: [] }))}
                  data-testid="template-clear-mcp"
                >
                  Clear unsupported MCP servers ({draft.mcpServerNames.length})
                </Button>
              </div>
            )}
          </div>

          {submitError && (
            <div className="og-field__error" role="alert" data-testid="template-editor-error">
              {submitError}
            </div>
          )}
        </div>

        <div className="og-dialog__foot">
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant="primary"
            onClick={() => void handleSave()}
            disabled={!canSave && touched}
            data-testid="template-editor-save"
          >
            {busy ? 'Saving…' : editing ? 'Save changes' : 'Create template'}
          </Button>
        </div>
      </div>
    </div>
  )
}

export function CliAgentTemplatesPreferences() {
  const [templates, setTemplates] = useState<CliAgentTemplateSummary[]>([])
  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [managedSkills, setManagedSkills] = useState<ProfileSkillSummary[]>([])
  const mcpServers = useMcp((state) => state.servers)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [editorState, setEditorState] = useState<{ open: boolean; editing: CliAgentTemplateSummary | null }>({
    open: false,
    editing: null,
  })
  const [busyId, setBusyId] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      const [tplList, agentList, skillsRes] = await Promise.all([
        api.cliAgentTemplates.list(),
        api.app.listAgents().catch(() => [] as AgentInfo[]),
        api.bots.listSkillLibrary({ kind: 'managed' }).catch(() => ({ managed: [], external: [], sources: [] })),
        useMcp.getState().hydrate().catch(() => null),
      ])
      setTemplates(tplList)
      setAgents(agentList)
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

  useAppEvent('cli_agent_templates:changed', () => {
    void refresh()
  })

  const handleToggleAssignAll = async (tpl: CliAgentTemplateSummary, next: boolean) => {
    setBusyId(tpl.id)
    try {
      await api.cliAgentTemplates.update(tpl.id, {
        name: tpl.name,
        about: tpl.about,
        harnessId: tpl.harnessId,
        model: tpl.model,
        reasoningEffort: tpl.reasoningEffort,
        systemPromptAddition: tpl.systemPromptAddition,
        skillIds: tpl.skillIds,
        mcpServerNames: tpl.mcpServerNames,
        assignToAllBots: next,
      })
      toast(
        'info',
        next ? `"${tpl.name}" assigned to all bots` : `"${tpl.name}" no longer assigned to all bots`,
        next
          ? 'Existing and future bots inherit this template unless explicitly excluded.'
          : 'Bots without an explicit Include override lost access and any affected watches were cancelled.',
      )
      await refresh()
    } catch (cause) {
      toast('error', `Could not update "${tpl.name}"`, errorMessage(cause))
    } finally {
      setBusyId(null)
    }
  }

  const handleDelete = async (tpl: CliAgentTemplateSummary) => {
    setBusyId(tpl.id)
    try {
      const probe = await api.cliAgentTemplates.delete(tpl.id)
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
          description: `${botSummary} Unassigning will disable "Assign to all bots", remove per-bot assignments, immediately cancel active watches for sessions under this template, and delete the template while preserving historical session snapshots.`,
          confirmLabel: 'Unassign and delete',
          danger: true,
        })
        if (!confirmed) return
        const deleted = await api.cliAgentTemplates.delete(tpl.id, { unassignFirst: true })
        if (deleted.deleted) {
          toast('success', `Deleted template "${tpl.name}"`)
          await refresh()
        }
        return
      }

      if (probe.deleted) {
        toast('success', `Deleted template "${tpl.name}"`)
        await refresh()
      }
    } catch (cause) {
      toast('error', `Could not delete "${tpl.name}"`, errorMessage(cause))
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="og-pref__page" data-testid="preferences-cli-agent-templates">
      <div className="og-tpl-header">
        <div>
          <h1>CLI Agent Templates</h1>
          <p className="og-muted">
            Define named CLI agent configurations and assign them to bots as their only allowed managed CLI agent
            launch targets. Human desktop launches in Start Agent Session remain unrestricted.
          </p>
        </div>
        <Button
          variant="primary"
          icon={Plus}
          onClick={() => setEditorState({ open: true, editing: null })}
          data-testid="cli-agent-template-new"
        >
          New template
        </Button>
      </div>

      {loadError && (
        <div className="og-tpl-callout og-tpl-callout--warn" role="alert" data-testid="cli-agent-templates-error">
          <TriangleAlert className="og-tpl-callout__icon" aria-hidden />
          <span>{loadError}</span>
        </div>
      )}

      {loading ? (
        <div className="og-muted">Loading templates…</div>
      ) : templates.length === 0 ? (
        <div className="og-tpl-empty" data-testid="cli-agent-templates-empty">
          <p>No CLI Agent Templates configured for this profile yet.</p>
          <p className="og-hint">
            Bots cannot launch managed CLI agents until at least one template is created and assigned (either per bot
            in Edit bot or globally via &ldquo;Assign to all bots&rdquo;).
          </p>
        </div>
      ) : (
        <div className="og-tpl-list" data-testid="cli-agent-templates-list">
          {templates.map((tpl) => {
            const summaryParts = [
              tpl.assignToAllBots ? 'All bots' : 'Explicit only',
              `${countLabel(tpl.effectiveBotCount, 'effective bot')}`,
              ...(tpl.explicitExcludeCount > 0 ? [`${tpl.explicitExcludeCount} excluded`] : []),
            ]
            return (
              <div key={tpl.id} className="og-tpl-card" data-testid={`cli-agent-template-row-${tpl.id}`}>
                <div className="og-tpl-card__main">
                  <div className="og-tpl-card__title-row">
                    <span className="og-tpl-card__name" data-testid="cli-agent-template-name">
                      {tpl.name}
                    </span>
                    <span className="og-tpl-badge">{tpl.harnessName}</span>
                    {!tpl.harnessAvailable && (
                      <span className="og-tpl-badge og-tpl-badge--warn" data-testid="cli-agent-template-unavailable">
                        Not installed
                      </span>
                    )}
                    <span className="og-tpl-badge mono">{tpl.model}</span>
                    {tpl.reasoningEffort && <span className="og-tpl-badge">effort: {tpl.reasoningEffort}</span>}
                    <span className="og-tpl-badge">rev {tpl.currentRevision}</span>
                  </div>
                  {tpl.about && <div className="og-tpl-card__about">{tpl.about}</div>}
                  <div className="og-tpl-card__meta">
                    <span>{summaryParts.join(' · ')}</span>
                    {tpl.systemPromptBytes > 0 && <span>· Prompt ({tpl.systemPromptBytes.toLocaleString()} B)</span>}
                    {tpl.skillIds.length > 0 && <span>· {countLabel(tpl.skillIds.length, 'skill')}</span>}
                    {tpl.mcpServerNames.length > 0 && <span>· {countLabel(tpl.mcpServerNames.length, 'MCP server')}</span>}
                  </div>
                </div>

                <div className="og-tpl-card__actions">
                  <div className="og-tpl-card__toggle">
                    <span className="og-hint">All bots</span>
                    <Toggle
                      checked={tpl.assignToAllBots}
                      disabled={busyId === tpl.id}
                      label={`Assign ${tpl.name} to all bots`}
                      testId={`template-row-assign-all-${tpl.id}`}
                      onChange={(next) => void handleToggleAssignAll(tpl, next)}
                    />
                  </div>
                  <IconButton
                    icon={Pencil}
                    label={`Edit ${tpl.name}`}
                    disabled={busyId === tpl.id}
                    onClick={() => setEditorState({ open: true, editing: tpl })}
                    data-testid={`template-row-edit-${tpl.id}`}
                  />
                  <IconButton
                    icon={Trash2}
                    label={`Delete ${tpl.name}`}
                    disabled={busyId === tpl.id}
                    onClick={() => void handleDelete(tpl)}
                    data-testid={`template-row-delete-${tpl.id}`}
                  />
                </div>
              </div>
            )
          })}
        </div>
      )}

      {editorState.open && (
        <TemplateEditorDialog
          editing={editorState.editing}
          agents={agents}
          managedSkills={managedSkills}
          mcpServers={mcpServers}
          onClose={() => setEditorState({ open: false, editing: null })}
          onSaved={(saved) => {
            setEditorState({ open: false, editing: null })
            toast('success', editorState.editing ? `Updated template "${saved.name}"` : `Created template "${saved.name}"`)
            void refresh()
          }}
        />
      )}
    </div>
  )
}
