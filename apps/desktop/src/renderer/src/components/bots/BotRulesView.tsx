/**
 * Per-bot saved rules management panel inside the Bots pane.
 * Lists saved rules ordered most-recently-used / updated first with verbatim
 * text, a Show more/less collapse toggle, and per-rule menu removal with confirmation.
 */
import { useEffect, useState } from 'react'
import { ArrowLeft, Ellipsis, ScrollText, Trash2 } from 'lucide-react'
import type { BotRuleItem, BotSummary } from '@shared/bots'
import { useBots } from '@renderer/state/botStore'
import { openDropdown } from '@renderer/state/uiStore'
import { IconButton } from '@renderer/ui/Button'
import { EmptyState } from '@renderer/ui/Misc'
import { confirmDeleteRule } from './botDialogs'

const INITIAL_VISIBLE_RULES = 5
const EMPTY_RULES: BotRuleItem[] = []

export function BotRulesView({
  bot,
  onBack,
}: {
  bot: BotSummary
  onBack: () => void
}) {
  const rules = useBots((state) => state.rulesByBot[bot.id] ?? EMPTY_RULES)
  const loaded = useBots((state) => Boolean(state.rulesLoadedByBot[bot.id]))
  const [expanded, setExpanded] = useState(false)

  useEffect(() => {
    setExpanded(false)
    void useBots.getState().loadBotRules(bot.id)
  }, [bot.id])

  const hasOverflow = rules.length > INITIAL_VISIBLE_RULES
  const visibleRules = expanded || !hasOverflow ? rules : rules.slice(0, INITIAL_VISIBLE_RULES)
  const hiddenCount = Math.max(0, rules.length - INITIAL_VISIBLE_RULES)

  return (
    <div className="og-bots__rules-view" data-testid="bot-rules-view">
      <div className="og-bots__rules-header">
        <button
          type="button"
          className="og-bots__rules-back"
          data-testid="bot-rules-back"
          onClick={onBack}
        >
          <ArrowLeft className="og-btn__icon" aria-hidden />
          <span>Back to chat</span>
        </button>
        <div className="og-bots__rules-summary">
          <ScrollText className="og-btn__icon" aria-hidden />
          <span data-testid="bot-rules-count">
            {rules.length} {rules.length === 1 ? 'rule' : 'rules'}
          </span>
        </div>
      </div>

      <div className="og-bots__rules-body">
        {!loaded ? (
          <EmptyState title="Loading rules…" />
        ) : rules.length === 0 ? (
          <EmptyState title="No rules saved yet">
            Bots add rules during conversation with <code>add_rule</code>.
          </EmptyState>
        ) : (
          <>
            <ul className="og-bots__rules-list" data-testid="bot-rules-list">
              {visibleRules.map((rule) => (
                <li
                  key={rule.id}
                  className="og-bots__rule-item"
                  data-testid="bot-rule-item"
                  data-rule-id={rule.id}
                >
                  <ScrollText className="og-bots__rule-icon" aria-hidden />
                  <div className="og-bots__rule-content selectable" data-testid="bot-rule-content">
                    {rule.content}
                  </div>
                  <IconButton
                    icon={Ellipsis}
                    label="Rule actions"
                    tip="Rule actions"
                    size="sm"
                    data-testid="bot-rule-menu"
                    onClick={(event) => {
                      openDropdown(event.currentTarget, [
                        {
                          label: 'Remove',
                          icon: <Trash2 />,
                          danger: true,
                          onSelect: () => void confirmDeleteRule(bot.id, rule),
                        },
                      ])
                    }}
                  />
                </li>
              ))}
            </ul>
            {hasOverflow && (
              <button
                type="button"
                className="og-bots__rules-toggle-more"
                data-testid="bot-rules-show-more"
                aria-expanded={expanded}
                onClick={() => setExpanded((prev) => !prev)}
              >
                {expanded ? 'Show less' : `Show more (${hiddenCount} more)`}
              </button>
            )}
          </>
        )}
      </div>
    </div>
  )
}
