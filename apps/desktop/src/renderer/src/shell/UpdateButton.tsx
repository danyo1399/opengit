import { ArrowUpCircle } from 'lucide-react'
import { useApp } from '@renderer/state/appStore'
import { promptUpdateAction } from '@renderer/state/actions/updater'
import { cx } from '@renderer/util/cx'

/**
 * Compact top-bar pill shown only when an update is downloaded and ready to apply,
 * or available for manual confirmation (auto-download off / detect-only installs).
 */
export function UpdateButton() {
  const updateState = useApp((state) => state.updateState)
  const ready = updateState.status === 'downloaded'
  const available = updateState.status === 'available' && (!updateState.autoUpdate || Boolean(updateState.manualOnly))

  if (!ready && !available) return null

  const versionLabel = updateState.version ? `opengit ${updateState.version}` : 'An update'
  const label = ready ? 'Update ready' : 'Update available'
  const tip = ready
    ? `${versionLabel} is ready to install — click to review and restart`
    : updateState.manualOnly
      ? `${versionLabel} is available — click to open releases page`
      : `${versionLabel} is available — click to update`

  return (
    <button
      type="button"
      className={cx('og-update-btn', ready ? 'og-update-btn--ready' : 'og-update-btn--available')}
      aria-label={tip}
      data-tip={tip}
      data-testid="update-button"
      data-status={updateState.status}
      onClick={() => void promptUpdateAction()}
    >
      <ArrowUpCircle className="og-update-btn__icon" aria-hidden />
      <span>{label}</span>
    </button>
  )
}
