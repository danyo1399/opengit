import type { ButtonHTMLAttributes } from 'react'
import type { LucideIcon } from 'lucide-react'
import { cx } from '@renderer/util/cx'

export type ButtonVariant = 'default' | 'primary' | 'danger' | 'ghost' | 'outline'

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  size?: 'sm' | 'md' | 'lg'
  icon?: LucideIcon
  block?: boolean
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
}

export function IconButton({
  icon: Icon,
  label,
  size = 'md',
  accent,
  active,
  tip,
  className,
  type = 'button',
  ...rest
}: IconButtonProps) {
  return (
    <button
      type={type}
      aria-label={label}
      data-tip={tip ?? label}
      className={cx(
        'og-icon-btn',
        size !== 'md' && `og-icon-btn--${size}`,
        accent && 'og-icon-btn--accent',
        active && 'og-icon-btn--open',
        className,
      )}
      {...rest}
    >
      <Icon className="og-btn__icon" aria-hidden />
    </button>
  )
}
