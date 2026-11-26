import type { ReactNode } from 'react'

export type FieldValue = string | boolean

export type FieldDef =
  | {
      name: string
      type: 'text' | 'password'
      label?: string
      value?: string
      placeholder?: string
      hint?: string
      /** Render in the monospace font. */
      mono?: boolean
      autoFocus?: boolean
      /** Select the whole value when focused. */
      selectOnFocus?: boolean
      /** Shown only while the form's values are such; a field not shown is not validated. */
      shown?: (values: FieldValues) => boolean
      validate?: (value: string) => string | undefined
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
      options: { value: string; label: string; disabled?: boolean }[]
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
  title: string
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
  for (const field of fields ?? []) values[field.name] = field.value ?? (field.type === 'checkbox' ? false : '')
  return values
}

/** Default value used to focus and to submit on Enter. */
export function isTextInput(field: FieldDef): boolean {
  return field.type === 'text' || field.type === 'password' || field.type === 'path'
}
