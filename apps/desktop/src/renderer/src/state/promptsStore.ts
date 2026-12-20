/**
 * Zustand store for the active profile's reusable prompt library.
 */
import { create } from 'zustand'
import type { PromptEntry, PromptLibrary, PromptSaveInput } from '@shared/prompts'
import { api } from '@renderer/api/client'
import { log } from '@renderer/util/log'

export interface PromptsStoreState extends PromptLibrary {
  loaded: boolean
  hydrate: () => Promise<void>
  receive: (library: PromptLibrary) => void
  save: (input: PromptSaveInput) => Promise<PromptEntry>
  remove: (id: string) => Promise<void>
}

export const usePrompts = create<PromptsStoreState>()((set) => ({
  profile: [],
  repositories: {},
  loaded: false,

  hydrate: async () => {
    try {
      const result = await api.prompts.list()
      set({ profile: result.profile, repositories: result.repositories, loaded: true })
    } catch (error) {
      log.warn('prompts', 'could not load prompt library', { error })
    }
  },

  receive: (library) => set({ profile: library.profile, repositories: library.repositories, loaded: true }),

  save: async (input) => {
    const result = await api.prompts.save(input)
    set({ profile: result.profile, repositories: result.repositories, loaded: true })
    return result.prompt
  },

  remove: async (id) => {
    const library = await api.prompts.delete(id)
    set({ profile: library.profile, repositories: library.repositories, loaded: true })
  },
}))
