/**
 * Reusable secret placeholder picker and missing-reference indicator for
 * configuration value editors (e.g. MCP server `env` and `headers` fields).
 */
import { useEffect, useMemo, useRef, type InputHTMLAttributes } from 'react'
import { KeyRound, TriangleAlert } from 'lucide-react'
import {
  findInvalidSecretPlaceholders,
  findMissingSecretReferences,
  insertSecretPlaceholder,
} from '@shared/secrets'
import { useApp } from '@renderer/state/appStore'
import { useSecrets } from '@renderer/state/secretsStore'
import { useUi, type MenuItem } from '@renderer/state/uiStore'
import { Button } from '@renderer/ui/Button'
import { cx } from '@renderer/util/cx'

/**
 * Displays a compact warning whenever `value` contains `${secret:NAME}` references
 * to secrets that do not exist in the active profile (or malformed `${secret:...}` tokens).
 */
export function MissingSecretIndicator({
  value,
  knownSecretNames,
}: {
  value: string
  knownSecretNames?: readonly string[]
}) {
  const storeSecrets = useSecrets((state) => state.secrets)
  const loaded = useSecrets((state) => state.loaded)

  const names = useMemo(
    () => knownSecretNames ?? storeSecrets.map((item) => item.name),
    [knownSecretNames, storeSecrets],
  )
  const invalid = useMemo(() => findInvalidSecretPlaceholders(value), [value])
  const missing = useMemo(
    () => (knownSecretNames || loaded ? findMissingSecretReferences(value, names) : []),
    [knownSecretNames, loaded, value, names],
  )

  if (invalid.length === 0 && missing.length === 0) return null

  return (
    <div className="og-secret-missing" role="status" data-testid="secret-missing-indicator">
      <TriangleAlert className="og-secret-missing__icon" aria-hidden />
      <span>
        {invalid.length > 0
          ? `Invalid secret placeholder: ${invalid.join(', ')}`
          : missing.length === 1
            ? `Missing secret: ${missing[0]}`
            : `Missing secrets: ${missing.join(', ')}`}
      </span>
    </div>
  )
}

export interface SecretPlaceholderInputProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange'> {
  value: string
  onValueChange: (nextValue: string) => void
  /** Optional label for accessibility. */
  label?: string
  /** Optional hint displayed below the field when no missing-secret warning is shown. */
  hint?: string
}

/**
 * Single-line monospace config value editor paired with a "Use secret…" picker
 * that inserts `${secret:NAME}` at the caret and flags missing secret references.
 */
export function SecretPlaceholderInput({
  value,
  onValueChange,
  label,
  hint,
  className,
  disabled,
  ...rest
}: SecretPlaceholderInputProps) {
  const inputRef = useRef<HTMLInputElement | null>(null)
  const secrets = useSecrets((state) => state.secrets)
  const loaded = useSecrets((state) => state.loaded)

  useEffect(() => {
    if (!loaded) void useSecrets.getState().hydrate()
  }, [loaded])

  const openPicker = (anchor: HTMLElement) => {
    const rect = anchor.getBoundingClientRect()
    const currentSecrets = useSecrets.getState().secrets
    const items: MenuItem[] =
      currentSecrets.length > 0
        ? currentSecrets.map((secret) => ({
            label: secret.name,
            tip: secret.description || undefined,
            onSelect: () => {
              const el = inputRef.current
              const { value: next, caret } = insertSecretPlaceholder(value, secret.name, {
                start: el?.selectionStart ?? null,
                end: el?.selectionEnd ?? null,
              })
              onValueChange(next)
              requestAnimationFrame(() => {
                if (!el || !el.isConnected) return
                el.focus()
                el.setSelectionRange(caret, caret)
              })
            },
          }))
        : [{ label: 'No saved secrets', disabled: true }]

    items.push(
      { type: 'separator' },
      {
        label: 'Manage secrets…',
        onSelect: () => useApp.getState().showPreferences('secrets'),
      },
    )

    useUi.getState().openMenu({
      items,
      x: rect.left,
      y: rect.bottom + 4,
      anchor,
      showFilter: currentSecrets.length > 5,
      filterPlaceholder: 'Filter secrets…',
    })
  }

  const secretNames = useMemo(() => secrets.map((item) => item.name), [secrets])
  const hasMissingOrInvalid =
    findInvalidSecretPlaceholders(value).length > 0 ||
    (loaded && findMissingSecretReferences(value, secretNames).length > 0)

  return (
    <div className={cx('og-secret-input', className)}>
      {label && <div className="og-field__label">{label}</div>}
      <div className="og-input-wrap">
        <input
          ref={inputRef}
          type="text"
          className={cx('og-input', 'og-input--mono', hasMissingOrInvalid && 'og-input--invalid')}
          value={value}
          disabled={disabled}
          onChange={(event) => onValueChange(event.target.value)}
          {...rest}
        />
        <Button
          size="sm"
          icon={KeyRound}
          disabled={disabled}
          data-testid="use-secret-picker"
          onClick={(event) => openPicker(event.currentTarget)}
        >
          Use secret…
        </Button>
      </div>
      <MissingSecretIndicator value={value} knownSecretNames={loaded ? secretNames : undefined} />
      {!hasMissingOrInvalid && hint && <div className="og-hint">{hint}</div>}
    </div>
  )
}
