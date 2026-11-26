import type { OpenGitBridge } from '../shared/bridge'

declare global {
  interface Window {
    opengit: OpenGitBridge
  }
}

export {}
