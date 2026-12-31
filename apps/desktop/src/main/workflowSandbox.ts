/**
 * QuickJS-WASI sandbox for deterministic, durable code-mode workflows.
 *
 * - Runs ES async/await + top-level await JavaScript inside QuickJS-WASI.
 * - Disables ambient `Date`, `performance`, `eval`, `Function`, `Math.random`,
 *   timers, Node APIs, filesystem, and network; provides deterministic journaled
 *   `ctx.now()` and `ctx.random()`.
 * - Enforces code size, output size, max step count, memory, stack, and slice
 *   execution time limits.
 * - Automatically journals `ctx.step`, `ctx.tools.*` / `ctx.tools.call`,
 *   `ctx.sleep`, `ctx.askUser`, and `ctx.waitFor`, replaying completed steps
 *   from cache without re-executing side effects.
 */
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { Intrinsics, QuickJS, type Deferred, type JSValueHandle } from 'quickjs-wasi'
import {
  canonicalizeBotToolName,
  LEGACY_CHANNEL_TOOL_ALIASES,
  LEGACY_CHANNEL_WORKFLOW_TOOL_IDENTIFIERS,
} from '../shared/botTeams'
import {
  isToolAllowedByPermissions,
  WORKFLOW_DEFAULT_SLICE_TIMEOUT_MS,
  WORKFLOW_MAX_CODE_BYTES,
  WORKFLOW_MAX_OUTPUT_BYTES,
  WORKFLOW_MAX_STEPS,
  type WorkflowStepRecord,
  type WorkflowWaitState,
} from '../shared/workflows'
import { logger } from './log'
import type { BotProfileIdentity, ToolActor, ToolAuditSink, ToolCatalog } from './toolCatalog'

const log = logger('workflow-sandbox')

const SANDBOX_MEMORY_LIMIT_BYTES = 32 * 1024 * 1024
const SANDBOX_MAX_STACK_BYTES = 256 * 1024

/** Deterministic intrinsic mask: omits Date and Performance (eval/Function are removed in prelude after compile). */
const WORKFLOW_INTRINSICS = Intrinsics.ALL & ~Intrinsics.DATE & ~Intrinsics.PERFORMANCE

let cachedWasmBytes: Promise<Uint8Array> | null = null

/** Load `quickjs-wasi/quickjs.wasm` bytes once per process. */
export function loadWorkflowWasmBytes(): Promise<Uint8Array> {
  if (!cachedWasmBytes) {
    const req = createRequire(import.meta.url)
    const wasmPath = req.resolve('quickjs-wasi/quickjs.wasm')
    cachedWasmBytes = readFile(wasmPath)
      .then((buf) => new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
      .catch((error) => {
        cachedWasmBytes = null
        throw error
      })
  }
  return cachedWasmBytes
}

export interface WorkflowJournalMeta {
  /** Maps `${scope}:${localIdx}` -> persisted `workflow_steps.seq`. */
  scopeSeq: Record<string, number>
  /** Deterministic `ctx.now()` values keyed by `${scope}:now:${idx}`. */
  nowValues: Record<string, number>
  /** Deterministic `ctx.random()` values keyed by `${scope}:random:${idx}`. */
  randomValues: Record<string, number>
  /** Highest allocated `seq` across the run. */
  nextSeq: number
}

export function emptyWorkflowJournalMeta(): WorkflowJournalMeta {
  return {
    scopeSeq: {},
    nowValues: {},
    randomValues: {},
    nextSeq: 0,
  }
}

export function parseWorkflowJournalMeta(raw: unknown): WorkflowJournalMeta {
  if (typeof raw !== 'string' || !raw.trim()) return emptyWorkflowJournalMeta()
  try {
    const parsed = JSON.parse(raw) as Partial<WorkflowJournalMeta>
    return {
      scopeSeq: parsed && typeof parsed.scopeSeq === 'object' && parsed.scopeSeq ? { ...parsed.scopeSeq } : {},
      nowValues: parsed && typeof parsed.nowValues === 'object' && parsed.nowValues ? { ...parsed.nowValues } : {},
      randomValues:
        parsed && typeof parsed.randomValues === 'object' && parsed.randomValues ? { ...parsed.randomValues } : {},
      nextSeq: typeof parsed.nextSeq === 'number' && Number.isFinite(parsed.nextSeq) ? Math.max(0, Math.floor(parsed.nextSeq)) : 0,
    }
  } catch {
    return emptyWorkflowJournalMeta()
  }
}

export interface WorkflowValidationResult {
  valid: boolean
  error?: string
}

/** Validate workflow JS code size and syntax inside QuickJS without executing it. */
export async function validateWorkflowCode(
  code: string,
  options: { maxCodeBytes?: number } = {},
): Promise<WorkflowValidationResult> {
  if (typeof code !== 'string' || !code.trim()) {
    return { valid: false, error: 'Workflow code must be a non-empty JavaScript string.' }
  }
  const maxBytes = options.maxCodeBytes ?? WORKFLOW_MAX_CODE_BYTES
  const byteLength = Buffer.byteLength(code, 'utf8')
  if (byteLength > maxBytes) {
    return {
      valid: false,
      error: `Workflow code exceeds maximum size (${byteLength} bytes > ${maxBytes} bytes).`,
    }
  }

  const wasm = await loadWorkflowWasmBytes()
  const vm = await QuickJS.create({
    wasm,
    intrinsics: WORKFLOW_INTRINSICS,
    memoryLimit: SANDBOX_MEMORY_LIMIT_BYTES,
    maxStackSize: SANDBOX_MAX_STACK_BYTES,
  })
  try {
    const wrapped = `async function __workflow_main__(ctx, input) {\n${code}\n}`
    vm.compile(wrapped, 'workflow.js')
    return { valid: true }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { valid: false, error: `JavaScript syntax error: ${message}` }
  } finally {
    vm.dispose()
  }
}

export interface WorkflowSliceLimits {
  codeMaxBytes?: number
  outputMaxBytes?: number
  sliceTimeoutMs?: number
  maxSteps?: number
}

export interface WorkflowJournalPersistence {
  steps: Map<number, WorkflowStepRecord>
  meta: WorkflowJournalMeta
  upsertStep(step: WorkflowStepRecord): void
  saveMeta(meta: WorkflowJournalMeta): void
}

export interface ExecuteWorkflowSliceOptions {
  runId: string
  workflowId: string
  workflowName: string
  revision: number
  code: string
  input: unknown
  permissions: readonly string[]
  toolCatalog: ToolCatalog
  actor: ToolActor
  botId?: string
  botName?: string
  homeDir?: string
  profileIdentity: BotProfileIdentity
  auditSink?: ToolAuditSink
  journal: WorkflowJournalPersistence
  /** Optional pending `waitFor` event candidate to evaluate against the guest predicate. */
  pendingEventCandidate?: {
    waitSeq: number
    topic: string
    eventSeq: number | null
    payload: unknown
    at: number
  } | null
  /** Optional `waitFor` step seq that timed out. */
  waitForTimedOutSeq?: number | null
  now?: () => number
  random?: () => number
  limits?: WorkflowSliceLimits
  signal?: AbortSignal
}

export type WorkflowSliceOutcome =
  | { status: 'succeeded'; output: unknown }
  | { status: 'suspended'; waitState: WorkflowWaitState; keepExistingWait?: boolean }
  | { status: 'aborted'; reason: string }
  | { status: 'failed'; error: string }

function parseSleepTarget(msOrIso: unknown, currentNow: number): { ok: true; resumeAt: number } | { ok: false; error: string } {
  if (typeof msOrIso === 'number') {
    if (!Number.isFinite(msOrIso) || msOrIso < 0) {
      return { ok: false, error: 'ctx.sleep(ms) requires a non-negative finite number of milliseconds.' }
    }
    return { ok: true, resumeAt: currentNow + Math.floor(msOrIso) }
  }
  if (typeof msOrIso === 'string' && msOrIso.trim()) {
    const parsed = Date.parse(msOrIso.trim())
    if (!Number.isFinite(parsed)) {
      return { ok: false, error: `ctx.sleep(iso) received an invalid ISO-8601 timestamp: "${msOrIso}".` }
    }
    return { ok: true, resumeAt: Math.max(currentNow, Math.floor(parsed)) }
  }
  return { ok: false, error: 'ctx.sleep expects a non-negative duration in milliseconds or an ISO-8601 timestamp string.' }
}

function assertOutputSize(serialized: string, maxBytes: number, label: string): void {
  const bytes = Buffer.byteLength(serialized, 'utf8')
  if (bytes > maxBytes) {
    throw new Error(`${label} exceeds maximum output size (${bytes} bytes > ${maxBytes} bytes).`)
  }
}

function safeJsonParse(raw: string | undefined): unknown {
  if (raw === undefined || raw === '') return undefined
  return JSON.parse(raw) as unknown
}

function shallowMatchesFilter(payload: unknown, filter: Record<string, unknown>): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false
  const rec = payload as Record<string, unknown>
  for (const [key, expected] of Object.entries(filter)) {
    if (rec[key] !== expected) return false
  }
  return true
}

const GUEST_PRELUDE = `
(function __initWorkflowSandbox__() {
  if (typeof Math === 'object' && Math !== null) {
    Object.defineProperty(Math, 'random', {
      value: function disabledMathRandom() {
        throw new Error('Math.random() is disabled in workflows for determinism. Use ctx.random() instead.');
      },
      writable: false,
      configurable: false,
    });
  }
  for (const forbidden of ['Date', 'performance', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'fetch', 'process', 'require', 'eval', 'Function']) {
    if (forbidden in globalThis) {
      try { delete globalThis[forbidden]; } catch {}
    }
  }
})();

function __createWorkflowCtx__(meta, toolDescriptors) {
  const tools = {
    call: function call(name, args) {
      if (typeof name !== 'string' || !name.trim()) {
        return Promise.reject(new Error('ctx.tools.call requires a non-empty tool name.'));
      }
      const argsJson = JSON.stringify(args === undefined ? {} : args);
      return __wf_call_tool(name, argsJson).then(function (resJson) {
        return resJson === undefined || resJson === '' ? null : JSON.parse(resJson);
      });
    },
    list: function list() {
      return toolDescriptors.map(function (t) {
        return {
          name: t.name,
          identifier: t.identifier,
          label: t.label,
          description: t.description,
          category: t.category,
          scope: t.scope,
          mutating: t.mutating,
          allowed: t.allowed,
        };
      });
    },
  };

  for (const descriptor of toolDescriptors) {
    if (descriptor.identifier !== 'call' && descriptor.identifier !== 'list') {
      tools[descriptor.identifier] = function invokeTool(args) {
        return tools.call(descriptor.name, args);
      };
    }
  }

  // Non-enumerable deprecated legacy channel aliases (camelCase & snake_case) so
  // existing workflows continue executing through identical canonical tool checks
  // without advertising legacy names via Object.keys(ctx.tools) or ctx.tools.list().
  const legacyAliases = ${JSON.stringify({
    ...LEGACY_CHANNEL_TOOL_ALIASES,
    ...LEGACY_CHANNEL_WORKFLOW_TOOL_IDENTIFIERS,
  })};
  for (const aliasName of Object.keys(legacyAliases)) {
    if (!(aliasName in tools)) {
      const canonicalName = legacyAliases[aliasName];
      Object.defineProperty(tools, aliasName, {
        value: function invokeLegacyAlias(args) {
          return tools.call(canonicalName, args);
        },
        enumerable: false,
        writable: false,
        configurable: false,
      });
    }
  }

  return {
    runId: meta.runId,
    workflowId: meta.workflowId,
    revision: meta.revision,
    input: meta.input,
    tools: tools,
    callTool: function callTool(name, args) {
      return tools.call(name, args);
    },
    now: function now() {
      return __wf_now();
    },
    random: function random() {
      return __wf_random();
    },
    searchTools: function searchTools(query) {
      return JSON.parse(__wf_search_tools(query === undefined || query === null ? '' : String(query)));
    },
    describeTool: function describeTool(name) {
      const raw = __wf_describe_tool(name === undefined || name === null ? '' : String(name));
      return raw ? JSON.parse(raw) : null;
    },
    step: async function step(name, fn, opts) {
      if (typeof name !== 'string' || !name.trim()) {
        throw new Error('ctx.step requires a non-empty step name.');
      }
      if (typeof fn !== 'function') {
        throw new Error('ctx.step requires a callback function.');
      }
      const retries = opts && typeof opts.retries === 'number' && Number.isFinite(opts.retries) && opts.retries > 0
        ? Math.floor(opts.retries)
        : 0;
      const timeoutMs = opts && typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
        ? Math.floor(opts.timeoutMs)
        : 0;
      const begin = JSON.parse(__wf_step_begin(name.trim(), retries, timeoutMs));
      if (begin.cached) {
        if (begin.failed) {
          throw new Error(begin.error || ('Step "' + name + '" failed.'));
        }
        return begin.hasResult ? JSON.parse(begin.resultJson) : undefined;
      }
      const seq = begin.seq;
      let lastError;
      for (let attempt = 1; attempt <= retries + 1; attempt++) {
        __wf_step_enter(seq, attempt, timeoutMs);
        try {
          const value = await fn();
          const serialized = JSON.stringify(value === undefined ? null : value);
          __wf_step_succeed(seq, serialized);
          return value;
        } catch (err) {
          lastError = err;
          const errMsg = err && typeof err === 'object' && 'message' in err ? String(err.message) : String(err);
          if (attempt <= retries) {
            __wf_step_retry(seq, attempt, errMsg);
          } else {
            __wf_step_fail(seq, attempt, errMsg);
            throw err;
          }
        }
      }
      throw lastError;
    },
    sleep: function sleep(msOrIso) {
      return __wf_sleep(JSON.stringify(msOrIso === undefined ? null : msOrIso)).then(function (resJson) {
        return resJson ? JSON.parse(resJson) : undefined;
      });
    },
    askUser: function askUser(prompt, opts) {
      const payload = typeof prompt === 'string'
        ? { prompt: prompt, choices: opts && opts.choices, placeholder: opts && opts.placeholder }
        : (prompt && typeof prompt === 'object' ? prompt : { prompt: String(prompt ?? '') });
      return __wf_ask_user(JSON.stringify(payload)).then(function (resJson) {
        return resJson ? JSON.parse(resJson) : undefined;
      });
    },
    waitFor: function waitFor(event, predicateOrOpts, maybeOpts) {
      if (typeof event !== 'string' || !event.trim()) {
        return Promise.reject(new Error('ctx.waitFor requires a non-empty event name or pattern.'));
      }
      let predicate = null;
      let opts = maybeOpts || {};
      if (typeof predicateOrOpts === 'function') {
        predicate = predicateOrOpts;
      } else if (predicateOrOpts && typeof predicateOrOpts === 'object') {
        if ('timeoutMs' in predicateOrOpts || 'timeout' in predicateOrOpts) {
          opts = predicateOrOpts;
        } else {
          predicate = predicateOrOpts;
        }
      }
      const timeoutMs = typeof opts.timeoutMs === 'number'
        ? opts.timeoutMs
        : (typeof opts.timeout === 'number' ? opts.timeout : null);

      return __wf_wait_for(
        event.trim(),
        typeof predicate === 'function' ? '__fn__' : JSON.stringify(predicate),
        timeoutMs === null || timeoutMs === undefined ? -1 : timeoutMs,
        typeof predicate === 'function' ? predicate : null,
      ).then(function (resJson) {
        return resJson ? JSON.parse(resJson) : undefined;
      });
    },
    log: function wfLog() {
      const parts = [];
      for (let i = 0; i < arguments.length; i++) {
        const arg = arguments[i];
        parts.push(typeof arg === 'string' ? arg : JSON.stringify(arg));
      }
      __wf_log(parts.join(' '));
    },
  };
}
`

interface PendingHostOp {
  deferred: Deferred
  promise: Promise<{ ok: true; value: string } | { ok: false; error: string }>
  settled: boolean
}

/**
 * Execute one deterministic replay/advance slice of a durable workflow inside
 * QuickJS-WASI until it succeeds, fails, suspends on a wait, or is aborted.
 */
export async function executeWorkflowSlice(options: ExecuteWorkflowSliceOptions): Promise<WorkflowSliceOutcome> {
  const now = options.now ?? Date.now
  const random = options.random ?? Math.random
  const maxCodeBytes = options.limits?.codeMaxBytes ?? WORKFLOW_MAX_CODE_BYTES
  const maxOutputBytes = options.limits?.outputMaxBytes ?? WORKFLOW_MAX_OUTPUT_BYTES
  const sliceTimeoutMs = options.limits?.sliceTimeoutMs ?? WORKFLOW_DEFAULT_SLICE_TIMEOUT_MS
  const maxSteps = options.limits?.maxSteps ?? WORKFLOW_MAX_STEPS

  const codeBytes = Buffer.byteLength(options.code, 'utf8')
  if (codeBytes > maxCodeBytes) {
    return { status: 'failed', error: `Workflow code exceeds maximum size (${codeBytes} bytes > ${maxCodeBytes} bytes).` }
  }

  if (options.signal?.aborted) {
    return { status: 'aborted', reason: 'Slice aborted before start.' }
  }

  const wasm = await loadWorkflowWasmBytes()
  const wallStart = Date.now()
  const wallDeadline = wallStart + Math.max(100, sliceTimeoutMs)

  type SuspendedWaitRecord = { waitState: WorkflowWaitState; keepExistingWait?: boolean }
  let suspendedWait: SuspendedWaitRecord | null = null
  const getSuspendedWait = (): SuspendedWaitRecord | null => suspendedWait
  let stepTimeoutDeadline: number | null = null
  let sliceTimedOut = false
  let stepTimedOut = false
  let hostFatalError: string | null = null

  const vm = await QuickJS.create({
    wasm,
    intrinsics: WORKFLOW_INTRINSICS,
    memoryLimit: SANDBOX_MEMORY_LIMIT_BYTES,
    maxStackSize: SANDBOX_MAX_STACK_BYTES,
    interruptHandler: () => {
      if (suspendedWait !== null) return true
      if (options.signal?.aborted) return true
      const currentWall = Date.now()
      if (currentWall > wallDeadline) {
        sliceTimedOut = true
        return true
      }
      if (stepTimeoutDeadline !== null && currentWall > stepTimeoutDeadline) {
        stepTimedOut = true
        return true
      }
      return false
    },
  })

  const scopeStack: string[] = ['root']
  const scopeLocalCounters = new Map<string, number>()
  const scopeNowCounters = new Map<string, number>()
  const scopeRandomCounters = new Map<string, number>()
  const pendingOps = new Set<PendingHostOp>()
  const pendingResolvers: Array<() => void> = []

  const wakeLoop = () => {
    while (pendingResolvers.length > 0) {
      pendingResolvers.shift()!()
    }
  }

  const currentScope = (): string => scopeStack[scopeStack.length - 1] ?? 'root'

  const allocateSeqForCurrentScope = (): number => {
    const scope = currentScope()
    const localIdx = scopeLocalCounters.get(scope) ?? 0
    scopeLocalCounters.set(scope, localIdx + 1)
    const key = `${scope}:${localIdx}`
    const existing = options.journal.meta.scopeSeq[key]
    if (existing !== undefined) return existing
    const nextSeq = options.journal.meta.nextSeq + 1
    if (nextSeq > maxSteps) {
      throw new Error(`Workflow run exceeded maximum step limit (${maxSteps}).`)
    }
    options.journal.meta.nextSeq = nextSeq
    options.journal.meta.scopeSeq[key] = nextSeq
    options.journal.saveMeta(options.journal.meta)
    return nextSeq
  }

  const trackHostOp = (
    deferred: Deferred,
    work: Promise<{ ok: true; value: string } | { ok: false; error: string }>,
  ): void => {
    const op: PendingHostOp = { deferred, promise: work, settled: false }
    pendingOps.add(op)
    void work.then(
      (outcome) => {
        op.settled = true
        pendingOps.delete(op)
        if (!suspendedWait && !options.signal?.aborted && !sliceTimedOut) {
          try {
            if (outcome.ok) {
              const handle = vm.newString(outcome.value)
              deferred.resolve(handle)
              handle.dispose()
            } else {
              const errHandle = vm.newError(outcome.error)
              deferred.reject(errHandle)
              errHandle.dispose()
            }
          } catch (err) {
            hostFatalError = err instanceof Error ? err.message : String(err)
          }
        }
        wakeLoop()
      },
      (err: unknown) => {
        op.settled = true
        pendingOps.delete(op)
        if (!suspendedWait && !options.signal?.aborted && !sliceTimedOut) {
          try {
            const errHandle = vm.newError(err instanceof Error ? err.message : String(err))
            deferred.reject(errHandle)
            errHandle.dispose()
          } catch (inner) {
            hostFatalError = inner instanceof Error ? inner.message : String(inner)
          }
        }
        wakeLoop()
      },
    )
  }

  const registerHostFn = (name: string, fn: (...args: JSValueHandle[]) => JSValueHandle): void => {
    const handle = vm.newFunction(name, function (...args) {
      return fn(...args)
    })
    vm.global.setProp(name, handle)
    handle.dispose()
  }

  try {
    registerHostFn('__wf_now', () => {
      const scope = currentScope()
      const idx = scopeNowCounters.get(scope) ?? 0
      scopeNowCounters.set(scope, idx + 1)
      const key = `${scope}:now:${idx}`
      let value = options.journal.meta.nowValues[key]
      if (value === undefined) {
        value = now()
        options.journal.meta.nowValues[key] = value
        options.journal.saveMeta(options.journal.meta)
      }
      return vm.newNumber(value)
    })

    registerHostFn('__wf_random', () => {
      const scope = currentScope()
      const idx = scopeRandomCounters.get(scope) ?? 0
      scopeRandomCounters.set(scope, idx + 1)
      const key = `${scope}:random:${idx}`
      let value = options.journal.meta.randomValues[key]
      if (value === undefined) {
        value = random()
        options.journal.meta.randomValues[key] = value
        options.journal.saveMeta(options.journal.meta)
      }
      return vm.newNumber(value)
    })

    registerHostFn('__wf_search_tools', (queryHandle) => {
      const query = queryHandle ? String(vm.dump(queryHandle) ?? '') : ''
      const hits = options.toolCatalog.searchWorkflowTools(query, options.permissions)
      return vm.newString(JSON.stringify(hits))
    })

    registerHostFn('__wf_describe_tool', (nameHandle) => {
      const name = nameHandle ? String(vm.dump(nameHandle) ?? '') : ''
      const desc = options.toolCatalog.describeWorkflowTool(name, options.permissions)
      return vm.newString(desc ? JSON.stringify(desc) : '')
    })

    registerHostFn('__wf_log', (msgHandle) => {
      const msg = msgHandle ? String(vm.dump(msgHandle) ?? '') : ''
      log.debug('workflow log', { runId: options.runId, workflowId: options.workflowId, msg })
      return vm.undefined
    })

    registerHostFn('__wf_step_begin', (nameHandle) => {
      const name = String(vm.dump(nameHandle) ?? 'step')
      const seq = allocateSeqForCurrentScope()
      const existing = options.journal.steps.get(seq)
      if (existing && existing.kind === 'step') {
        if (existing.status === 'succeeded') {
          const hasResult = existing.result !== undefined
          return vm.newString(
            JSON.stringify({
              cached: true,
              failed: false,
              seq,
              hasResult,
              resultJson: hasResult ? JSON.stringify(existing.result) : undefined,
            }),
          )
        }
        if (existing.status === 'failed') {
          return vm.newString(
            JSON.stringify({
              cached: true,
              failed: true,
              seq,
              error: existing.error ?? `Step "${name}" failed.`,
            }),
          )
        }
      }
      const stepRecord: WorkflowStepRecord = {
        runId: options.runId,
        seq,
        name,
        kind: 'step',
        status: 'running',
        toolName: null,
        argsSummary: null,
        result: null,
        error: null,
        attempts: existing ? existing.attempts + 1 : 1,
        startedAt: existing?.startedAt ?? now(),
        finishedAt: null,
      }
      options.journal.steps.set(seq, stepRecord)
      options.journal.upsertStep(stepRecord)
      return vm.newString(JSON.stringify({ cached: false, seq }))
    })

    registerHostFn('__wf_step_enter', (seqHandle, attemptHandle, timeoutMsHandle) => {
      const seq = Number(vm.dump(seqHandle))
      const attempt = Number(vm.dump(attemptHandle))
      const timeoutMs = Number(vm.dump(timeoutMsHandle))
      const existing = options.journal.steps.get(seq)
      if (existing) {
        const updated: WorkflowStepRecord = { ...existing, attempts: attempt, status: 'running' }
        options.journal.steps.set(seq, updated)
        options.journal.upsertStep(updated)
      }
      scopeStack.push(`step:${seq}:a${attempt}`)
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        stepTimeoutDeadline = Math.min(wallDeadline, Date.now() + timeoutMs)
      }
      return vm.undefined
    })

    registerHostFn('__wf_step_succeed', (seqHandle, resultJsonHandle) => {
      const seq = Number(vm.dump(seqHandle))
      const resultJson = String(vm.dump(resultJsonHandle) ?? 'null')
      stepTimeoutDeadline = null
      if (scopeStack.length > 1) scopeStack.pop()
      assertOutputSize(resultJson, maxOutputBytes, `Step #${seq} result`)
      const parsed = safeJsonParse(resultJson)
      const existing = options.journal.steps.get(seq)
      if (existing) {
        const updated: WorkflowStepRecord = {
          ...existing,
          status: 'succeeded',
          result: parsed,
          error: null,
          finishedAt: now(),
        }
        options.journal.steps.set(seq, updated)
        options.journal.upsertStep(updated)
      }
      return vm.undefined
    })

    registerHostFn('__wf_step_retry', (seqHandle, attemptHandle, errorHandle) => {
      const seq = Number(vm.dump(seqHandle))
      const attempt = Number(vm.dump(attemptHandle))
      const errorText = String(vm.dump(errorHandle) ?? '')
      stepTimeoutDeadline = null
      stepTimedOut = false
      if (scopeStack.length > 1) scopeStack.pop()
      const existing = options.journal.steps.get(seq)
      if (existing) {
        const updated: WorkflowStepRecord = {
          ...existing,
          attempts: attempt,
          error: errorText,
        }
        options.journal.steps.set(seq, updated)
        options.journal.upsertStep(updated)
      }
      return vm.undefined
    })

    registerHostFn('__wf_step_fail', (seqHandle, attemptHandle, errorHandle) => {
      const seq = Number(vm.dump(seqHandle))
      const attempt = Number(vm.dump(attemptHandle))
      const errorText = String(vm.dump(errorHandle) ?? '')
      stepTimeoutDeadline = null
      if (scopeStack.length > 1) scopeStack.pop()
      const existing = options.journal.steps.get(seq)
      if (existing) {
        const updated: WorkflowStepRecord = {
          ...existing,
          status: 'failed',
          attempts: attempt,
          error: errorText,
          finishedAt: now(),
        }
        options.journal.steps.set(seq, updated)
        options.journal.upsertStep(updated)
      }
      return vm.undefined
    })

    registerHostFn('__wf_call_tool', (nameHandle, argsJsonHandle) => {
      const rawName = String(vm.dump(nameHandle) ?? '').trim()
      const argsJson = String(vm.dump(argsJsonHandle) ?? '{}')
      let parsedArgs: unknown = {}
      try {
        parsedArgs = argsJson ? (JSON.parse(argsJson) as unknown) : {}
      } catch {
        parsedArgs = {}
      }

      const seq = allocateSeqForCurrentScope()
      const existing = options.journal.steps.get(seq)
      const deferred = vm.newPromise()

      if (existing && existing.kind === 'tool_call') {
        if (existing.status === 'succeeded') {
          const cachedHandle = vm.newString(JSON.stringify(existing.result ?? null))
          deferred.resolve(cachedHandle)
          cachedHandle.dispose()
          return deferred.handle
        }
        if (existing.status === 'failed') {
          const errHandle = vm.newError(existing.error ?? `Tool "${rawName}" failed.`)
          deferred.reject(errHandle)
          errHandle.dispose()
          return deferred.handle
        }
      }

      const resolved = options.toolCatalog.resolveWorkflowTool(rawName)
      const canonicalName = resolved?.name ?? canonicalizeBotToolName(rawName)
      const argsSummary = options.toolCatalog.summarizeTool(canonicalName, parsedArgs)
      const stepRecord: WorkflowStepRecord = {
        runId: options.runId,
        seq,
        name: canonicalName,
        kind: 'tool_call',
        status: 'running',
        toolName: canonicalName,
        argsSummary: argsSummary || null,
        result: null,
        error: null,
        attempts: existing ? existing.attempts + 1 : 1,
        startedAt: existing?.startedAt ?? now(),
        finishedAt: null,
      }
      options.journal.steps.set(seq, stepRecord)
      options.journal.upsertStep(stepRecord)

      const work = (async (): Promise<{ ok: true; value: string } | { ok: false; error: string }> => {
        const result = await options.toolCatalog.executeCatalogTool(
          rawName,
          parsedArgs,
          {
            actor: options.actor,
            botId: options.botId,
            botName: options.botName,
            homeDir: options.homeDir,
            profileIdentity: options.profileIdentity,
            signal: options.signal,
            auditSink: options.auditSink,
          },
          {
            allowedPermissions: options.permissions,
            enforceWorkflowEligible: true,
          },
        )

        if (result.isError) {
          const errMsg = result.text || `Tool "${canonicalName}" failed.`
          const failed: WorkflowStepRecord = {
            ...stepRecord,
            status: 'failed',
            error: errMsg,
            finishedAt: now(),
          }
          options.journal.steps.set(seq, failed)
          options.journal.upsertStep(failed)
          return { ok: false, error: errMsg }
        }

        const normalized = {
          text: result.text,
          details: result.details ?? null,
        }
        const serialized = JSON.stringify(normalized)
        const bytes = Buffer.byteLength(serialized, 'utf8')
        if (bytes > maxOutputBytes) {
          const errMsg = `Tool "${canonicalName}" output exceeds maximum size (${bytes} bytes > ${maxOutputBytes} bytes).`
          const failed: WorkflowStepRecord = {
            ...stepRecord,
            status: 'failed',
            error: errMsg,
            finishedAt: now(),
          }
          options.journal.steps.set(seq, failed)
          options.journal.upsertStep(failed)
          return { ok: false, error: errMsg }
        }

        const succeeded: WorkflowStepRecord = {
          ...stepRecord,
          status: 'succeeded',
          result: normalized,
          error: null,
          finishedAt: now(),
        }
        options.journal.steps.set(seq, succeeded)
        options.journal.upsertStep(succeeded)
        return { ok: true, value: serialized }
      })()

      trackHostOp(deferred, work)
      return deferred.handle
    })

    registerHostFn('__wf_sleep', (argJsonHandle) => {
      const argJson = String(vm.dump(argJsonHandle) ?? 'null')
      const arg = safeJsonParse(argJson)
      const seq = allocateSeqForCurrentScope()
      const existing = options.journal.steps.get(seq)
      const deferred = vm.newPromise()

      if (existing && existing.kind === 'wait') {
        if (existing.status === 'succeeded') {
          const h = vm.newString(JSON.stringify(existing.result ?? null))
          deferred.resolve(h)
          h.dispose()
          return deferred.handle
        }
        if (existing.status === 'failed') {
          const h = vm.newError(existing.error ?? 'Sleep failed.')
          deferred.reject(h)
          h.dispose()
          return deferred.handle
        }
      }

      const parsed = parseSleepTarget(arg, now())
      if (!parsed.ok) {
        const h = vm.newError(parsed.error)
        deferred.reject(h)
        h.dispose()
        return deferred.handle
      }

      const stepRecord: WorkflowStepRecord = {
        runId: options.runId,
        seq,
        name: `sleep:${typeof arg === 'string' ? arg : `${String(arg)}ms`}`,
        kind: 'wait',
        status: 'waiting',
        toolName: null,
        argsSummary: typeof arg === 'string' ? arg : `${String(arg)}ms`,
        result: null,
        error: null,
        attempts: 1,
        startedAt: existing?.startedAt ?? now(),
        finishedAt: null,
      }
      options.journal.steps.set(seq, stepRecord)
      options.journal.upsertStep(stepRecord)

      suspendedWait = {
        waitState: {
          kind: 'sleep',
          seq,
          name: stepRecord.name,
          resumeAt: parsed.resumeAt,
        },
      }
      wakeLoop()
      return deferred.handle
    })

    registerHostFn('__wf_ask_user', (payloadJsonHandle) => {
      const payload = safeJsonParse(String(vm.dump(payloadJsonHandle) ?? '{}')) as {
        prompt?: unknown
        choices?: unknown
        placeholder?: unknown
      }
      const prompt = typeof payload?.prompt === 'string' ? payload.prompt.trim() : ''
      const seq = allocateSeqForCurrentScope()
      const existing = options.journal.steps.get(seq)
      const deferred = vm.newPromise()

      if (existing && existing.kind === 'wait') {
        if (existing.status === 'succeeded') {
          const h = vm.newString(JSON.stringify(existing.result ?? null))
          deferred.resolve(h)
          h.dispose()
          return deferred.handle
        }
        if (existing.status === 'failed') {
          const h = vm.newError(existing.error ?? 'User prompt failed.')
          deferred.reject(h)
          h.dispose()
          return deferred.handle
        }
      }

      if (!prompt) {
        const h = vm.newError('ctx.askUser requires a non-empty prompt.')
        deferred.reject(h)
        h.dispose()
        return deferred.handle
      }

      const choices = Array.isArray(payload.choices)
        ? payload.choices.filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
        : undefined
      const placeholder = typeof payload.placeholder === 'string' ? payload.placeholder : undefined

      const stepRecord: WorkflowStepRecord = {
        runId: options.runId,
        seq,
        name: 'askUser',
        kind: 'wait',
        status: 'waiting',
        toolName: null,
        argsSummary: prompt.slice(0, 120),
        result: null,
        error: null,
        attempts: 1,
        startedAt: existing?.startedAt ?? now(),
        finishedAt: null,
      }
      options.journal.steps.set(seq, stepRecord)
      options.journal.upsertStep(stepRecord)

      suspendedWait = {
        waitState: {
          kind: 'askUser',
          seq,
          name: 'askUser',
          prompt,
          ...(choices && choices.length > 0 ? { choices } : {}),
          ...(placeholder ? { placeholder } : {}),
        },
      }
      wakeLoop()
      return deferred.handle
    })

    registerHostFn('__wf_wait_for', (eventHandle, filterModeHandle, timeoutMsHandle, predicateFnHandle) => {
      const eventPattern = String(vm.dump(eventHandle) ?? '').trim()
      const filterMode = String(vm.dump(filterModeHandle) ?? 'null')
      const rawTimeoutMs = Number(vm.dump(timeoutMsHandle))
      const timeoutMs = Number.isFinite(rawTimeoutMs) && rawTimeoutMs >= 0 ? Math.floor(rawTimeoutMs) : null

      const seq = allocateSeqForCurrentScope()
      const existing = options.journal.steps.get(seq)
      const deferred = vm.newPromise()

      if (existing && existing.kind === 'wait') {
        if (existing.status === 'succeeded') {
          const h = vm.newString(JSON.stringify(existing.result ?? null))
          deferred.resolve(h)
          h.dispose()
          return deferred.handle
        }
        if (existing.status === 'failed') {
          const h = vm.newError(existing.error ?? `waitFor("${eventPattern}") failed.`)
          deferred.reject(h)
          h.dispose()
          return deferred.handle
        }
      }

      if (options.waitForTimedOutSeq === seq) {
        const errMsg = `Timed out waiting for event "${eventPattern}".`
        const failedStep: WorkflowStepRecord = {
          runId: options.runId,
          seq,
          name: `waitFor:${eventPattern}`,
          kind: 'wait',
          status: 'failed',
          toolName: null,
          argsSummary: eventPattern,
          result: null,
          error: errMsg,
          attempts: 1,
          startedAt: existing?.startedAt ?? now(),
          finishedAt: now(),
        }
        options.journal.steps.set(seq, failedStep)
        options.journal.upsertStep(failedStep)
        const h = vm.newError(errMsg)
        deferred.reject(h)
        h.dispose()
        return deferred.handle
      }

      const subscriberId = `wf:${options.runId}:wait:${seq}`
      if (options.pendingEventCandidate && options.pendingEventCandidate.waitSeq === seq) {
        const candidate = options.pendingEventCandidate
        let matched = true
        if (filterMode === '__fn__' && predicateFnHandle && predicateFnHandle.isFunction) {
          const argHandle = vm.hostToHandle(candidate.payload)
          try {
            const predRes = vm.callFunction(predicateFnHandle, vm.undefined, argHandle)
            matched = predRes.toBoolean()
            predRes.dispose()
          } catch (predErr) {
            argHandle.dispose()
            const errMsg = predErr instanceof Error ? predErr.message : String(predErr)
            const failedStep: WorkflowStepRecord = {
              runId: options.runId,
              seq,
              name: `waitFor:${eventPattern}`,
              kind: 'wait',
              status: 'failed',
              toolName: null,
              argsSummary: eventPattern,
              result: null,
              error: `waitFor predicate threw: ${errMsg}`,
              attempts: 1,
              startedAt: existing?.startedAt ?? now(),
              finishedAt: now(),
            }
            options.journal.steps.set(seq, failedStep)
            options.journal.upsertStep(failedStep)
            const h = vm.newError(failedStep.error!)
            deferred.reject(h)
            h.dispose()
            return deferred.handle
          }
          argHandle.dispose()
        } else if (filterMode && filterMode !== 'null' && filterMode !== 'undefined') {
          const filterObj = safeJsonParse(filterMode)
          if (filterObj && typeof filterObj === 'object' && !Array.isArray(filterObj)) {
            matched = shallowMatchesFilter(candidate.payload, filterObj as Record<string, unknown>)
          }
        }

        if (matched) {
          const succeededStep: WorkflowStepRecord = {
            runId: options.runId,
            seq,
            name: `waitFor:${eventPattern}`,
            kind: 'wait',
            status: 'succeeded',
            toolName: null,
            argsSummary: eventPattern,
            result: candidate.payload,
            error: null,
            attempts: 1,
            startedAt: existing?.startedAt ?? now(),
            finishedAt: now(),
          }
          options.journal.steps.set(seq, succeededStep)
          options.journal.upsertStep(succeededStep)
          const h = vm.newString(JSON.stringify(candidate.payload ?? null))
          deferred.resolve(h)
          h.dispose()
          return deferred.handle
        }

        // Event did not satisfy predicate — stay waiting with the existing durable subscription.
        suspendedWait = {
          keepExistingWait: true,
          waitState: {
            kind: 'waitFor',
            seq,
            name: `waitFor:${eventPattern}`,
            event: eventPattern,
            subscriberId,
            timeoutAt: timeoutMs !== null ? now() + timeoutMs : null,
          },
        }
        wakeLoop()
        return deferred.handle
      }

      const stepRecord: WorkflowStepRecord = {
        runId: options.runId,
        seq,
        name: `waitFor:${eventPattern}`,
        kind: 'wait',
        status: 'waiting',
        toolName: null,
        argsSummary: eventPattern,
        result: null,
        error: null,
        attempts: 1,
        startedAt: existing?.startedAt ?? now(),
        finishedAt: null,
      }
      options.journal.steps.set(seq, stepRecord)
      options.journal.upsertStep(stepRecord)

      suspendedWait = {
        waitState: {
          kind: 'waitFor',
          seq,
          name: stepRecord.name,
          event: eventPattern,
          subscriberId,
          timeoutAt: timeoutMs !== null ? now() + timeoutMs : null,
        },
      }
      wakeLoop()
      return deferred.handle
    })

    // Evaluate prelude and compile workflow function.
    const preludeResult = vm.evalCode(GUEST_PRELUDE, 'workflow-prelude.js')
    preludeResult.dispose()

    const wrappedUserCode = `async function __workflow_main__(ctx, input) {\n${options.code}\n}`
    const compileResult = vm.evalCode(wrappedUserCode, 'workflow.js')
    compileResult.dispose()

    const toolDescriptors = options.toolCatalog.listWorkflowTools().map((tool) => ({
      ...tool,
      allowed: isToolAllowedByPermissions(options.permissions, tool.name, tool.category),
    }))

    const createCtxFn = vm.global.getProp('__createWorkflowCtx__')
    const metaHandle = vm.hostToHandle({
      runId: options.runId,
      workflowId: options.workflowId,
      revision: options.revision,
      input: options.input ?? {},
    })
    const descriptorsHandle = vm.hostToHandle(toolDescriptors)
    const ctxHandle = vm.callFunction(createCtxFn, vm.undefined, metaHandle, descriptorsHandle)
    metaHandle.dispose()
    descriptorsHandle.dispose()
    createCtxFn.dispose()

    const mainFn = vm.global.getProp('__workflow_main__')
    const inputHandle = vm.hostToHandle(options.input ?? {})
    const mainPromiseHandle = vm.callFunction(mainFn, vm.undefined, ctxHandle, inputHandle)
    ctxHandle.dispose()
    inputHandle.dispose()
    mainFn.dispose()

    type MainSettledRecord = { ok: true; value: unknown } | { ok: false; error: string }
    let mainSettled: MainSettledRecord | null = null
    const getMainSettled = (): MainSettledRecord | null => mainSettled
    const resolutionPromise = vm.resolvePromise(mainPromiseHandle).then((settled) => {
      if ('value' in settled) {
        try {
          const dumped = vm.dump(settled.value)
          settled.value.dispose()
          mainSettled = { ok: true, value: dumped }
        } catch (err) {
          settled.value.dispose()
          mainSettled = { ok: false, error: err instanceof Error ? err.message : String(err) }
        }
      } else {
        let message: string
        try {
          const dumped = vm.dump(settled.error)
          if (dumped instanceof Error) {
            message = dumped.message
          } else if (dumped && typeof dumped === 'object' && 'message' in dumped) {
            message = String((dumped as { message: unknown }).message)
          } else {
            message = String(dumped)
          }
        } catch {
          message = 'Workflow rejected with an unknown error.'
        }
        settled.error.dispose()
        mainSettled = { ok: false, error: message }
      }
      wakeLoop()
    })
    // Prevent unhandled rejection if aborted early before settlement.
    resolutionPromise.catch(() => undefined)

    const onAbort = () => wakeLoop()
    options.signal?.addEventListener('abort', onAbort, { once: true })

    try {
      for (;;) {
        vm.executePendingJobs()
        if (hostFatalError) {
          return { status: 'failed', error: hostFatalError }
        }
        const currentSuspended = getSuspendedWait()
        if (currentSuspended !== null) {
          return {
            status: 'suspended',
            waitState: currentSuspended.waitState,
            ...(currentSuspended.keepExistingWait ? { keepExistingWait: true } : {}),
          }
        }
        if (options.signal?.aborted) {
          return { status: 'aborted', reason: 'Workflow slice aborted.' }
        }
        if (sliceTimedOut) {
          return { status: 'failed', error: `Workflow slice timed out after ${sliceTimeoutMs}ms.` }
        }
        if (stepTimedOut) {
          return { status: 'failed', error: 'Workflow step timed out.' }
        }
        const settled = getMainSettled()
        if (settled !== null) {
          if (settled.ok) {
            const serialized = JSON.stringify(settled.value === undefined ? null : settled.value)
            const bytes = Buffer.byteLength(serialized, 'utf8')
            if (bytes > maxOutputBytes) {
              return {
                status: 'failed',
                error: `Workflow output exceeds maximum output size (${bytes} bytes > ${maxOutputBytes} bytes).`,
              }
            }
            return { status: 'succeeded', output: settled.value === undefined ? null : settled.value }
          }
          return { status: 'failed', error: settled.error }
        }

        if (pendingOps.size === 0) {
          // Give microtask queue one tick for `resolvePromise` callback to land.
          await new Promise<void>((resolve) => setImmediate(resolve))
          if (getMainSettled() !== null || getSuspendedWait() !== null || options.signal?.aborted || hostFatalError) {
            continue
          }
          // Unresolved promise with no pending host ops (deadlocked promise).
          return { status: 'failed', error: 'Workflow terminated with an unresolved promise.' }
        }

        const remainingMs = Math.max(1, wallDeadline - Date.now())
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            if (Date.now() >= wallDeadline) sliceTimedOut = true
            resolve()
          }, remainingMs)
          pendingResolvers.push(() => {
            clearTimeout(timer)
            resolve()
          })
        })
      }
    } finally {
      options.signal?.removeEventListener('abort', onAbort)
      mainPromiseHandle.dispose()
    }
  } catch (error) {
    const currentSuspended = getSuspendedWait()
    if (currentSuspended !== null) {
      return {
        status: 'suspended',
        waitState: currentSuspended.waitState,
        ...(currentSuspended.keepExistingWait ? { keepExistingWait: true } : {}),
      }
    }
    if (options.signal?.aborted) {
      return { status: 'aborted', reason: 'Workflow slice aborted.' }
    }
    if (sliceTimedOut) {
      return { status: 'failed', error: `Workflow slice timed out after ${sliceTimeoutMs}ms.` }
    }
    if (stepTimedOut) {
      return { status: 'failed', error: 'Workflow step timed out.' }
    }
    const message = error instanceof Error ? error.message : String(error)
    return { status: 'failed', error: message }
  } finally {
    vm.dispose()
  }
}
