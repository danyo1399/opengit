import type { ReactNode } from 'react'
import type { LucideIcon } from 'lucide-react'

export type FieldValue = string | boolean

export interface FieldOption {
  value: string
  label: string
  disabled?: boolean
}

export type FieldOptions = FieldOption[] | ((values: FieldValues) => FieldOption[])

export type FieldDef =
  | {
      name: string
      type: 'text' | 'password'
      label?: string
      value?: string
      placeholder?: string | ((values: FieldValues) => string)
      hint?: string | ((values: FieldValues) => string)
      suggestions?: readonly string[] | ((values: FieldValues) => readonly string[])
      className?: string
      /** Render in the monospace font. */
      mono?: boolean
      autoFocus?: boolean
      /** Select the whole value when focused. */
      selectOnFocus?: boolean
      /** Shown only while the form's values are such; a field not shown is not validated. */
      shown?: (values: FieldValues) => boolean
      /** Rewrites the value as it is typed, e.g. to turn a space into a dash. */
      transform?: (value: string) => string
      validate?: (value: string) => string | undefined
      /** Optional read-only supplementary content rendered immediately beneath this field. */
      after?: ReactNode
    }
  | {
      name: string
      type: 'textarea'
      label?: string
      value?: string
      placeholder?: string
      hint?: string
      rows?: number
      /** Render in the monospace font. */
      mono?: boolean
      autoFocus?: boolean
      validate?: (value: string) => string | undefined
    }
  | {
      name: string
      type: 'checkbox'
      label: ReactNode
      value?: boolean
      hint?: string
    }
  | {
      name: string
      type: 'select'
      label?: string
      value?: string
      className?: string
      options: FieldOptions
      filterable?: boolean
      filterPlaceholder?: string
      /** Render only while the form's values satisfy this condition. */
      shown?: (values: FieldValues) => boolean
      /** Update dependent fields after this select changes. */
      onChange?: (value: string, setValue: (name: string, value: FieldValue) => void) => void
    }
  | {
      name: string
      type: 'radio'
      label?: string
      value?: string
      options: { value: string; label: string; description?: string }[]
    }
  | {
      name: string
      type: 'path'
      label?: string
      value?: string
      placeholder?: string
      hint?: string
      /** Whether the picker chooses folders or files. */
      pick: 'directory' | 'file'
      pickTitle?: string
      validate?: (value: string) => string | undefined
    }

export type FieldValues = Record<string, FieldValue>

/** What a dialog's `body` is given when it is a function: the values of the fields, a way to set one, and a way to submit. */
export interface DialogForm {
  values: FieldValues
  setValue: (name: string, value: FieldValue) => void
  submit: () => void
}

interface DialogBase {
  /** Small uppercase label above the title, e.g. "Delete branch". */
  eyebrow?: string
  title: string
  /** Icon in a disc next to the title. Defaults to a warning glyph for danger dialogs. */
  icon?: LucideIcon
  /** Text under the title. */
  description?: ReactNode
  /**
   * Free-form content rendered above the fields. As a function it is given the
   * form, so that what it shows can read and set the fields' values.
   */
  body?: ReactNode | ((form: DialogForm) => ReactNode)
  fields?: FieldDef[]
  /** Free-form content rendered below the fields, given the form as `body` is. */
  after?: ReactNode | ((form: DialogForm) => ReactNode)
  cancelLabel?: string
  /** Red submit button, for destructive actions. */
  danger?: boolean
  width?: 'sm' | 'md' | 'lg'
  /** Runs before submitting; a returned string is shown as an error. */
  validate?: (values: FieldValues) => string | undefined
}

/**
 * A dialog either submits a form, or offers a row of choice buttons and
 * resolves with the value of the one picked.
 */
export type DialogOptions<R> = DialogBase &
  (
    | {
        choices: { value: R; label: string; danger?: boolean; primary?: boolean }[]
        onSubmit?: undefined
      }
    | {
        choices?: undefined
        submitLabel?: string
        /** Hide the footer buttons (for dialogs that only inform). */
        hideSubmit?: boolean
        onSubmit: (values: FieldValues) => Promise<R> | R
      }
  )

/** What `showDialog` resolves with: the submit result, or null when cancelled. */
export type DialogResult = unknown

export function initialValues(fields: FieldDef[] | undefined): FieldValues {
  const values: FieldValues = {}
  for (const field of fields ?? []) {
    if (field.value !== undefined) values[field.name] = field.value
    else if (field.type === 'checkbox') values[field.name] = false
    else if (field.type === 'select') {
      const options = typeof field.options === 'function' ? field.options(values) : field.options
      values[field.name] = options.find((option) => !option.disabled)?.value ?? options[0]?.value ?? ''
    } else values[field.name] = ''
  }
  return values
}

/** Default value used to focus and to submit on Enter. */
export function isTextInput(field: FieldDef): boolean {
  return field.type === 'text' || field.type === 'password' || field.type === 'path'
}
