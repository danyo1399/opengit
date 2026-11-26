import { Component, type ErrorInfo, type ReactNode } from 'react'
import { log, plainError } from '@renderer/util/log'

interface State {
  error: Error | null
}

/**
 * Keeps an unexpected failure from blanking the window: the broken part is
 * replaced by a message, and the rest of the app can be recovered.
 */
export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  override state: State = { error: null }

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('opengit hit an unexpected error', error, info.componentStack)
    log.error('react', `render failed: ${error.message}`, { error: plainError(error), componentStack: info.componentStack })
  }

  override render(): ReactNode {
    if (!this.state.error) return this.props.children
    return (
      <div className="og-empty" role="alert" data-testid="error-boundary">
        <div className="og-empty__title">Something went wrong</div>
        <div className="selectable og-muted">{this.state.error.message}</div>
        <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
          <button type="button" className="og-btn og-btn--primary" onClick={() => this.setState({ error: null })}>
            Try again
          </button>
          <button type="button" className="og-btn" onClick={() => window.location.reload()}>
            Reload
          </button>
        </div>
      </div>
    )
  }
}
