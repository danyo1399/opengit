import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, ChevronDown, ChevronRight, EyeOff, GitCommitVertical, GitMerge, Settings } from 'lucide-react'
import { addConflictExclusionPattern, conflictPreventionFor, normalizeConflictRepoKey } from '@shared/settings'
import { api } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import { startRebase } from '@renderer/state/actions/drop'
import { mergeDialog } from '@renderer/state/actions/merge'
import { useRepo, useRepoStore } from '@renderer/state/repoStore'
import { cx } from '@renderer/util/cx'
import { countLabel } from '@renderer/util/format'

/** Toolbar icon depicting converging branch paths hitting a target with an amber warning badge. */
function ConflictTriggerIcon() {
  return (
    <svg className="og-toolbar__conflict-icon" viewBox="0 0 28 28" fill="none" aria-hidden="true">
      {/* Concentric collision target rings */}
      <circle cx="15" cy="17" r="7" stroke="currentColor" strokeWidth="1.4" strokeOpacity="0.6" />
      <circle cx="15" cy="17" r="4" stroke="currentColor" strokeWidth="1.4" strokeOpacity="0.85" />
      <circle cx="15" cy="17" r="1.8" fill="currentColor" />
      {/* Incoming curved branches */}
      <path d="M5 10C9 10 10.5 17 15 17" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <path d="M5 23.5C9 23.5 10.5 17 15 17" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <path d="M12.3 15.2L14.5 17L12.3 18.8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      {/* Warning triangle badge in top-right */}
      <path
        d="M21 2.2L26.2 11.2H15.8L21 2.2Z"
        fill="currentColor"
        stroke="var(--bg-panel)"
        strokeWidth="1.1"
        strokeLinejoin="round"
      />
      <path d="M21 5.4V7.9" stroke="var(--bg-panel)" strokeWidth="1.4" strokeLinecap="round" />
      <circle cx="21" cy="9.6" r="0.8" fill="var(--bg-panel)" />
    </svg>
  )
}

/** Popover graphic showing the local branch and incoming target branch colliding. */
function ConflictCollisionGraphic() {
  return (
    <svg className="og-conflict-popover__svg" viewBox="0 0 64 84" fill="none" aria-hidden="true">
      {/* Blue local branch backbone */}
      <path d="M17 12V55C17 61 21 66 28 71L33 75" stroke="#2f81f7" strokeWidth="2.8" strokeLinecap="round" />
      <circle cx="17" cy="12" r="5" fill="#2f81f7" />
      {/* Dashed amber target branch curving down to collision node */}
      <path
        d="M20 15C29 19 32 25 32 34V43"
        stroke="var(--warning)"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeDasharray="4 4"
      />
      <path d="M28.5 39.5L32 43.5L35.5 39.5" stroke="var(--warning)" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
      {/* Blue branch curve meeting the collision node from below */}
      <path d="M17 55C23 55 27 52 32 48" stroke="#2f81f7" strokeWidth="2.6" strokeLinecap="round" />
      {/* Collision concentric target */}
      <circle cx="32" cy="48" r="9.5" stroke="var(--warning)" strokeWidth="1.6" strokeOpacity="0.65" />
      <circle cx="32" cy="48" r="5.5" stroke="var(--warning)" strokeWidth="1.6" strokeOpacity="0.9" />
      <circle cx="32" cy="48" r="2.6" fill="var(--warning)" />
    </svg>
  )
}

function BranchPill({ kind, children }: { kind: 'local' | 'remote' | 'muted'; children: ReactNode }) {
  return <span className={cx('og-conflict-pill', `og-conflict-pill--${kind}`)}>{children}</span>
}

interface FloatingPosition {
  left: number
  top: number
  caretLeft: number
}

function computePosition(
  anchor: HTMLElement,
  floating: HTMLElement,
  mode: 'center' | 'start',
): FloatingPosition {
  const anchorRect = anchor.getBoundingClientRect()
  const floatingRect = floating.getBoundingClientRect()
  const anchorCenter = anchorRect.left + anchorRect.width / 2
  const desiredLeft = mode === 'center' ? anchorCenter - floatingRect.width / 2 : anchorRect.left - 14
  const maxLeft = Math.max(8, window.innerWidth - floatingRect.width - 8)
  const left = Math.min(Math.max(8, desiredLeft), maxLeft)
  const top = Math.min(anchorRect.bottom + 8, Math.max(8, window.innerHeight - floatingRect.height - 8))
  const caretLeft = Math.min(Math.max(14, anchorCenter - left), Math.max(14, floatingRect.width - 14))
  return { left, top, caretLeft }
}

export function TargetConflictIndicator({ currentBranch, locked }: { currentBranch: string; locked: boolean }) {
  const store = useRepoStore()
  const repoPath = useRepo((state) => state.path)
  const info = useRepo((state) => state.info)
  const refs = useRepo((state) => state.refs)
  const targetConflicts = useRepo((state) => state.targetConflicts)
  const settings = useApp((state) => state.settings)
  const updateSettings = useApp((state) => state.updateSettings)
  const showPreferences = useApp((state) => state.showPreferences)

  const [open, setOpen] = useState(false)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const [filesExpanded, setFilesExpanded] = useState(false)

  const triggerRef = useRef<HTMLButtonElement>(null)
  const tipRef = useRef<HTMLDivElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const [tipPos, setTipPos] = useState<FloatingPosition | null>(null)
  const [popoverPos, setPopoverPos] = useState<FloatingPosition | null>(null)

  const repoKey = normalizeConflictRepoKey(info?.commonDir ?? repoPath)
  const repoConfig = conflictPreventionFor(settings, repoKey)
  const visible = Boolean(
    settings.predictTargetConflicts &&
      repoConfig.enabled &&
      !locked &&
      currentBranch &&
      targetConflicts &&
      targetConflicts.conflicted.length > 0,
  )

  useEffect(() => {
    if (!visible) {
      setOpen(false)
      setHovered(false)
      setFocused(false)
      setFilesExpanded(false)
    }
  }, [visible])

  useEffect(() => {
    if (!open) setFilesExpanded(false)
  }, [open])

  const showTooltip = visible && (hovered || focused) && !open

  useLayoutEffect(() => {
    if (!showTooltip || !triggerRef.current || !tipRef.current) {
      setTipPos(null)
      return
    }
    const update = () => {
      if (!triggerRef.current || !tipRef.current) return
      setTipPos(computePosition(triggerRef.current, tipRef.current, 'center'))
    }
    update()
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [showTooltip, targetConflicts?.targetName])

  useLayoutEffect(() => {
    if (!open || !triggerRef.current || !popoverRef.current) {
      setPopoverPos(null)
      return
    }
    const update = () => {
      if (!triggerRef.current || !popoverRef.current) return
      setPopoverPos(computePosition(triggerRef.current, popoverRef.current, 'start'))
    }
    update()
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [open, filesExpanded, currentBranch, targetConflicts?.targetName, targetConflicts?.conflicted.length])

  useEffect(() => {
    if (!open) return
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setOpen(false)
      }
    }
    const onResize = () => setOpen(false)
    document.addEventListener('mousedown', onMouseDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('mousedown', onMouseDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('resize', onResize)
    }
  }, [open])

  if (!visible || !targetConflicts) return null

  const targetKind: 'local' | 'remote' = targetConflicts.targetRef.startsWith('refs/remotes/') ? 'remote' : 'local'

  const handleRebase = async () => {
    setOpen(false)
    const refSha =
      refs.find((item) => item.name === targetConflicts.targetRef)?.sha ??
      (await api.git.revParse(repoPath, targetConflicts.targetRef).catch(() => null)) ??
      targetConflicts.targetRef
    void startRebase(store, refSha)
  }

  const handleMerge = () => {
    setOpen(false)
    void mergeDialog(store, targetConflicts.targetName)
  }

  const handleStopDetecting = () => {
    setOpen(false)
    const pattern = targetConflicts.targetRemote
      ? `!${targetConflicts.targetRemote}/**`
      : `!${targetConflicts.targetName}`
    void updateSettings({
      conflictPrevention: addConflictExclusionPattern(settings, repoKey, pattern),
    })
  }

  const handleOpenSettings = () => {
    setOpen(false)
    showPreferences('conflict-prevention', repoPath)
  }

  return (
    <>
      <ChevronRight className="og-toolbar__crumb" aria-hidden />
      <button
        ref={triggerRef}
        type="button"
        className={cx('og-toolbar__conflict', open && 'og-toolbar__conflict--open')}
        aria-label="Conflict detected with target branch"
        aria-expanded={open}
        aria-haspopup="dialog"
        data-testid="toolbar-conflict-indicator"
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onClick={() => setOpen((prev) => !prev)}
      >
        <ConflictTriggerIcon />
      </button>

      {showTooltip &&
        createPortal(
          <div
            ref={tipRef}
            className="og-conflict-tip"
            role="tooltip"
            data-testid="target-conflict-tooltip"
            style={{
              left: tipPos?.left ?? 0,
              top: tipPos?.top ?? 0,
              visibility: tipPos ? 'visible' : 'hidden',
              ['--caret-left' as string]: `${tipPos?.caretLeft ?? 16}px`,
            }}
          >
            A conflict is detected with <BranchPill kind={targetKind}>{targetConflicts.targetName}</BranchPill>. Click to view details and resolve.
          </div>,
          document.body,
        )}

      {open &&
        createPortal(
          <div
            ref={popoverRef}
            className="og-conflict-popover"
            role="dialog"
            aria-label="Conflict detected with target branch"
            data-testid="target-conflict-popover"
            style={{
              left: popoverPos?.left ?? 0,
              top: popoverPos?.top ?? 0,
              visibility: popoverPos ? 'visible' : 'hidden',
              ['--caret-left' as string]: `${popoverPos?.caretLeft ?? 24}px`,
            }}
          >
            <div className="og-conflict-popover__header">
              <AlertTriangle className="og-conflict-popover__warn-icon" aria-hidden />
              <span>Conflict detected with target branch</span>
            </div>

            <div className="og-conflict-popover__summary">
              <div className="og-conflict-popover__art">
                <ConflictCollisionGraphic />
              </div>
              <div className="og-conflict-popover__meta">
                <div className="og-conflict-popover__row">
                  <span className="og-conflict-popover__meta-label">Your branch:</span>
                  <BranchPill kind="local">{currentBranch}</BranchPill>
                </div>
                <div className="og-conflict-popover__row">
                  <span className="og-conflict-popover__meta-label">Merge target:</span>
                  <BranchPill kind={targetKind}>{targetConflicts.targetName}</BranchPill>
                </div>
                <button
                  type="button"
                  className="og-conflict-popover__files-toggle"
                  title={targetConflicts.conflicted.join('\n')}
                  onClick={() => setFilesExpanded((v) => !v)}
                >
                  {filesExpanded ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
                  <span>{countLabel(targetConflicts.conflicted.length, 'conflicting file')}</span>
                </button>
                {filesExpanded && (
                  <ul className="og-conflict-popover__files mono selectable">
                    {targetConflicts.conflicted.map((file) => (
                      <li key={file}>{file}</li>
                    ))}
                  </ul>
                )}
              </div>
            </div>

            <div className="og-conflict-popover__divider" />
            <div className="og-conflict-popover__section-label">VIEW AND RESOLVE</div>
            <button
              type="button"
              className="og-conflict-popover__action"
              data-testid="target-conflict-rebase"
              onClick={() => void handleRebase()}
            >
              <GitCommitVertical className="og-conflict-popover__action-icon" aria-hidden />
              <span className="og-conflict-popover__action-text">
                Rebase <BranchPill kind="local">{currentBranch}</BranchPill> onto{' '}
                <BranchPill kind={targetKind}>{targetConflicts.targetName}</BranchPill>
              </span>
            </button>
            <button
              type="button"
              className="og-conflict-popover__action"
              data-testid="target-conflict-merge"
              onClick={handleMerge}
            >
              <GitMerge className="og-conflict-popover__action-icon" aria-hidden />
              <span className="og-conflict-popover__action-text">
                Merge <BranchPill kind={targetKind}>{targetConflicts.targetName}</BranchPill> into{' '}
                <BranchPill kind="local">{currentBranch}</BranchPill>
              </span>
            </button>

            <div className="og-conflict-popover__divider" />
            <div className="og-conflict-popover__section-label">OTHER OPTIONS</div>
            <button
              type="button"
              className="og-conflict-popover__action"
              data-testid="target-conflict-stop-detecting"
              onClick={handleStopDetecting}
            >
              <EyeOff className="og-conflict-popover__action-icon" aria-hidden />
              <span className="og-conflict-popover__action-text">
                {targetConflicts.targetRemote ? (
                  <>
                    Stop detecting conflicts with remote <BranchPill kind="muted">{targetConflicts.targetRemote}</BranchPill>
                  </>
                ) : (
                  <>
                    Stop detecting conflicts with <BranchPill kind="muted">{targetConflicts.targetName}</BranchPill>
                  </>
                )}
              </span>
            </button>
            <button
              type="button"
              className="og-conflict-popover__action"
              data-testid="target-conflict-settings"
              onClick={handleOpenSettings}
            >
              <Settings className="og-conflict-popover__action-icon" aria-hidden />
              <span className="og-conflict-popover__action-text">Set target branches in settings</span>
            </button>
          </div>,
          document.body,
        )}
    </>
  )
}
