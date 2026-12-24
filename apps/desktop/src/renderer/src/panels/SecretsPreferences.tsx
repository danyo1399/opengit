/**
 * Managed secrets UI in Preferences › Secrets.
 *
 * Values are strictly write-only: they are collected in password inputs inside
 * short-lived dialogs, sent once to the main process, and never retrieved or
 * rendered in the UI.
 */
import { useEffect } from 'react'
import { Copy, KeyRound, Plus, TriangleAlert } from 'lucide-react'
import {
  formatSecretPlaceholder,
  formatSecretReference,
  validateSecretName,
  validateSecretValue,
  type SecretMetadata,
} from '@shared/secrets'
import { api, errorMessage } from '@renderer/api/client'
import { useSecrets } from '@renderer/state/secretsStore'
import { copyText } from '@renderer/state/actions/repository'
import { toast, useUi } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { confirm } from '@renderer/ui/confirm'
import { countLabel, fullDateTime, relativeTime } from '@renderer/util/format'

function SecretRow({
  secret,
  onReplaceValue,
  onEditDescription,
  onDelete,
}: {
  secret: SecretMetadata
  onReplaceValue: (secret: SecretMetadata) => void
  onEditDescription: (secret: SecretMetadata) => void
  onDelete: (secret: SecretMetadata) => void
}) {
  const placeholder = formatSecretPlaceholder(secret.name)
  const updatedMs = Date.parse(secret.updatedAt)
  const updatedLabel = Number.isFinite(updatedMs) ? relativeTime(updatedMs) : secret.updatedAt
  const updatedTitle = Number.isFinite(updatedMs) ? fullDateTime(updatedMs) : secret.updatedAt
  const refCount = secret.references.length
  const refSummary = secret.references.map(formatSecretReference).join('\n')

  return (
    <div className="og-secret-row" data-testid="secret-row" data-secret-name={secret.name}>
      <div className="og-secret-row__main">
        <div className="og-secret-row__head">
          <span className="og-secret-row__name" data-testid="secret-name">
            {secret.name}
          </span>
          <span className="og-secret-row__masked" data-testid="secret-masked-value" aria-label="Secret value is hidden">
            ••••••••
          </span>
          {secret.decryptError ? (
            <span className="og-secret-badge og-secret-badge--warn" data-testid="secret-decrypt-error">
              Could not decrypt
            </span>
          ) : secret.encrypted ? (
            <span className="og-secret-badge og-secret-badge--ok" data-testid="secret-encrypted-badge">
              Encrypted
            </span>
          ) : (
            <span className="og-secret-badge og-secret-badge--warn" data-testid="secret-plaintext-badge">
              Plain text
            </span>
          )}
          <IconButton
            icon={Copy}
            label={`Copy ${placeholder}`}
            tip={`Copy ${placeholder}`}
            data-testid="secret-copy-placeholder"
            onClick={() => {
              void copyText(placeholder, `Copied ${placeholder}`)
            }}
          />
        </div>
        {secret.description && (
          <div className="og-secret-row__description" data-testid="secret-description">
            {secret.description}
          </div>
        )}
        <div className="og-secret-row__meta">
          <span title={updatedTitle} data-testid="secret-updated">
            Updated {updatedLabel}
          </span>
          <span aria-hidden>·</span>
          <span title={refSummary || undefined} data-testid="secret-references">
            {refCount === 0
              ? 'Not referenced'
              : `Used in ${countLabel(refCount, 'place')}${refCount === 1 ? ` (${formatSecretReference(secret.references[0])})` : ''}`}
          </span>
        </div>
      </div>
      <div className="og-secret-row__actions">
        <Button size="sm" data-testid="secret-replace-value" onClick={() => onReplaceValue(secret)}>
          Replace value…
        </Button>
        <Button size="sm" data-testid="secret-edit-description" onClick={() => onEditDescription(secret)}>
          Edit…
        </Button>
        <Button size="sm" variant="danger" data-testid="secret-delete" onClick={() => onDelete(secret)}>
          Delete
        </Button>
      </div>
    </div>
  )
}

export function SecretsPreferences() {
  const secrets = useSecrets((state) => state.secrets)
  const encryptionAvailable = useSecrets((state) => state.encryptionAvailable)
  const hasPlaintextFallback = useSecrets((state) => state.hasPlaintextFallback)
  const loaded = useSecrets((state) => state.loaded)

  useEffect(() => {
    void useSecrets.getState().hydrate()
  }, [])

  const openAddDialog = async () => {
    const existingNames = useSecrets.getState().secrets.map((item) => item.name)
    const created = (await useUi.getState().showDialog({
      title: 'Add secret',
      description: 'Reference this secret in configurations with ${secret:NAME}. Names cannot be changed after creation.',
      icon: KeyRound,
      submitLabel: 'Save secret',
      width: 'md',
      fields: [
        {
          name: 'name',
          type: 'text',
          label: 'Name',
          mono: true,
          autoFocus: true,
          placeholder: 'GITHUB_MCP_TOKEN',
          hint: 'Letters, digits, underscores, and hyphens (A-Z, a-z, 0-9, _, -). Case-sensitive; case-insensitive duplicates are rejected.',
          validate: (value) => validateSecretName(value, existingNames),
        },
        {
          name: 'value',
          type: 'password',
          label: 'Value',
          mono: true,
          placeholder: 'Paste secret value…',
          hint: 'Write-only. After saving, this value is masked and cannot be viewed again.',
          validate: validateSecretValue,
        },
        {
          name: 'description',
          type: 'text',
          label: 'Description',
          placeholder: 'Optional note about where this secret is used',
        },
      ],
      onSubmit: async (values) =>
        useSecrets.getState().set({
          name: String(values.name ?? ''),
          value: String(values.value ?? ''),
          description: String(values.description ?? ''),
        }),
    })) as SecretMetadata | null

    if (created) {
      toast('success', 'Secret saved', created.name)
    }
  }

  const openReplaceValueDialog = async (secret: SecretMetadata) => {
    const updated = (await useUi.getState().showDialog({
      title: `Replace value for "${secret.name}"`,
      description: 'Enter a new value. The existing value cannot be viewed and will be overwritten.',
      icon: KeyRound,
      submitLabel: 'Replace value',
      width: 'md',
      fields: [
        {
          name: 'value',
          type: 'password',
          label: 'New value',
          mono: true,
          autoFocus: true,
          placeholder: 'Paste new secret value…',
          hint: encryptionAvailable
            ? 'Encrypted in your OS keychain.'
            : 'OS keychain unavailable — this value will be stored in plain text.',
          validate: validateSecretValue,
        },
      ],
      onSubmit: async (values) =>
        useSecrets.getState().replaceValue({
          name: secret.name,
          value: String(values.value ?? ''),
        }),
    })) as SecretMetadata | null

    if (updated) {
      toast('success', 'Secret value replaced', updated.name)
    }
  }

  const openEditDescriptionDialog = async (secret: SecretMetadata) => {
    const updated = (await useUi.getState().showDialog({
      title: `Edit "${secret.name}"`,
      description: 'Secret names are immutable. Delete and recreate this secret if you need a different name.',
      submitLabel: 'Save',
      width: 'md',
      fields: [
        {
          name: 'description',
          type: 'text',
          label: 'Description',
          autoFocus: true,
          value: secret.description,
          placeholder: 'Optional note about where this secret is used',
        },
      ],
      onSubmit: async (values) =>
        useSecrets.getState().updateDescription({
          name: secret.name,
          description: String(values.description ?? ''),
        }),
    })) as SecretMetadata | null

    if (updated) {
      toast('success', 'Secret updated', updated.name)
    }
  }

  const deleteSecret = async (secret: SecretMetadata) => {
    let refs = secret.references
    try {
      refs = await api.secrets.findReferences(secret.name)
    } catch {
      // Fall back to the cached metadata references if a live scan fails.
    }

    const accepted = await confirm({
      title: refs.length > 0 ? `Delete referenced secret "${secret.name}"?` : `Delete secret "${secret.name}"?`,
      description:
        refs.length > 0
          ? 'This secret is currently referenced by the configurations below. Deleting it will cause them to report a missing-secret error until updated or recreated.'
          : 'This permanently removes the secret from this profile.',
      body:
        refs.length > 0 ? (
          <ul className="og-secret-delete-refs" data-testid="secret-delete-references">
            {refs.map((ref) => (
              <li key={`${ref.kind}:${ref.id}:${ref.location ?? ''}`}>{formatSecretReference(ref)}</li>
            ))}
          </ul>
        ) : undefined,
      confirmLabel: refs.length > 0 ? 'Delete anyway' : 'Delete',
      danger: true,
    })
    if (!accepted) return
    try {
      await useSecrets.getState().remove(secret.name)
      toast('success', 'Secret deleted', secret.name)
    } catch (cause) {
      toast('error', 'Could not delete secret', errorMessage(cause))
    }
  }

  const showPlaintextBanner = loaded && (!encryptionAvailable || hasPlaintextFallback)

  return (
    <div className="og-pref__page" data-testid="preferences-secrets">
      <h1>Secrets</h1>
      <p className="og-muted">
        Manage profile-scoped credentials and reference them from configuration fields as{' '}
        <code className="og-pref__mono">${'{secret:NAME}'}</code>. Values are resolved only in memory at runtime and are
        never shown again or exposed to bots, models, transcripts, or logs.
      </p>

      {showPlaintextBanner && (
        <div className="og-secrets-banner" role="alert" data-testid="secrets-plaintext-warning">
          <TriangleAlert className="og-secrets-banner__icon" aria-hidden />
          <div className="og-secrets-banner__body">
            <div className="og-secrets-banner__title">
              {!encryptionAvailable
                ? 'OS keychain encryption is unavailable'
                : 'Some stored secrets are saved in plain text'}
            </div>
            <div className="og-secrets-banner__detail">
              {!encryptionAvailable
                ? 'Secrets saved in this profile are stored in plain text inside secrets.json (user-only file permissions) because the OS keychain could not be used.'
                : 'One or more secrets were saved while OS keychain encryption was unavailable. Use "Replace value…" on plain-text entries to re-encrypt them.'}
            </div>
          </div>
        </div>
      )}

      <section className="og-pref__group">
        <h2>Profile secrets</h2>
        <p className="og-hint">
          Stored in this profile&apos;s data directory — isolated per profile and never written into any repository.
        </p>
        <div className="og-secrets-header">
          <div className="og-hint">
            {loaded ? countLabel(secrets.length, 'secret') : 'Loading secrets…'}
          </div>
          <Button size="sm" variant="primary" icon={Plus} data-testid="secrets-add" onClick={() => void openAddDialog()}>
            Add secret…
          </Button>
        </div>

        {loaded && secrets.length === 0 ? (
          <div className="og-secrets-empty og-muted" data-testid="secrets-empty">
            No secrets saved in this profile yet.
          </div>
        ) : (
          <div className="og-secrets-list" data-testid="secrets-list">
            {secrets.map((secret) => (
              <SecretRow
                key={secret.name}
                secret={secret}
                onReplaceValue={(item) => void openReplaceValueDialog(item)}
                onEditDescription={(item) => void openEditDescriptionDialog(item)}
                onDelete={(item) => void deleteSecret(item)}
              />
            ))}
          </div>
        )}
      </section>
    </div>
  )
}
