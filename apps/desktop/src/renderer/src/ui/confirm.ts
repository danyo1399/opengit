import type { ReactNode } from 'react'
import { useUi } from '@renderer/state/uiStore'

/** Ask the user to confirm an action; resolves true when they confirm. */
export async function confirm(options: {
  title: string
  description?: ReactNode
  body?: ReactNode
  confirmLabel: string
  cancelLabel?: string
  danger?: boolean
}): Promise<boolean> {
  const result = await useUi.getState().showDialog({
    title: options.title,
    description: options.description,
    body: options.body,
    submitLabel: options.confirmLabel,
    cancelLabel: options.cancelLabel,
    danger: options.danger,
    onSubmit: () => true,
  })
  return result === true
}
