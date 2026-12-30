/**
 * Bot Templates UI sections rendered inside owner New bot / Edit bot / Edit sub-bot dialogs (FR-2, FR-7, Addendum):
 * - `BotTemplatesAssignmentSection`: tri-state Inherit / Include / Exclude overrides per profile Bot Template.
 * - `BotTemplateProvenanceCard`: read-only provenance display for bots created from a template.
 * - `BotTemplatePrefillPicker`: optional template prefill preset selector for owner New bot dialog.
 */
import {
  evaluateEffectiveBotTemplateAssignment,
  type BotTemplateAssignmentItem,
  type BotTemplateBotAssignmentState,
  type BotTemplateProvenance,
  type BotTemplateSummary,
} from '@shared/botTemplates'
import { Select } from '@renderer/ui/Field'
import { countLabel } from '@renderer/util/format'

export function BotTemplatePrefillPicker({
  templates,
  selectedTemplateId,
  onSelect,
}: {
  templates: readonly BotTemplateSummary[]
  selectedTemplateId: string
  onSelect: (templateId: string) => void
}) {
  if (templates.length === 0) return null
  const selected = templates.find((t) => t.id === selectedTemplateId) ?? null
  const seededParts: string[] = []
  if (selected) {
    if (selected.instructions) seededParts.push('instructions')
    if (selected.rules.length > 0) seededParts.push(countLabel(selected.rules.length, 'rule'))
    if (selected.localSkills.length > 0) seededParts.push(countLabel(selected.localSkills.length, 'local skill'))
    if (selected.librarySkillIds.length > 0) seededParts.push(countLabel(selected.librarySkillIds.length, 'library skill'))
    if (selected.routines.length > 0) seededParts.push(countLabel(selected.routines.length, 'cron routine'))
    if (selected.mcpServers.length > 0) seededParts.push(countLabel(selected.mcpServers.length, 'MCP server'))
  }
  return (
    <div className="og-field og-bot-templates-prefill" data-testid="bot-template-prefill-section">
      <Select
        label="Start from template (optional prefill)"
        value={selectedTemplateId}
        onChange={(e) => onSelect(e.target.value)}
        options={[
          { value: '', label: 'Blank (no template)' },
          ...templates.map((t) => ({
            value: t.id,
            label: `${t.name} (${t.backend === 'cli-agent' ? `CLI · ${t.cliModel ?? 'default'}` : t.model ? `${t.model.provider}/${t.model.id}` : 'Pi'})`,
          })),
        ]}
        data-testid="bot-template-prefill-select"
      />
      {selected ? (
        <div className="og-hint" data-testid="bot-template-prefill-summary">
          Prefilled from <strong>{selected.name}</strong> (rev {selected.currentRevision})
          {seededParts.length > 0 ? ` — will seed ${seededParts.join(', ')}` : ''}. You can freely edit any field before
          creating.
        </div>
      ) : (
        <div className="og-hint">
          Optional preset only. Selecting a template pre-populates backend, model, instructions, MCP, skills, rules, and
          cron routines.
        </div>
      )}
    </div>
  )
}

export function BotTemplateProvenanceCard({
  provenance,
}: {
  provenance: BotTemplateProvenance | null | undefined
}) {
  if (!provenance) return null
  const createdDate = provenance.templateInstantiatedAt
    ? new Date(provenance.templateInstantiatedAt).toLocaleString()
    : null
  return (
    <div className="og-bot-provenance-card" data-testid="bot-template-provenance">
      <div className="og-bot-provenance-card__title">Created from Bot Template (read-only)</div>
      <div className="og-bot-provenance-card__meta">
        <span>
          <strong>{provenance.templateName}</strong> ({provenance.templateId}) · rev {provenance.templateRevision}
        </span>
        {createdDate && <span className="og-hint">Instantiated {createdDate}</span>}
      </div>
      <div className="og-hint">
        Bot templates are creation presets only; edits to this bot never affect the template and template edits never
        modify this bot.
      </div>
    </div>
  )
}

export function BotTemplatesAssignmentSection({
  items,
  overrides,
  onChange,
}: {
  items: readonly BotTemplateAssignmentItem[]
  overrides: Readonly<Record<string, BotTemplateBotAssignmentState>>
  onChange: (templateId: string, mode: BotTemplateBotAssignmentState) => void
}) {
  return (
    <div className="og-field og-bot-templates-section" data-testid="bot-templates-assignment-section">
      <div className="og-field__label">Assigned Bot Templates (sub-bot creation)</div>
      {items.length === 0 ? (
        <div className="og-hint" data-testid="bot-templates-assignment-empty">
          No Bot Templates configured yet. Create templates in Preferences › Bot Templates before assigning them to bots.
        </div>
      ) : (
        <div className="og-bot-templates-list">
          {items.map((item) => {
            const mode: BotTemplateBotAssignmentState = overrides[item.templateId] ?? item.mode ?? 'inherit'
            const { effectiveAssigned, assignedViaGlobal } = evaluateEffectiveBotTemplateAssignment(
              item.assignToAllBots,
              mode,
            )
            const inheritLabel = item.assignToAllBots
              ? 'Inherit (assigned via all bots)'
              : 'Inherit (not assigned)'
            const modelBadge =
              item.backend === 'cli-agent'
                ? `CLI · ${item.cliModel ?? 'default'}`
                : item.model
                  ? `Pi · ${item.model.provider}/${item.model.id}`
                  : 'Pi'
            return (
              <div
                key={item.templateId}
                className="og-bot-templates-row"
                data-testid={`bot-creation-template-row-${item.templateId}`}
              >
                <div className="og-bot-templates-row__info">
                  <div className="og-bot-templates-row__title">
                    <span className="og-bot-templates-row__name">{item.name}</span>
                    <span className="og-bot-templates-row__badge">{modelBadge}</span>
                    <span
                      className={
                        effectiveAssigned
                          ? 'og-bot-templates-row__status og-bot-templates-row__status--on'
                          : 'og-bot-templates-row__status og-bot-templates-row__status--off'
                      }
                      data-testid={`bot-creation-template-effective-${item.templateId}`}
                    >
                      {effectiveAssigned
                        ? assignedViaGlobal
                          ? 'Assigned (all bots)'
                          : 'Assigned (included)'
                        : mode === 'exclude'
                          ? 'Excluded'
                          : 'Not assigned'}
                    </span>
                  </div>
                  {item.about && <div className="og-hint">{item.about}</div>}
                </div>

                <div className="og-bot-templates-row__control">
                  <Select
                    aria-label={`Bot template assignment for ${item.name}`}
                    value={mode}
                    onChange={(e) => onChange(item.templateId, e.target.value as BotTemplateBotAssignmentState)}
                    options={[
                      { value: 'inherit', label: inheritLabel },
                      { value: 'include', label: 'Include' },
                      { value: 'exclude', label: 'Exclude' },
                    ]}
                    data-testid={`bot-creation-template-override-${item.templateId}`}
                  />
                </div>
              </div>
            )
          })}
        </div>
      )}
      <div className="og-hint">
        Top-level bots can only create direct sub-bots from their effectively assigned Bot Templates.
      </div>
    </div>
  )
}
