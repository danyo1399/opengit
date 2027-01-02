import { Fragment, useCallback, useEffect, useId, useRef, useState } from 'react'
import { TriangleAlert, type LucideIcon } from 'lucide-react'
import { errorMessage } from '@renderer/api/client'
import { useUi, type OpenDialog } from '@renderer/state/uiStore'
import { cx } from '@renderer/util/cx'
import { Button } from './Button'
import { Checkbox, FilterableSelect, RadioGroup, Select, TextArea, TextField } from './Field'
import { initialValues, type FieldDef, type FieldValues } from './dialogs'

type FieldValue = string | boolean

function Field({
  field,
  value,
  error,
  onChange,
  values,
  setValue,
}: {
  field: FieldDef
  value: FieldValue
  error?: string
  onChange: (name: string, value: FieldValue) => void
  values: FieldValues
  setValue: (name: string, value: FieldValue) => void
}) {
  switch (field.type) {
    case 'text':
    case 'password': {
      const placeholder = typeof field.placeholder === 'function' ? field.placeholder(values) : field.placeholder
      const hint = typeof field.hint === 'function' ? field.hint(values) : field.hint
      const suggestions = typeof field.suggestions === 'function' ? field.suggestions(values) : field.suggestions
      return (
        <TextField
          type={field.type}
          label={field.label}
          placeholder={placeholder}
          hint={hint}
          suggestions={suggestions}
          className={field.className}
          mono={field.mono}
          autoFocus={field.autoFocus}
          value={String(value)}
          error={error}
          data-testid={`dialog-field-${field.name}`}
          onFocus={field.selectOnFocus ? (event) => event.target.select() : undefined}
          onChange={(event) => onChange(field.name, field.transform ? field.transform(event.target.value) : event.target.value)}
        />
      )
    }
    case 'path':
      return (
        <TextField
          label={field.label}
          placeholder={field.placeholder}
          hint={field.hint}
          mono
          value={String(value)}
          error={error}
          onChange={(event) => onChange(field.name, event.target.value)}
          pick={{ kind: field.pick, title: field.pickTitle, onPicked: (path) => onChange(field.name, path) }}
        />
      )
    case 'textarea':
      return (
        <TextArea
          label={field.label}
          placeholder={field.placeholder}
          hint={field.hint}
          rows={field.rows}
          autoFocus={field.autoFocus}
          className={field.mono ? 'og-field--mono' : undefined}
          value={String(value)}
          error={error}
          onChange={(event) => onChange(field.name, event.target.value)}
        />
      )
    case 'checkbox':
      return (
        <Checkbox label={field.label} hint={field.hint} checked={Boolean(value)} onChange={(checked) => onChange(field.name, checked)} />
      )
    case 'select': {
      const options = typeof field.options === 'function' ? field.options(values) : field.options
      const update = (next: string) => {
        onChange(field.name, next)
        field.onChange?.(next, setValue)
      }
      return field.filterable ? (
        <FilterableSelect
          label={field.label}
          className={field.className}
          filterPlaceholder={field.filterPlaceholder}
          value={String(value)}
          options={options}
          onChange={update}
          data-testid={`dialog-field-${field.name}`}
        />
      ) : (
        <Select
          label={field.label}
          className={field.className}
          value={String(value)}
          options={options}
          onChange={(event) => update(event.target.value)}
          data-testid={`dialog-field-${field.name}`}
        />
      )
    }
    case 'radio':
      return (
        <RadioGroup
          label={field.label}
          value={String(value)}
          options={field.options}
          onChange={(next) => onChange(field.name, next)}
        />
      )
  }
}

function DialogForm({ dialog, titleId }: { dialog: OpenDialog; titleId: string }) {
  const [values, setValues] = useState<FieldValues>(() => initialValues(dialog.fields))
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const closeDialog = useUi((state) => state.closeDialog)
  const dialogRef = useRef<HTMLDivElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const submitRef = useRef<HTMLButtonElement>(null)
  const primaryChoiceRef = useRef<HTMLButtonElement>(null)
  const autoFocused =
    dialog.fields?.some(
      (field) => 'autoFocus' in field && field.autoFocus && (!('shown' in field) || !field.shown || field.shown(values)),
    ) ?? false

  // Focus lands where it is safe: the auto-focus field if the dialog has one, the primary choice
  // for a choice dialog, the cancel button for destructive confirmations, the first field for forms
  // without autoFocus, or the submit button for non-destructive confirmations.
  // Runs once per dialog (the form is keyed by dialog id).
  useEffect(() => {
    if (autoFocused) return
    if (dialog.choices) {
      primaryChoiceRef.current?.focus()
    } else if (dialog.danger) {
      cancelRef.current?.focus()
    } else if (dialog.fields?.length) {
      const firstField = dialogRef.current?.querySelector<HTMLElement>(
        '.og-dialog__body input, .og-dialog__body select, .og-dialog__body .og-select, .og-dialog__body textarea',
      )
      ;(firstField ?? submitRef.current)?.focus()
    } else {
      submitRef.current?.focus()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const submit = useCallback(async () => {
    if (!dialog.onSubmit) return
    const fieldErrors: Record<string, string> = {}
    for (const field of dialog.fields ?? []) {
      if ('shown' in field && field.shown && !field.shown(values)) continue
      const validate = 'validate' in field ? field.validate : undefined
      const message = validate?.(String(values[field.name] ?? ''))
      if (message) fieldErrors[field.name] = message
    }
    setErrors(fieldErrors)
    if (Object.keys(fieldErrors).length > 0) return
    const message = dialog.validate?.(values)
    if (message) {
      setError(message)
      return
    }
    setBusy(true)
    try {
      const result = await dialog.onSubmit(values)
      if (useUi.getState().dialog?.id === dialog.id) closeDialog(result)
    } catch (cause) {
      if (useUi.getState().dialog?.id === dialog.id) setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }, [dialog, values, closeDialog])

  const setValue = useCallback((name: string, value: FieldValue) => {
    setValues((current) => ({ ...current, [name]: value }))
    setErrors((current) => ({ ...current, [name]: '' }))
  }, [])
  const form = { values, setValue, submit: () => void submit() }
  const body = typeof dialog.body === 'function' ? dialog.body(form) : dialog.body
  const after = typeof dialog.after === 'function' ? dialog.after(form) : dialog.after
  const IconDisc: LucideIcon | undefined = dialog.icon ?? (dialog.danger ? TriangleAlert : undefined)
  // The choice that gets focus: the primary non-danger one, else the first non-danger one, else the first.
  const focusedChoice = dialog.choices
    ? (dialog.choices.find((choice) => choice.primary && !choice.danger) ??
       dialog.choices.find((choice) => !choice.danger) ??
       dialog.choices[0])
    : undefined

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      className={cx('og-dialog', dialog.danger && 'og-dialog--danger', dialog.width && `og-dialog--${dialog.width}`)}
      onKeyDown={(event) => {
        // Enter submits from anywhere except multi-line fields and buttons,
        // which handle Enter themselves.
        if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
        if ((event.target as HTMLElement).closest('textarea, button')) return
        event.preventDefault()
        void submit()
      }}
    >
      <div className="og-dialog__header">
        {IconDisc && (
          <div className={cx('og-dialog__icon', dialog.danger && 'og-dialog__icon--danger')} aria-hidden>
            <IconDisc />
          </div>
        )}
        <div className="og-dialog__heading">
          {dialog.eyebrow && <div className="og-dialog__eyebrow">{dialog.eyebrow}</div>}
          <h2 id={titleId} className="og-dialog__title">
            {dialog.title}
          </h2>
          {dialog.description && <div className="og-dialog__description">{dialog.description}</div>}
        </div>
      </div>
      {(dialog.fields?.length || body || after) && (
        <div className="og-dialog__body">
          {body}
          {dialog.fields
            ?.filter((field) => !('shown' in field) || !field.shown || field.shown(values))
            .map((field) => (
              <Fragment key={`${field.name}:${field.type}`}>
                <Field
                  field={field}
                  value={values[field.name] ?? ''}
                  error={errors[field.name]}
                  onChange={setValue}
                  values={values}
                  setValue={setValue}
                />
                {'after' in field ? field.after : null}
              </Fragment>
            ))}
          {after}
        </div>
      )}
      {dialog.choices ? (
        <div className="og-dialog__footer">
          {error && (
            <div className="og-error-text" role="alert">
              {error}
            </div>
          )}
          <div className="og-dialog__actions">
            {dialog.choices.map((choice) => (
              <Button
                key={String(choice.value)}
                ref={choice === focusedChoice ? primaryChoiceRef : undefined}
                variant={choice.danger ? 'danger' : choice.primary ? 'primary' : 'default'}
                onClick={() => closeDialog(choice.value)}
              >
                {choice.label}
              </Button>
            ))}
          </div>
        </div>
      ) : !dialog.hideSubmit ? (
        <div className="og-dialog__footer">
          {error && (
            <div className="og-error-text" role="alert">
              {error}
            </div>
          )}
          <div className="og-dialog__actions">
            <Button ref={cancelRef} onClick={() => closeDialog(null)}>{dialog.cancelLabel ?? 'Cancel'}</Button>
            <Button ref={submitRef} variant={dialog.danger ? 'danger' : 'primary'} disabled={busy} onClick={() => void submit()}>
              {busy ? 'Working…' : (dialog.submitLabel ?? 'OK')}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

/** Renders the dialog on screen, if any. Only one dialog is open at a time. */
export function DialogHost() {
  const dialog = useUi((state) => state.dialog)
  const closeDialog = useUi((state) => state.closeDialog)
  const titleId = useId()

  // Escape cancels. Captured here so nothing else reacts to the same key.
  useEffect(() => {
    if (!dialog) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (useUi.getState().menu || document.querySelector('[data-escape-layer]')) return
      event.stopPropagation()
      closeDialog(null)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [dialog, closeDialog])

  if (!dialog) return null
  return (
    <div
      className="og-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) closeDialog(null)
      }}
    >
      {/* Keyed by dialog: one that replaces another keeps neither its field values nor its busy state. */}
      <DialogForm key={dialog.id} dialog={dialog} titleId={titleId} />
    </div>
  )
}
