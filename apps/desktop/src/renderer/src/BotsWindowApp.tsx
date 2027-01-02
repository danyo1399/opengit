/**
 * Lean dedicated Bots-window renderer shell (`?window=bots`).
 *
 * - Owns interactive bot transcripts, drafts, quotes, active bot selection,
 *   Skill Library, and responsive wide/narrow layout.
 * - Subscribes ONLY to bot, settings/theme/zoom, focused-window menu, MCP,
 *   prompts, and workflow changed-data events.
 * - Never calls `bootstrapApp()`, never mounts repository watchers, open-tab
 *   persistence, auto-updater handling, workflow host-action toasts, or
 *   duplicate notification fanout.
 */
import { useCallback, useEffect, useState } from 'react'
import type { BotSubView } from '@shared/botsWindow'
import { stepZoom } from '@shared/settings'
import { applyMessageCollapseMaxHeightCssVar } from '@shared/messageCollapse'
import type { AppSettings, MenuAction } from '@shared/types'
import { api, useAppEvent } from '@renderer/api/client'
import { setHighlightTheme } from '@renderer/components/diff/highlight'
import { BotsPane } from '@renderer/components/bots/BotsPane'
import { useApp } from '@renderer/state/appStore'
import { useBots } from '@renderer/state/botStore'
import { useMcp } from '@renderer/state/mcpStore'
import { usePrompts } from '@renderer/state/promptsStore'
import { useWorkflows } from '@renderer/state/workflowsStore'
import { UiHost } from '@renderer/ui/UiHost'
import { ZOOM_SHORTCUTS, matchShortcut } from '@renderer/util/shortcuts'
import { navigateToPreferences, tryCloseBotsOverlay } from '@renderer/util/windowNavigation'

const TYPING_TARGETS = 'input, textarea, select, [contenteditable="true"]'

function isEditing(): boolean {
  const element = document.activeElement
  return element instanceof Element && element.closest(TYPING_TARGETS) !== null
}

function applyBotsWindowTheme(settings: AppSettings): void {
  const root = document.documentElement
  root.dataset.theme = settings.theme
  root.dataset.uiScale = settings.uiScale
  applyMessageCollapseMaxHeightCssVar(root, settings.bots.messageCollapseMaxLines)
  void setHighlightTheme(settings.theme)
}

function runBotsMenuAction(action: MenuAction): void {
  switch (action) {
    case 'close-tab':
      if (!tryCloseBotsOverlay()) {
        void api.app.closeCurrentWindow()
      }
      break
    case 'undo':
      if (isEditing()) document.execCommand('undo')
      break
    case 'redo':
      if (isEditing()) document.execCommand('redo')
      break
    case 'select-all': {
      const active = document.activeElement
      if (active instanceof Element && active.closest('.og-terminal')) break
      if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
        active.select()
        break
      }
      const ev = new CustomEvent('opengit:select-all', { cancelable: true })
      window.dispatchEvent(ev)
      if (!ev.defaultPrevented) document.execCommand('selectAll')
      break
    }
    case 'toggle-theme': {
      const current = useApp.getState().settings.theme
      void useApp.getState().updateSettings({ theme: current === 'dark' ? 'light' : 'dark' })
      break
    }
    case 'zoom-in':
    case 'zoom-out':
    case 'zoom-reset': {
      const current = useApp.getState().settings.zoom
      const zoom = action === 'zoom-reset' ? 100 : stepZoom(current, action === 'zoom-in' ? 1 : -1)
      if (zoom !== current) void useApp.getState().updateSettings({ zoom })
      break
    }
    case 'preferences':
      navigateToPreferences()
      break
    default:
      break
  }
}

export default function BotsWindowApp() {
  const [ready, setReady] = useState(false)
  const [bootError, setBootError] = useState('')
  const [activeSubView, setActiveSubView] = useState<BotSubView>('chat')
  const activeBotId = useBots((state) => state.activeBotId)
  const skillLibraryOpen = useBots((state) => state.skillLibraryOpen)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const [info, settings] = await Promise.all([api.app.getInfo(), api.app.getSettings()])
        if (cancelled) return
        applyBotsWindowTheme(settings)
        useApp.setState({ info, settings })
        setReady(true)
        void useBots.getState().hydrate()
        void useMcp.getState().hydrate()
        void usePrompts.getState().hydrate()
        void useWorkflows.getState().hydrate()
        await api.app.markWindowReady('bots')
      } catch (error) {
        if (!cancelled) setBootError(String(error))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  // Keep main-process presence/notification suppression state synchronized with active bot/view.
  useEffect(() => {
    if (!ready) return
    void api.app
      .reportBotsWindowState({
        activeBotId: skillLibraryOpen ? null : activeBotId,
        subView: skillLibraryOpen || !activeBotId ? null : activeSubView,
        skillLibraryOpen,
      })
      .catch(() => undefined)
  }, [ready, activeBotId, activeSubView, skillLibraryOpen])

  // Subscribe only to events required by the Bots window.
  useAppEvent('settings:changed', (settings) => {
    applyBotsWindowTheme(settings)
    useApp.getState().receiveSettings(settings)
    void useBots.getState().hydrate()
  })
  useAppEvent('bots:event', ({ botId, event }) => useBots.getState().observeEvent(botId, event))
  useAppEvent('bots:conversation-cleared', (payload) => useBots.getState().observeConversationCleared(payload))
  useAppEvent('bots:list', (payload) => useBots.getState().syncBots(payload))
  useAppEvent('bots:team', (payload) => useBots.getState().observeTeamEvent(payload))
  useAppEvent('bots:team-cards', (payload) => useBots.getState().observeTeamCardsEvent(payload))
  useAppEvent('bots:attachments', (payload) => useBots.getState().syncBotAttachments(payload))
  useAppEvent('bots:knowledge', (payload) => useBots.getState().syncBotKnowledge(payload))
  useAppEvent('bots:skill-library', (payload) => useBots.getState().observeSkillLibraryChanged(payload))
  useAppEvent('bots:pins', (payload) => useBots.getState().syncBotPins(payload))
  useAppEvent('bots:routines', (payload) => useBots.getState().syncBotRoutines(payload))
  useAppEvent('bots:tasks', (payload) => useBots.getState().syncBotTasks(payload))
  useAppEvent('mcp:changed', (state) => useMcp.getState().receive(state))
  useAppEvent('prompts:changed', (library) => usePrompts.getState().receive(library))
  useAppEvent('workflows:changed', (payload) => useWorkflows.getState().receiveChanged(payload))
  useAppEvent('bots:navigate', (payload) => {
    if (payload.botId) {
      void useBots.getState().openBot(payload.botId, {
        ...(payload.subView ? { subView: payload.subView } : {}),
        ...(payload.messageId ? { messageId: payload.messageId } : {}),
        ...(payload.notificationId ? { notificationId: payload.notificationId } : {}),
        ...(payload.boardId ? { boardId: payload.boardId } : {}),
        ...(payload.cardId ? { cardId: payload.cardId } : {}),
      })
    }
  })
  useAppEvent('menu:action', ({ action }) => runBotsMenuAction(action))

  const onKey = useCallback((event: KeyboardEvent) => {
    if (event.isComposing || event.defaultPrevented) return
    const platform = useApp.getState().info?.platform
    if (!platform) return
    const match = matchShortcut(event, platform === 'darwin')
    if (!match) return
    if (ZOOM_SHORTCUTS.has(match.id)) {
      runBotsMenuAction(match.id as MenuAction)
      event.preventDefault()
      return
    }
    if (match.id === 'close-tab') {
      event.preventDefault()
      runBotsMenuAction('close-tab')
      return
    }
    if (match.id === 'preferences') {
      const inTerminal = event.target instanceof Element && event.target.closest('.og-terminal') !== null
      if (inTerminal) return
      event.preventDefault()
      navigateToPreferences()
    }
  }, [])

  useEffect(() => {
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onKey])

  return (
    <div className="og-app og-app--bots">
      <div className="og-app__body">
        {bootError ? (
          <div className="og-empty" role="alert">
            <div className="og-empty__title">Bots window could not start</div>
            <div className="selectable">{bootError}</div>
          </div>
        ) : !ready ? null : (
          <BotsPane onActiveSubViewChange={setActiveSubView} />
        )}
      </div>
      <UiHost />
    </div>
  )
}
