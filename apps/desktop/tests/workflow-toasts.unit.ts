import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@renderer/api/client', () => ({
  api: {
    workflows: {
      list: vi.fn(async () => []),
      listActions: vi.fn(async () => []),
      listRuns: vi.fn(async () => []),
      listTools: vi.fn(async () => []),
      getRun: vi.fn(async () => null),
    },
  },
  errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}))

vi.mock('@renderer/state/actions/agents', () => ({
  startAgentSession: vi.fn(async () => undefined),
}))

vi.mock('@renderer/util/log', () => ({
  log: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}))

const { useUi } = await import('@renderer/state/uiStore')
const { useWorkflows } = await import('@renderer/state/workflowsStore')

beforeEach(() => {
  vi.useFakeTimers()
  useWorkflows.getState().clearWorkflowToasts()
  for (const t of [...useUi.getState().toasts]) {
    useUi.getState().dismissToast(t.id)
  }
})

afterEach(() => {
  useWorkflows.getState().clearWorkflowToasts()
  for (const t of [...useUi.getState().toasts]) {
    useUi.getState().dismissToast(t.id)
  }
  vi.useRealTimers()
})

describe('workflowsStore toast host actions and uiStore lifecycle', () => {
  it('handles backward-compatible non-keyed toasts with auto-dismiss semantics', async () => {
    await useWorkflows.getState().handleHostAction({
      kind: 'toast',
      runId: 'run-1',
      workflowId: 'wf-1',
      level: 'warning',
      message: 'Fallback warning',
    })

    expect(useUi.getState().toasts).toHaveLength(1)
    expect(useUi.getState().toasts[0]).toMatchObject({
      kind: 'warning',
      message: 'Fallback warning',
    })
    expect(useUi.getState().toasts[0].sticky).toBeFalsy()

    vi.advanceTimersByTime(6_000)
    expect(useUi.getState().toasts).toHaveLength(0)
  })

  it('tracks keyed sticky toasts per run, updates in place without duplicates, and dismisses by key', async () => {
    const store = useWorkflows.getState()

    // Show keyed sticky toast for run-a
    await store.handleHostAction({
      kind: 'toast',
      runId: 'run-a',
      workflowId: 'wf-1',
      level: 'info',
      message: 'Summarizing #7…',
      key: 'progress',
      sticky: true,
    })

    expect(useUi.getState().toasts).toHaveLength(1)
    const firstId = useUi.getState().toasts[0].id
    expect(useUi.getState().toasts[0]).toMatchObject({
      kind: 'info',
      message: 'Summarizing #7…',
      sticky: true,
    })

    // Sticky toast must not auto-dismiss
    vi.advanceTimersByTime(30_000)
    expect(useUi.getState().toasts).toHaveLength(1)

    // Same run + same key updates in place instead of creating a duplicate
    await store.handleHostAction({
      kind: 'toast',
      runId: 'run-a',
      workflowId: 'wf-1',
      level: 'info',
      message: 'Still summarizing #7…',
      detail: 'Step 2',
      key: 'progress',
      sticky: true,
    })
    expect(useUi.getState().toasts).toHaveLength(1)
    expect(useUi.getState().toasts[0]).toMatchObject({
      id: firstId,
      kind: 'info',
      message: 'Still summarizing #7…',
      detail: 'Step 2',
      sticky: true,
    })

    // Different run with same key gets its own separate toast
    await store.handleHostAction({
      kind: 'toast',
      runId: 'run-b',
      workflowId: 'wf-1',
      level: 'info',
      message: 'Summarizing #8…',
      key: 'progress',
      sticky: true,
    })
    expect(useUi.getState().toasts).toHaveLength(2)

    // Dismissing run-a's key only removes run-a's toast
    await store.handleHostAction({
      kind: 'dismiss-toast',
      runId: 'run-a',
      workflowId: 'wf-1',
      key: 'progress',
    })
    expect(useUi.getState().toasts).toHaveLength(1)
    expect(useUi.getState().toasts[0].message).toBe('Summarizing #8…')

    // Dismissing an unknown or already-dismissed key is a safe no-op
    await store.handleHostAction({
      kind: 'dismiss-toast',
      runId: 'run-a',
      workflowId: 'wf-1',
      key: 'progress',
    })
    await store.handleHostAction({
      kind: 'dismiss-toast',
      runId: 'run-b',
      workflowId: 'wf-1',
      key: 'nonexistent',
    })
    expect(useUi.getState().toasts).toHaveLength(1)

    // Dismissing without key removes all keyed toasts for run-b
    await store.handleHostAction({
      kind: 'toast',
      runId: 'run-b',
      workflowId: 'wf-1',
      level: 'info',
      message: 'Secondary status',
      key: 'secondary',
      sticky: true,
    })
    expect(useUi.getState().toasts).toHaveLength(2)

    await store.handleHostAction({
      kind: 'dismiss-toast',
      runId: 'run-b',
      workflowId: 'wf-1',
    })
    expect(useUi.getState().toasts).toHaveLength(0)
  })

  it('auto-dismisses when a keyed sticky toast is updated to non-sticky with durationMs', async () => {
    const store = useWorkflows.getState()

    await store.handleHostAction({
      kind: 'toast',
      runId: 'run-1',
      workflowId: 'wf-1',
      level: 'info',
      message: 'Working…',
      key: 'job',
      sticky: true,
    })
    const id = useUi.getState().toasts[0].id

    await store.handleHostAction({
      kind: 'toast',
      runId: 'run-1',
      workflowId: 'wf-1',
      level: 'success',
      message: 'Finished!',
      key: 'job',
      sticky: false,
      durationMs: 1_500,
    })
    expect(useUi.getState().toasts).toHaveLength(1)
    expect(useUi.getState().toasts[0]).toMatchObject({
      id,
      kind: 'success',
      message: 'Finished!',
      sticky: false,
    })

    vi.advanceTimersByTime(1_499)
    expect(useUi.getState().toasts).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(useUi.getState().toasts).toHaveLength(0)
  })

  it('recreates a keyed toast if the user manually dismissed it earlier', async () => {
    const store = useWorkflows.getState()
    await store.handleHostAction({
      kind: 'toast',
      runId: 'run-1',
      workflowId: 'wf-1',
      level: 'info',
      message: 'Phase 1',
      key: 'phase',
      sticky: true,
    })
    const firstId = useUi.getState().toasts[0].id
    useUi.getState().dismissToast(firstId)
    expect(useUi.getState().toasts).toHaveLength(0)

    await store.handleHostAction({
      kind: 'toast',
      runId: 'run-1',
      workflowId: 'wf-1',
      level: 'info',
      message: 'Phase 2',
      key: 'phase',
      sticky: true,
    })
    expect(useUi.getState().toasts).toHaveLength(1)
    expect(useUi.getState().toasts[0].id).not.toBe(firstId)
    expect(useUi.getState().toasts[0].message).toBe('Phase 2')
  })

  it('cleans up orphaned sticky toasts on terminal run status without wiping non-sticky completion toasts or other runs', async () => {
    const store = useWorkflows.getState()

    // Run A has an orphaned sticky progress toast + a non-sticky completion toast
    await store.handleHostAction({
      kind: 'toast',
      runId: 'run-a',
      workflowId: 'wf-1',
      level: 'info',
      message: 'Orphaned sticky',
      key: 'prog',
      sticky: true,
    })
    await store.handleHostAction({
      kind: 'toast',
      runId: 'run-a',
      workflowId: 'wf-1',
      level: 'success',
      message: 'Completed!',
      key: 'done',
      sticky: false,
    })
    // Run B is still running with its own sticky toast
    await store.handleHostAction({
      kind: 'toast',
      runId: 'run-b',
      workflowId: 'wf-1',
      level: 'info',
      message: 'Run B still running…',
      key: 'prog',
      sticky: true,
    })
    expect(useUi.getState().toasts).toHaveLength(3)

    // Run A finishes -> sticky toast dismissed, non-sticky completion toast stays, Run B untouched
    store.receiveChanged({ kind: 'run', workflowId: 'wf-1', runId: 'run-a', status: 'succeeded', at: Date.now() })
    expect(useUi.getState().toasts.map((t) => t.message)).toEqual(['Completed!', 'Run B still running…'])

    // Run B is cancelled -> its sticky toast is cleaned up immediately
    store.receiveChanged({ kind: 'run', workflowId: 'wf-1', runId: 'run-b', status: 'cancelled', at: Date.now() })
    expect(useUi.getState().toasts.map((t) => t.message)).toEqual(['Completed!'])

    // Failed run with keyless sticky toast is also cleaned up
    await store.handleHostAction({
      kind: 'toast',
      runId: 'run-c',
      workflowId: 'wf-1',
      level: 'info',
      message: 'Keyless sticky',
      sticky: true,
    })
    expect(useUi.getState().toasts.map((t) => t.message)).toEqual(['Completed!', 'Keyless sticky'])
    store.receiveChanged({ kind: 'run', workflowId: 'wf-1', runId: 'run-c', status: 'failed', at: Date.now() })
    expect(useUi.getState().toasts.map((t) => t.message)).toEqual(['Completed!'])

    // Unmount cleanup (`clearWorkflowToasts()`) clears all tracked workflow toasts
    await store.handleHostAction({
      kind: 'toast',
      runId: 'run-d',
      workflowId: 'wf-1',
      level: 'info',
      message: 'Active before unmount',
      key: 'prog',
      sticky: true,
    })
    store.clearWorkflowToasts()
    expect(useUi.getState().toasts.map((t) => t.message)).toEqual(['Completed!'])
  })
})
