/**
 * Responsive Workspace & App menu for the Remote Web Bots sidebar header.
 * Renders as an anchored popover on desktop split-pane (>= 768px) and as an
 * accessible bottom sheet on mobile (< 768px), using strict CSP-safe CSS
 * (zero inline style attributes).
 */
import { useEffect, useRef } from 'react'
import {
  Bell,
  BellRing,
  BookMarked,
  Download,
  FolderPlus,
  LogOut,
  Moon,
  Sun,
  X,
} from 'lucide-react'
import type { ThemeId } from '@shared/types'
import { cx } from '@renderer/util/cx'
import { DisplayZoomControl } from './DisplayZoomControl'

export interface WorkspaceAppMenuProps {
  profileName: string
  skillLibraryOpen: boolean
  degraded: boolean
  pushDeviceActive: boolean
  effectiveTheme: ThemeId
  canInstall: boolean
  onOpenSkillLibrary: () => void
  onCreateSection: () => void
  onOpenPush: () => void
  onToggleTheme: () => void
  onInstall: () => void
  onLogout: () => void
  onClose: (options?: { restoreFocus?: boolean }) => void
}

export function WorkspaceAppMenu({
  profileName,
  skillLibraryOpen,
  degraded,
  pushDeviceActive,
  effectiveTheme,
  canInstall,
  onOpenSkillLibrary,
  onCreateSection,
  onOpenPush,
  onToggleTheme,
  onInstall,
  onLogout,
  onClose,
}: WorkspaceAppMenuProps) {
  const panelRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    panelRef.current?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      onClose({ restoreFocus: true })
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  return (
    <div
      className="rw-backdrop rw-backdrop--workspace-menu"
      role="dialog"
      aria-modal="true"
      aria-label="Workspace and App menu"
      data-testid="remote-workspace-menu"
      onClick={() => onClose({ restoreFocus: true })}
    >
      <div
        ref={panelRef}
        className="rw-sheet rw-sheet--sm rw-workspace-menu"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="rw-sheet__head rw-workspace-menu__head">
          <div className="rw-workspace-menu__profile">
            <span className="rw-workspace-menu__profile-label">Profile</span>
            <strong
              className="rw-workspace-menu__profile-name"
              title={profileName}
              data-testid="remote-profile-name"
            >
              {profileName}
            </strong>
          </div>
          <button
            type="button"
            className="rw-icon-btn rw-workspace-menu__close"
            aria-label="Close Workspace & App menu"
            data-testid="remote-workspace-menu-close"
            onClick={() => onClose({ restoreFocus: true })}
          >
            <X className="rw-icon" aria-hidden />
          </button>
        </div>

        <div
          className="rw-sheet__body rw-menu-list rw-workspace-menu__body"
          role="menu"
          aria-label="Workspace and App"
        >
          <div className="rw-menu-section-label" role="presentation" data-testid="workspace-menu-group-workspace">
            Workspace
          </div>
          <button
            type="button"
            role="menuitem"
            className={cx('rw-menu-item', skillLibraryOpen && 'rw-menu-item--active')}
            aria-current={skillLibraryOpen ? 'page' : undefined}
            data-active={skillLibraryOpen ? 'true' : 'false'}
            data-testid="bots-open-skill-library"
            onClick={() => {
              onClose({ restoreFocus: false })
              onOpenSkillLibrary()
            }}
          >
            <BookMarked className="rw-icon" aria-hidden />
            <span className="rw-menu-item__label">Skill Library</span>
            {skillLibraryOpen && (
              <span className="rw-menu-item__state rw-menu-item__state--active">Open</span>
            )}
          </button>
          <button
            type="button"
            role="menuitem"
            className="rw-menu-item"
            disabled={degraded}
            data-testid="bot-new-section"
            onClick={() => {
              onClose({ restoreFocus: false })
              onCreateSection()
            }}
          >
            <FolderPlus className="rw-icon" aria-hidden />
            <span className="rw-menu-item__label">New section</span>
          </button>

          <hr className="rw-menu-sep" />

          <div className="rw-menu-section-label" role="presentation" data-testid="workspace-menu-group-device">
            Device &amp; Display
          </div>
          <DisplayZoomControl variant="menu" />
          <button
            type="button"
            role="menuitem"
            className="rw-menu-item"
            aria-label={
              pushDeviceActive
                ? 'Notifications on this device: On'
                : 'Notifications on this device: Off'
            }
            data-testid="remote-push-toggle"
            data-push-enabled={pushDeviceActive ? 'true' : 'false'}
            onClick={() => {
              onClose({ restoreFocus: false })
              onOpenPush()
            }}
          >
            {pushDeviceActive ? <BellRing className="rw-icon" aria-hidden /> : <Bell className="rw-icon" aria-hidden />}
            <span className="rw-menu-item__label">Notifications on this device</span>
            <span
              className={cx('rw-menu-item__state', pushDeviceActive && 'rw-menu-item__state--active')}
              data-testid="remote-push-status"
            >
              {pushDeviceActive ? 'On' : 'Off'}
            </span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="rw-menu-item"
            aria-label={
              effectiveTheme === 'dark'
                ? 'Theme: Dark. Switch to light theme'
                : 'Theme: Light. Switch to dark theme'
            }
            data-testid="remote-theme-toggle"
            onClick={() => {
              onToggleTheme()
              onClose({ restoreFocus: true })
            }}
          >
            {effectiveTheme === 'dark' ? (
              <Sun className="rw-icon" aria-hidden />
            ) : (
              <Moon className="rw-icon" aria-hidden />
            )}
            <span className="rw-menu-item__label">Theme</span>
            <span className="rw-menu-item__state" data-testid="remote-theme-state">
              {effectiveTheme === 'dark' ? 'Dark' : 'Light'}
            </span>
          </button>
          {canInstall && (
            <button
              type="button"
              role="menuitem"
              className="rw-menu-item"
              data-testid="remote-install-btn"
              onClick={() => {
                onClose({ restoreFocus: true })
                onInstall()
              }}
            >
              <Download className="rw-icon" aria-hidden />
              <span className="rw-menu-item__label">Install app</span>
            </button>
          )}

          <hr className="rw-menu-sep" />

          <button
            type="button"
            role="menuitem"
            className="rw-menu-item"
            data-testid="remote-logout"
            onClick={() => {
              onClose({ restoreFocus: false })
              onLogout()
            }}
          >
            <LogOut className="rw-icon" aria-hidden />
            <span className="rw-menu-item__label">Sign out</span>
          </button>
        </div>
      </div>
    </div>
  )
}
