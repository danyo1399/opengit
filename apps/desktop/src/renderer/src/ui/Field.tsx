import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  type InputHTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from 'react'
import { FolderOpen } from 'lucide-react'
import { api } from '@renderer/api/client'
import { useUi, type MenuItem } from '@renderer/state/uiStore'
import { cx } from '@renderer/util/cx'

/** Adds a picker button after an input; chosen paths go to `onPicked`. */
export interface PickOption {
  kind: 'directory' | 'file'
  title?: string
  filters?: { name: string; extensions: string[] }[]
  onPicked: (path: string) => void
}

interface TextFieldProps extends InputHTMLAttributes<HTMLInputElement> {
  label?: string
  hint?: ReactNode
  error?: string
  mono?: boolean
  pick?: PickOption
}

/** A labelled single-line input. */
export function TextField({ label, hint, error, mono, pick, className, id, ...rest }: TextFieldProps) {
  const autoId = useId()
  const inputId = id ?? autoId
  return (
    <div className={cx('og-field', className)}>
      {label && (
        <label className="og-field__label" htmlFor={inputId}>
          {label}
        </label>
      )}
      <div className="og-input-wrap">
        <input
          id={inputId}
          className={cx('og-input', mono && 'og-input--mono', error && 'og-input--invalid')}
          aria-invalid={error ? true : undefined}
          {...rest}
        />
        {pick && (
          <button
            type="button"
            className="og-btn og-btn--sm"
            aria-label={pick.kind === 'directory' ? 'Browse for a folder' : 'Browse for a file'}
            onClick={async () => {
              const chosen =
                pick.kind === 'directory'
                  ? await api.app.pickDirectory({ title: pick.title })
                  : await api.app.pickFile({ title: pick.title, filters: pick.filters })
              if (chosen) pick.onPicked(chosen)
            }}
          >
            <FolderOpen className="og-btn__icon" aria-hidden />
            Browse
          </button>
        )}
      </div>
      {error ? <div className="og-error-text">{error}</div> : hint ? <div className="og-hint">{hint}</div> : null}
    </div>
  )
}

interface TextAreaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  label?: string
  hint?: ReactNode
  error?: string
  mono?: boolean
}

/** Resize a textarea to fit its content while keeping border-box height and scroll position. */
function fitTextAreaHeight(element: HTMLTextAreaElement) {
  if (element.offsetWidth === 0) {
    element.style.removeProperty('height')
    return
  }

  const scrollTop = element.scrollTop
  const style = getComputedStyle(element)
  const border = Math.ceil((parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.borderBottomWidth) || 0))
  element.style.height = 'auto'
  const scrollHeight = element.scrollHeight
  if (scrollHeight > 0) {
    element.style.height = `${scrollHeight + border}px`
  } else {
    element.style.removeProperty('height')
  }
  element.scrollTop = scrollTop

  const field = element.parentElement
  if (field?.classList.contains('og-field--textarea')) {
    const fieldStyle = getComputedStyle(field)
    const gap = parseFloat(fieldStyle.rowGap) || 0
    const fieldBox =
      (parseFloat(fieldStyle.paddingTop) || 0) +
      (parseFloat(fieldStyle.paddingBottom) || 0) +
      (parseFloat(fieldStyle.borderTopWidth) || 0) +
      (parseFloat(fieldStyle.borderBottomWidth) || 0)
    const minTextareaHeight = parseFloat(style.minHeight) || 0
    let chromeHeight = 0
    let chromeCount = 0
    for (const child of field.children) {
      if (child === element) continue
      chromeHeight += child.getBoundingClientRect().height
      chromeCount++
    }
    const minFieldHeight = Math.ceil(minTextareaHeight + chromeHeight + gap * chromeCount + fieldBox)
    if (minFieldHeight > 0) {
      field.style.setProperty('--og-textarea-field-min-height', `${minFieldHeight}px`)
    }
  }
}

/** A labelled multi-line input that grows with its content. */
export function TextArea({ label, hint, error, mono, className, id, rows, onInput, ...rest }: TextAreaProps) {
  const autoId = useId()
  const ref = useRef<HTMLTextAreaElement | null>(null)

  // Fit the content on mount and whenever value, rows, label, error, or hint changes.
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    fitTextAreaHeight(element)
  }, [rest.value, rows, label, hint, error])

  useEffect(() => {
    const element = ref.current
    if (!element || typeof ResizeObserver === 'undefined') return
    let lastWidth = element.offsetWidth
    const observer = new ResizeObserver(() => {
      const width = element.offsetWidth
      if (width === lastWidth) return
      lastWidth = width
      if (width > 0) fitTextAreaHeight(element)
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  return (
    <div className={cx('og-field', 'og-field--textarea', className)}>
      {label && (
        <label className="og-field__label" htmlFor={id ?? autoId}>
          {label}
        </label>
      )}
      <textarea
        ref={ref}
        id={id ?? autoId}
        className={cx('og-textarea', mono && 'og-textarea--mono', error && 'og-input--invalid')}
        aria-invalid={error ? true : undefined}
        rows={rows}
        onInput={(event) => {
          if (rest.value === undefined) fitTextAreaHeight(event.currentTarget)
          onInput?.(event)
        }}
        {...rest}
      />
      {error ? <div className="og-error-text">{error}</div> : hint ? <div className="og-hint">{hint}</div> : null}
    </div>
  )
}

interface CheckboxProps {
  label: ReactNode
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
  hint?: ReactNode
  'data-testid'?: string
}

export function Checkbox({ label, checked, onChange, disabled, hint, 'data-testid': testId }: CheckboxProps) {
  const id = useId()
  return (
    <div>
      <label className="og-check" htmlFor={id}>
        <input
          id={id}
          type="checkbox"
          className="og-check__input"
          checked={checked}
          disabled={disabled}
          data-testid={testId}
          onChange={(event) => onChange(event.target.checked)}
        />
        <span>{label}</span>
      </label>
      {hint && <div className="og-hint">{hint}</div>}
    </div>
  )
}

interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  label?: string
  options: { value: string; label: string; disabled?: boolean }[]
}

export function Select({ label, options, className, id, ...rest }: SelectProps) {
  const autoId = useId()
  return (
    <div className={cx('og-field', className)}>
      {label && (
        <label className="og-field__label" htmlFor={id ?? autoId}>
          {label}
        </label>
      )}
      <select id={id ?? autoId} className="og-select" {...rest}>
        {options.map((option) => (
          <option key={option.value} value={option.value} disabled={option.disabled}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  )
}

interface FilterableSelectProps {
  id?: string
  label?: string
  'aria-label'?: string
  'data-testid'?: string
  value: string
  placeholder?: string
  options: { value: string; label: string; disabled?: boolean }[]
  disabled?: boolean
  className?: string
  filterPlaceholder?: string
  onChange: (value: string) => void
}

/** A select control whose dropdown opens as a filterable popover menu. */
export function FilterableSelect({
  id,
  label,
  'aria-label': ariaLabel,
  'data-testid': testId,
  value,
  placeholder,
  options,
  disabled,
  className,
  filterPlaceholder,
  onChange,
}: FilterableSelectProps) {
  const autoId = useId()
  const controlId = id ?? autoId
  const buttonRef = useRef<HTMLButtonElement>(null)
  const menu = useUi((state) => state.menu)
  const isOpen = Boolean(menu && buttonRef.current && menu.anchor === buttonRef.current)
  const selectedOption = options.find((option) => option.value === value)
  const isPlaceholder = value === '' && !selectedOption && Boolean(placeholder)
  const selectedLabel = selectedOption?.label ?? (value || placeholder || '')

  const toggleMenu = () => {
    const anchor = buttonRef.current
    if (!anchor || disabled) return
    if (useUi.getState().menu?.anchor === anchor) {
      useUi.getState().closeMenu()
      return
    }
    const rect = anchor.getBoundingClientRect()
    const spaceBelow = window.innerHeight - rect.bottom - 12
    const spaceAbove = rect.top - 12
    const openAbove = spaceBelow < 220 && spaceAbove > spaceBelow
    const maxHeight = Math.min(320, Math.max(120, openAbove ? spaceAbove : spaceBelow))
    const selectedIndex = options.findIndex((option) => option.value === value && !option.disabled)
    const items: MenuItem[] = options.map((option) => ({
      label: option.label,
      checked: option.value === value,
      disabled: option.disabled,
      onSelect: () => {
        onChange(option.value)
        if (anchor.isConnected) anchor.focus()
      },
    }))
    useUi.getState().openMenu({
      items,
      x: rect.left,
      y: openAbove ? rect.top - 4 : rect.bottom + 4,
      anchor,
      above: openAbove,
      minWidth: rect.width,
      maxHeight,
      showFilter: true,
      filterPlaceholder: filterPlaceholder ?? 'Type to filter…',
      initialActiveIndex: selectedIndex >= 0 ? selectedIndex : undefined,
    })
  }

  const onTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (!isOpen) toggleMenu()
    }
  }

  return (
    <div className={cx('og-field', className)}>
      {label && (
        <label className="og-field__label" htmlFor={controlId}>
          {label}
        </label>
      )}
      <button
        ref={buttonRef}
        id={controlId}
        type="button"
        className={cx('og-select', 'og-select--trigger', isOpen && 'og-select--open')}
        aria-label={ariaLabel}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        data-testid={testId}
        data-value={value}
        disabled={disabled}
        onClick={toggleMenu}
        onKeyDown={onTriggerKeyDown}
      >
        <span className={cx('og-select__value og-truncate', isPlaceholder && 'og-select__placeholder')}>{selectedLabel}</span>
      </button>
    </div>
  )
}

interface RadioGroupProps {
  label?: string
  value: string
  options: { value: string; label: string; description?: string }[]
  onChange: (value: string) => void
  className?: string
}

export function RadioGroup({ label, value, options, onChange, className }: RadioGroupProps) {
  const name = useId()
  return (
    <div className={cx('og-field', className)} role="radiogroup" aria-label={label}>
      {label && <div className="og-field__label">{label}</div>}
      <div className="og-radio-group">
        {options.map((option) => (
          <label key={option.value} className="og-check og-radio">
            <input
              type="radio"
              className="og-check__input"
              name={name}
              checked={value === option.value}
              onChange={() => onChange(option.value)}
            />
            <span>
              {option.label}
              {option.description && <span className="og-radio__description">{option.description}</span>}
            </span>
          </label>
        ))}
      </div>
    </div>
  )
}

interface ToggleProps {
  checked: boolean
  onChange: (checked: boolean) => void
  /** Accessible name for the switch. */
  label: string
  disabled?: boolean
  testId?: string
}

/** An on/off switch. */
export function Toggle({ checked, onChange, label, disabled, testId }: ToggleProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      data-testid={testId}
      disabled={disabled}
      className={cx('og-toggle', checked && 'og-toggle--on')}
      onClick={() => onChange(!checked)}
    >
      <span className="og-toggle__knob" />
    </button>
  )
}
