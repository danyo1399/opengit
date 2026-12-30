/**
 * Tri-state CLI Agent Templates assignment section rendered inside owner
 * New bot / Edit bot / Edit sub-bot dialogs (FR-2, FR-11, Addendum).
 *
 * Each profile template supports:
 * - Inherit: assigned when template's "Assign to all bots" is on, else unassigned.
 * - Include: explicitly assigned to this bot.
 * - Exclude: explicitly unassigned from this bot even when "Assign to all bots" is on.
 */
import {
  evaluateEffectiveTemplateAssignment,
  type BotCliAgentTemplateAssignmentItem,
  type CliAgentTemplateBotAssignmentState,
} from '@shared/cliAgentTemplates'
import { Select } from '@renderer/ui/Field'

export function BotCliAgentTemplatesSection({
  items,
  overrides,
  onChange,
}: {
  items: readonly BotCliAgentTemplateAssignmentItem[]
  overrides: Readonly<Record<string, CliAgentTemplateBotAssignmentState>>
  onChange: (templateId: string, mode: CliAgentTemplateBotAssignmentState) => void
}) {
  return (
    <div className="og-field og-bot-templates-section" data-testid="bot-cli-agent-templates-section">
      <div className="og-field__label">CLI Agent Templates</div>
      {items.length === 0 ? (
        <div className="og-hint" data-testid="bot-cli-agent-templates-empty">
          No CLI Agent Templates configured yet. Create templates in Preferences › CLI Agent Templates before assigning
          them to bots.
        </div>
      ) : (
        <div className="og-bot-templates-list">
          {items.map((item) => {
            const mode: CliAgentTemplateBotAssignmentState = overrides[item.templateId] ?? item.mode ?? 'inherit'
            const { effectiveAssigned, assignedViaGlobal } = evaluateEffectiveTemplateAssignment(
              item.assignToAllBots,
              mode,
            )
            const inheritLabel = item.assignToAllBots
              ? 'Inherit (assigned via all bots)'
              : 'Inherit (not assigned)'
            return (
              <div
                key={item.templateId}
                className="og-bot-templates-row"
                data-testid={`bot-template-row-${item.templateId}`}
              >
                <div className="og-bot-templates-row__info">
                  <div className="og-bot-templates-row__title">
                    <span className="og-bot-templates-row__name">{item.name}</span>
                    <span className="og-bot-templates-row__badge">
                      {item.harnessName} · {item.model}
                    </span>
                    {!item.harnessAvailable && (
                      <span className="og-bot-templates-row__badge og-bot-templates-row__badge--warn">
                        Not installed
                      </span>
                    )}
                    <span
                      className={
                        effectiveAssigned
                          ? 'og-bot-templates-row__status og-bot-templates-row__status--on'
                          : 'og-bot-templates-row__status og-bot-templates-row__status--off'
                      }
                      data-testid={`bot-template-effective-${item.templateId}`}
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
                    aria-label={`Assignment for ${item.name}`}
                    value={mode}
                    onChange={(e) => onChange(item.templateId, e.target.value as CliAgentTemplateBotAssignmentState)}
                    options={[
                      { value: 'inherit', label: inheritLabel },
                      { value: 'include', label: 'Include' },
                      { value: 'exclude', label: 'Exclude' },
                    ]}
                    data-testid={`bot-template-override-${item.templateId}`}
                  />
                </div>
              </div>
            )
          })}
        </div>
      )}
      <div className="og-hint">
        Bots can only discover and launch managed CLI agents from their effectively assigned templates.
      </div>
    </div>
  )
}
