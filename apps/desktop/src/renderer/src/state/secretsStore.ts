/**
 * Zustand store for the active profile's managed secrets metadata.
 * Never holds or receives secret values.
 */
import { create } from 'zustand'
import type {
  SecretMetadata,
  SecretReplaceValueInput,
  SecretSetInput,
  SecretsListResult,
  SecretUpdateDescriptionInput,
} from '@shared/secrets'
import { api } from '@renderer/api/client'
import { log } from '@renderer/util/log'

export interface SecretsStoreState extends SecretsListResult {
  loaded: boolean
  hydrate: () => Promise<void>
  receive: (state: SecretsListResult) => void
  set: (input: SecretSetInput) => Promise<SecretMetadata>
  replaceValue: (input: SecretReplaceValueInput) => Promise<SecretMetadata>
  updateDescription: (input: SecretUpdateDescriptionInput) => Promise<SecretMetadata>
  remove: (name: string) => Promise<void>
}

export const useSecrets = create<SecretsStoreState>()((set) => ({
  secrets: [],
  encryptionAvailable: true,
  hasPlaintextFallback: false,
  loaded: false,

  hydrate: async () => {
    try {
      const state = await api.secrets.list()
      set({ ...state, loaded: true })
    } catch (error) {
      log.warn('secrets', 'could not load secrets metadata', { error })
    }
  },

  receive: (state) => set({ ...state, loaded: true }),

  set: async (input) => {
    const result = await api.secrets.set(input)
    set({ ...result.state, loaded: true })
    return result.secret
  },

  replaceValue: async (input) => {
    const result = await api.secrets.replaceValue(input)
    set({ ...result.state, loaded: true })
    return result.secret
  },

  updateDescription: async (input) => {
    const result = await api.secrets.updateDescription(input)
    set({ ...result.state, loaded: true })
    return result.secret
  },

  remove: async (name) => {
    const state = await api.secrets.delete(name)
    set({ ...state, loaded: true })
  },
}))
