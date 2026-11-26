import { useCallback, useEffect, useId, useState } from 'react'
import { errorMessage } from '@renderer/api/client'
import { useUi, type OpenDialog } from '@renderer/state/uiStore'
import { cx } from '@renderer/util/cx'
import { Button } from './Button'
import { Checkbox, RadioGroup, Select, TextArea, TextField } from './Field'
import { initialValues, type FieldDef, type FieldValues } from './dialogs'

type FieldValue = string | boolean

function Field({
  field,
  value,
  error,
  onChange,
}: {
  field: FieldDef
  value: FieldValue
  error?: string
  onChange: (name: string, value: FieldValue) => void
}) {
  switch (field.type) {
    case 'text':
    case 'password':
      return (
        <TextField
          type={field.type}
          label={field.label}
          placeholder={field.placeholder}
          hint={field.hint}
          mono={field.mono}
          autoFocus={field.autoFocus}
          value={String(value)}
          error={error}
          onFocus={field.selectOnFocus ? (event) => event.target.select() : undefined}
          onChange={(event) => onChange(field.name, event.target.value)}
        />
      )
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
          onChange={(event) => onChange(field.name, event.target.value)}
        />
      )
    case 'checkbox':
      return (
        <Checkbox label={field.label} hint={field.hint} checked={Boolean(value)} onChange={(checked) => onChange(field.name, checked)} />
      )
    case 'select':
      return (
        <Select
          label={field.label}
          value={String(value)}
          options={field.options}
          onChange={(event) => onChange(field.name, event.target.value)}
        />
      )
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
      closeDialog(await dialog.onSubmit(values))
    } catch (cause) {
      setError(errorMessage(cause))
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

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      className={cx('og-dialog', dialog.width && `og-dialog--${dialog.width}`)}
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
        <h2 id={titleId} className="og-dialog__title">
          {dialog.title}
        </h2>
        {dialog.description && <div className="og-dialog__description">{dialog.description}</div>}
      </div>
      {(dialog.fields?.length || body || after) && (
        <div className="og-dialog__body">
          {body}
          {dialog.fields
            ?.filter((field) => !('shown' in field) || !field.shown || field.shown(values))
            .map((field) => (
              <Field key={field.name} field={field} value={values[field.name] ?? ''} error={errors[field.name]} onChange={setValue} />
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
          {dialog.choices.map((choice) => (
            <Button
              key={String(choice.value)}
              variant={choice.danger ? 'danger' : choice.primary ? 'primary' : 'default'}
              onClick={() => closeDialog(choice.value)}
            >
              {choice.label}
            </Button>
          ))}
        </div>
      ) : !dialog.hideSubmit ? (
        <div className="og-dialog__footer">
          {error && (
            <div className="og-error-text" role="alert">
              {error}
            </div>
          )}
          <Button onClick={() => closeDialog(null)}>{dialog.cancelLabel ?? 'Cancel'}</Button>
          <Button variant={dialog.danger ? 'danger' : 'primary'} disabled={busy} onClick={() => void submit()}>
            {busy ? 'Working…' : (dialog.submitLabel ?? 'OK')}
          </Button>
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
