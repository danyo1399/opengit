import type { ButtonHTMLAttributes, Ref } from 'react'
import type { LucideIcon } from 'lucide-react'
import { cx } from '@renderer/util/cx'
import { Spinner } from './Misc'

export type ButtonVariant = 'default' | 'primary' | 'danger' | 'ghost' | 'outline'

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  size?: 'sm' | 'md' | 'lg'
  icon?: LucideIcon
  block?: boolean
  ref?: Ref<HTMLButtonElement>
}

export function Button({
  variant = 'default',
  size = 'md',
  icon: Icon,
  block,
  className,
  type = 'button',
  children,
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      className={cx(
        'og-btn',
        `og-btn--${variant}`,
        size !== 'md' && `og-btn--${size}`,
        block && 'og-btn--block',
        className,
      )}
      {...rest}
    >
      {Icon && <Icon className="og-btn__icon" aria-hidden />}
      {children}
    </button>
  )
}

interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon: LucideIcon
  /** Accessible name; also the tooltip unless `tip` is given. */
  label: string
  size?: 'sm' | 'md'
  accent?: boolean
  active?: boolean
  tip?: string
  /** Working on what it started: shown as a spinner in place of the icon, and not to be pressed again. */
  busy?: boolean
}

export function IconButton({
  icon: Icon,
  label,
  size = 'md',
  accent,
  active,
  tip,
  busy,
  disabled,
  className,
  type = 'button',
  ...rest
}: IconButtonProps) {
  return (
    <button
      type={type}
      aria-label={label}
      aria-busy={busy || undefined}
      data-tip={tip ?? label}
      disabled={disabled || busy}
      className={cx(
        'og-icon-btn',
        size !== 'md' && `og-icon-btn--${size}`,
        accent && 'og-icon-btn--accent',
        active && 'og-icon-btn--open',
        busy && 'og-icon-btn--busy',
        className,
      )}
      {...rest}
    >
      {busy ? <Spinner className="og-btn__icon" /> : <Icon className="og-btn__icon" aria-hidden />}
    </button>
  )
}
