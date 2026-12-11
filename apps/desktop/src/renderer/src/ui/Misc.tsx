import type { ReactNode } from 'react'
import type { LucideIcon } from 'lucide-react'
import { cx } from '@renderer/util/cx'

export function Spinner({ className }: { className?: string }) {
  return <span className={cx('og-spinner', className)} role="status" aria-label="Loading" />
}

type Tone = 'info' | 'warning' | 'danger'

/** A full-width callout strip, e.g. for an operation in progress. */
export function Banner({
  tone = 'info',
  icon: Icon,
  actions,
  testId,
  children,
  className,
}: {
  tone?: Tone
  icon?: LucideIcon
  actions?: ReactNode
  /** Id for automated tests. */
  testId?: string
  children: ReactNode
  className?: string
}) {
  return (
    <div
      className={cx('og-banner', `og-banner--${tone}`, className)}
      role={tone === 'danger' ? 'alert' : undefined}
      data-testid={testId}
    >
      {Icon && <Icon className="og-btn__icon" aria-hidden />}
      <div className="og-banner__text">{children}</div>
      {actions}
    </div>
  )
}

/** A friendly message for when there is nothing to show. */
export function EmptyState({
  icon: Icon,
  title,
  actions,
  children,
  className,
}: {
  icon?: LucideIcon
  title: string
  actions?: ReactNode
  children?: ReactNode
  className?: string
}) {
  return (
    <div className={cx('og-empty', className)}>
      {Icon && <Icon className="og-empty__icon" aria-hidden />}
      <div className="og-empty__title">{title}</div>
      {children && <div>{children}</div>}
      {actions && (
        <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap', justifyContent: 'center' }}>{actions}</div>
      )}
    </div>
  )
}

/** A keyboard key as shown in menus and hints. */
export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="og-kbd">{children}</kbd>
}

/** A compact toggle between a few options. */
export function SegmentedControl<T extends string>({
  value,
  onChange,
  options,
  label,
  className,
}: {
  value: T
  onChange: (value: T) => void
  /** `dot` marks an option that wants attention, as a tab with news does. */
  options: { value: T; label?: string; icon?: LucideIcon; tip?: string; dot?: boolean; disabled?: boolean }[]
  label: string
  className?: string
}) {
  return (
    <div className={cx('og-segmented', className)} role="radiogroup" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={value === option.value}
          aria-label={option.label ?? option.tip}
          data-tip={option.tip}
          disabled={option.disabled}
          className={cx('og-segmented__item', value === option.value && 'og-segmented__item--active')}
          onClick={() => onChange(option.value)}
        >
          {option.icon && <option.icon className="og-btn__icon" aria-hidden />}
          {option.label}
          {option.dot && <span className="og-segmented__dot" data-testid="segment-dot" aria-hidden />}
        </button>
      ))}
    </div>
  )
}

/**
 * Format a shortcut such as `Mod+Shift+P` for the platform:
 * `⌘⇧P` on macOS, `Ctrl+Shift+P` elsewhere.
 */
export function shortcutLabel(combo: string, platform: string): string {
  const mac = platform === 'darwin'
  const parts = combo.split('+').map((part) => {
    if (part === 'Mod') return mac ? '⌘' : 'Ctrl'
    if (part === 'Shift') return mac ? '⇧' : 'Shift'
    if (part === 'Alt') return mac ? '⌥' : 'Alt'
    if (part === 'Ctrl') return mac ? '⌃' : 'Ctrl'
    return part
  })
  return parts.join(mac ? '' : '+')
}
