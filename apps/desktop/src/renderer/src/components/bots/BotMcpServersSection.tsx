/**
 * MCP servers checklist section rendered inside the New bot / Edit bot dialogs.
 */
import type { McpServerRecord } from '@shared/mcp'
import { Checkbox } from '@renderer/ui/Field'

export function BotMcpServersChecklist({
  servers,
  selected,
  onChange,
}: {
  servers: readonly McpServerRecord[]
  selected: readonly string[]
  onChange: (next: string[]) => void
}) {
  const selectedSet = new Set(selected)
  const enabledServers = servers.filter((server) => server.enabled)
  const extraAssigned = selected.filter((name) => !enabledServers.some((server) => server.name === name))

  if (enabledServers.length === 0 && extraAssigned.length === 0) {
    return null
  }

  const toggle = (name: string, checked: boolean) => {
    if (checked) {
      if (!selectedSet.has(name)) onChange([...selected, name])
    } else {
      onChange(selected.filter((item) => item !== name))
    }
  }

  return (
    <div className="og-field og-bot-mcp-section" data-testid="bot-mcp-servers-section">
      <div className="og-field__label">MCP servers</div>
      <div className="og-bot-mcp-list">
        {enabledServers.map((server) => (
          <Checkbox
            key={server.name}
            label={server.name}
            hint={server.config.description || undefined}
            checked={selectedSet.has(server.name)}
            data-testid={`bot-mcp-server-${server.name}`}
            onChange={(checked) => toggle(server.name, checked)}
          />
        ))}
        {extraAssigned.map((name) => (
          <Checkbox
            key={name}
            label={`${name} (disabled or removed)`}
            checked={selectedSet.has(name)}
            data-testid={`bot-mcp-server-${name}`}
            onChange={(checked) => toggle(name, checked)}
          />
        ))}
      </div>
      <div className="og-hint">Tools from checked servers are exposed directly in this bot&apos;s chat sessions.</div>
    </div>
  )
}
