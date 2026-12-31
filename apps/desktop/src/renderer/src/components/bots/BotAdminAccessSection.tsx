/**
 * Owner-only Admin access toggle and high-trust warning rendered inside
 * the Desktop "Edit bot" and "Edit team member" dialogs.
 * Zero inline styles (strict CSP compliance).
 */
import { ShieldAlert, ShieldCheck } from 'lucide-react'

export interface BotAdminAccessSectionProps {
  checked: boolean
  isSubBot?: boolean
  onChange: (next: boolean) => void
}

export function BotAdminAccessSection({ checked, isSubBot = false, onChange }: BotAdminAccessSectionProps) {
  return (
    <section className="og-bot-admin-section" data-testid="bot-admin-access-section">
      <div className="og-bot-admin-section__head">
        <span className="og-bot-admin-section__label">
          <ShieldCheck className="og-bot-admin-section__icon" aria-hidden />
          <span>Admin access</span>
        </span>
      </div>
      <label className="og-bot-admin-section__toggle">
        <input
          type="checkbox"
          checked={checked}
          data-testid="bot-admin-access-toggle"
          aria-describedby="og-bot-admin-access-warning"
          onChange={(event) => onChange(event.target.checked)}
        />
        <span>Grant Admin access to this {isSubBot ? 'team member' : 'bot'}</span>
      </label>
      <div
        id="og-bot-admin-access-warning"
        className="og-bot-admin-section__warning"
        role="note"
        data-testid="bot-admin-access-warning"
      >
        <ShieldAlert className="og-bot-admin-section__warning-icon" aria-hidden />
        <p className="og-bot-admin-section__warning-text">
          <strong>High-trust permission:</strong> Admin bots act on your behalf and can manage profile configuration —
          Bot templates, CLI Agent templates, text-only managed Skill Library skills, and profile MCP servers
          (including <strong>stdio MCP server commands</strong> that run local programs). Admin access is never
          inherited by sub-bots, and only you can grant or revoke it here.
        </p>
      </div>
    </section>
  )
}
