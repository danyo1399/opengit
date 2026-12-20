/**
 * User-facing dialogs for creating, editing, quick-capturing, and deleting
 * reusable prompt library entries.
 */
import { defaultPromptLabel, type PromptEntry, type PromptScope } from '@shared/prompts'
import { usePrompts } from '@renderer/state/promptsStore'
import { toast, useUi } from '@renderer/state/uiStore'
import { confirm } from '@renderer/ui/confirm'
import type { FieldDef } from '@renderer/ui/dialogs'

export interface OpenPromptDialogOptions {
  mode: 'create' | 'edit' | 'capture'
  prompt?: PromptEntry
  initialBody?: string
  defaultScope?: PromptScope
  repoCommonDir?: string | null
  repoName?: string | null
}

/** Open the dialog to create, edit, or quick-capture a prompt entry. */
export async function openPromptDialog(options: OpenPromptDialogOptions): Promise<PromptEntry | null> {
  const repoCommonDir = options.prompt?.repoCommonDir ?? options.repoCommonDir ?? null
  const hasRepo = Boolean(repoCommonDir?.trim())
  const initialBody = options.prompt?.body ?? options.initialBody ?? ''
  const initialLabel = options.prompt?.label ?? ''
  const initialScope: PromptScope =
    hasRepo && (options.prompt?.scope ?? options.defaultScope) === 'repo' ? 'repo' : 'profile'

  const fields: FieldDef[] = [
    {
      name: 'label',
      type: 'text',
      label: 'Label',
      value: initialLabel,
      placeholder: defaultPromptLabel(initialBody) || 'Defaults to first line of prompt',
      hint: 'Optional. Leave blank to use the first line of the prompt.',
      autoFocus: true,
    },
  ]

  if (hasRepo) {
    fields.push({
      name: 'scope',
      type: 'radio',
      label: 'Scope',
      value: initialScope,
      options: [
        {
          value: 'profile',
          label: 'Profile',
          description: 'Available in every repository while this profile is active',
        },
        {
          value: 'repo',
          label: options.repoName ? `Current repository (${options.repoName})` : 'Current repository',
          description: 'Shared across all worktrees of this repository',
        },
      ],
    })
  }

  fields.push({
    name: 'body',
    type: 'textarea',
    label: 'Prompt',
    value: initialBody,
    placeholder: 'Enter reusable prompt text…',
    rows: 6,
    validate: (value) => (value.trim() ? undefined : 'Enter prompt text.'),
  })

  const title =
    options.mode === 'capture' ? 'Save prompt' : options.mode === 'edit' ? 'Edit prompt' : 'New prompt'
  const submitLabel = options.mode === 'edit' ? 'Save' : 'Save prompt'

  const result = (await useUi.getState().showDialog({
    title,
    submitLabel,
    width: 'md',
    fields,
    onSubmit: async (values) => {
      const scope: PromptScope = hasRepo && values.scope === 'repo' ? 'repo' : 'profile'
      return usePrompts.getState().save({
        ...(options.prompt ? { id: options.prompt.id } : {}),
        label: String(values.label ?? ''),
        body: String(values.body ?? ''),
        scope,
        ...(scope === 'repo' ? { repoCommonDir: repoCommonDir! } : {}),
      })
    },
  })) as PromptEntry | null

  if (result && options.mode === 'capture') {
    toast('success', 'Prompt saved', result.label)
  }
  return result
}

/** Confirm and delete a prompt entry. */
export async function deletePromptWithConfirm(entry: PromptEntry): Promise<boolean> {
  const accepted = await confirm({
    title: `Delete prompt "${entry.label}"?`,
    confirmLabel: 'Delete',
    danger: true,
  })
  if (!accepted) return false
  await usePrompts.getState().remove(entry.id)
  return true
}
