/**
 * Zustand store for profile-scoped MCP server configurations, connection statuses,
 * and OAuth sign-in state.
 */
import { create } from 'zustand'
import type {
  McpListResult,
  McpSaveServerInput,
  McpServerRecord,
  McpSignInResult,
  McpSignOutResult,
  McpTestConnectionResult,
} from '@shared/mcp'
import { api } from '@renderer/api/client'
import { log } from '@renderer/util/log'

export interface McpStoreState extends McpListResult {
  loaded: boolean
  probing: boolean
  testingByName: Record<string, boolean>
  signingInByName: Record<string, boolean>
  hydrate: (options?: { probe?: boolean }) => Promise<McpListResult | null>
  receive: (state: McpListResult) => void
  saveServer: (input: McpSaveServerInput) => Promise<McpServerRecord>
  deleteServer: (name: string) => Promise<void>
  setDefaultForNewBots: (name: string, defaultForNewBots: boolean) => Promise<McpServerRecord>
  setEnabled: (server: McpServerRecord, enabled: boolean) => Promise<McpServerRecord>
  testConnection: (name: string) => Promise<McpTestConnectionResult>
  signIn: (name: string, options?: { timeoutSeconds?: number }) => Promise<McpSignInResult>
  cancelSignIn: (name: string) => Promise<boolean>
  signOut: (name: string) => Promise<McpSignOutResult>
}

export const useMcp = create<McpStoreState>()((set, get) => ({
  servers: [],
  errors: [],
  cliAvailable: true,
  loaded: false,
  probing: false,
  testingByName: {},
  signingInByName: {},

  hydrate: async (options) => {
    if (options?.probe) set({ probing: true })
    try {
      const state = await api.mcp.list(options)
      set({ ...state, loaded: true, probing: false })
      return state
    } catch (error) {
      log.warn('mcp', 'could not load MCP servers', { error })
      set({ loaded: true, probing: false })
      return null
    }
  },

  receive: (state) => set({ ...state, loaded: true }),

  saveServer: async (input) => {
    const saved = await api.mcp.saveServer(input)
    await get().hydrate()
    return saved
  },

  deleteServer: async (name) => {
    const state = await api.mcp.deleteServer(name)
    set({ ...state, loaded: true })
  },

  setDefaultForNewBots: async (name, defaultForNewBots) => {
    const prev = get().servers
    set({
      servers: prev.map((item) => (item.name === name ? { ...item, defaultForNewBots } : item)),
    })
    try {
      const updated = await api.mcp.setDefaultForNewBots(name, defaultForNewBots)
      set((state) => ({
        servers: state.servers.map((item) => (item.name === name ? updated : item)),
      }))
      return updated
    } catch (error) {
      set({ servers: prev })
      throw error
    }
  },

  setEnabled: async (server, enabled) => {
    const prev = get().servers
    set({
      servers: prev.map((item) =>
        item.name === server.name ? { ...item, enabled, config: { ...item.config, enabled } } : item,
      ),
    })
    try {
      const updated = await api.mcp.saveServer({
        name: server.name,
        config: { ...server.config, enabled },
        defaultForNewBots: server.defaultForNewBots,
      })
      await get().hydrate()
      return updated
    } catch (error) {
      set({ servers: prev })
      throw error
    }
  },

  testConnection: async (name) => {
    set((state) => ({ testingByName: { ...state.testingByName, [name]: true } }))
    try {
      return await api.mcp.testConnection(name)
    } finally {
      set((state) => {
        const next = { ...state.testingByName }
        delete next[name]
        return { testingByName: next }
      })
    }
  },

  signIn: async (name, options) => {
    set((state) => ({ signingInByName: { ...state.signingInByName, [name]: true } }))
    try {
      return await api.mcp.signIn(name, options)
    } finally {
      set((state) => {
        const next = { ...state.signingInByName }
        delete next[name]
        return { signingInByName: next }
      })
    }
  },

  cancelSignIn: async (name) => {
    return api.mcp.cancelSignIn(name)
  },

  signOut: async (name) => {
    return api.mcp.signOut(name)
  },
}))
