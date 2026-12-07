/**
 * The agents' plugins: for each coding agent, whether
 * the hook that makes it tell opengit what it is doing is in its settings, and
 * a button to add or take it away. Shown in the Agents view's popover and in
 * Preferences.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Info, X } from 'lucide-react'
import type { AgentPluginInfo } from '@shared/types'
import { api, errorMessage } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import { toast } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { cx } from '@renderer/util/cx'

export const PLUGINS_HINT =
  'A plugin adds a hook to the agent’s own settings, so that it tells opengit what it is doing: in sessions started from here and in ones you start yourself in opengit’s terminal. Outside opengit the hook does nothing.'

/** What a plugin's row says of it. */
function pluginState(plugin: AgentPluginInfo): { text: string; tone: 'on' | 'off' | 'error' } {
  if (!plugin.supported) return { text: plugin.note || 'Not available yet', tone: 'off' }
  if (plugin.note) return { text: plugin.note, tone: 'error' }
  const missing = plugin.agentInstalled ? '' : ` · ${plugin.name} not found`
  return plugin.installed ? { text: `Installed${missing}`, tone: 'on' } : { text: `Not installed${missing}`, tone: 'off' }
}

/** Every agent's plugin, each with its button. */
export function AgentPluginList() {
  const [plugins, setPlugins] = useState<AgentPluginInfo[] | null>(null)
  const [busy, setBusy] = useState('')
  const load = useCallback(() => api.app.agentPlugins().then(setPlugins, (cause) => toast('error', 'The agent plugins could not be read', errorMessage(cause))), [])
  useEffect(() => void load(), [load])

  const toggle = async (plugin: AgentPluginInfo) => {
    setBusy(plugin.id)
    try {
      if (plugin.installed) {
        await api.app.uninstallAgentPlugin(plugin.id)
        const handled = useApp.getState().settings.agents.autoInstalledPlugins ?? []
        if (!handled.includes(plugin.id)) {
          void useApp.getState().updateSettings({ agents: { autoInstalledPlugins: [...handled, plugin.id] } })
        }
        toast('success', `${plugin.name} plugin removed`)
      } else {
        await api.app.installAgentPlugin(plugin.id)
        // Codex runs a hook only once the user has looked it over and trusted it.
        toast('success', `${plugin.name} plugin installed`, plugin.id === 'codex' ? 'Codex asks you to trust new hooks once: run /hooks in Codex.' : undefined)
      }
    } catch (cause) {
      toast('error', `The ${plugin.name} plugin could not be ${plugin.installed ? 'removed' : 'installed'}`, errorMessage(cause))
    } finally {
      setBusy('')
      await load()
    }
  }

  if (!plugins) return <div className="og-plugins__note">Looking at the agents…</div>
  return (
    <div className="og-plugins__list">
      {plugins.map((plugin) => {
        const state = pluginState(plugin)
        return (
          <div key={plugin.id} className="og-plugins__row" data-testid="agent-plugin" data-plugin={plugin.id} data-installed={plugin.installed}>
            <div className="og-plugins__text">
              <div className="og-plugins__name">{plugin.name}</div>
              <div className={cx('og-plugins__state', `og-plugins__state--${state.tone}`)} data-tip={plugin.file || undefined}>
                {state.text}
              </div>
            </div>
            <Button size="sm" variant={plugin.installed ? 'ghost' : 'outline'} disabled={!plugin.supported || busy !== ''} onClick={() => void toggle(plugin)}>
              {busy === plugin.id ? '…' : plugin.installed ? 'Uninstall' : 'Install'}
            </Button>
          </div>
        )
      })}
    </div>
  )
}

/** The popover under the Agents view's plug button. */
export function AgentPluginsPopover({ onClose }: { onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null)
  // Closed by a click elsewhere, or by Escape.
  useEffect(() => {
    const away = (event: MouseEvent) => {
      if (box.current && !box.current.contains(event.target as Node) && !(event.target as HTMLElement).closest('[data-testid="agent-plugins"]')) onClose()
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('mousedown', away)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('mousedown', away)
      document.removeEventListener('keydown', escape)
    }
  }, [onClose])
  return (
    <div ref={box} className="og-plugins" role="dialog" aria-label="Agent plugins" data-testid="agent-plugins-popover">
      <div className="og-plugins__header">
        <span>Agent plugins</span>
        <span className="og-plugins__info" data-tip={PLUGINS_HINT} aria-label={PLUGINS_HINT}>
          <Info className="og-btn__icon" aria-hidden />
        </span>
        <span className="og-plugins__spacer" />
        <IconButton icon={X} label="Close" size="sm" onClick={onClose} />
      </div>
      <AgentPluginList />
      <Button
        size="sm"
        block
        variant="outline"
        className="og-plugins__manage"
        onClick={() => {
          onClose()
          useApp.getState().showPreferences('agents')
        }}
      >
        Manage in Preferences
      </Button>
    </div>
  )
}
