/**
 * Profile-level Skill Library & External Skill Sources orchestration service
 * (FR-1..FR-6, FR-8, FR-10, FR-11, FR-13..FR-19, FR-22..FR-24, TR-2, TR-4, TR-9, TR-10).
 */
import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'
import { senderWindow } from './rpc'
import {
  botMessagePreview,
  normalizeSkillNameKey,
  type BotAttachmentRecord,
  type BotKnowledgeItem,
  type BotsDatabaseDegradedInfo,
} from '../shared/bots'
import {
  evaluateEffectiveSkillInclusion,
  formatSkillHandle,
  isValidBotSkillInclusionMode,
  isValidSharedSkillSourceKind,
  type BotSkillInclusionItem,
  type BotSkillInclusionMode,
  type CopyBotSkillToLibraryResult,
  type DefaultExternalSourceHint,
  type DeleteLibrarySkillResult,
  type DuplicateLibrarySkillToBotResult,
  type ExternalSkillSourceRecord,
  type ExternalSkillSourceRescanResult,
  type ExternalSkillSummary,
  type LibrarySkillDeleteImpact,
  type ProfileSkillAttachmentRecord,
  type RemoveBotSkillAmendmentResult,
  type SaveLibrarySkillInput,
  type SaveLibrarySkillResult,
  type SetSkillIncludeAllResult,
  type SharedSkillSourceKind,
  type SkillLibraryChangedEvent,
  type SkillLibraryDetailResult,
  type SkillLibraryListOptions,
  type SkillLibraryListResult,
} from '../shared/skillLibrary'
import type { ActivityEntry } from '../shared/activity'
import { extractAttachmentContent } from './botAttachmentExtractor'
import { importFileToBotAttachmentStore } from './botAttachmentStore'
import type { ImageThumbnailGenerator } from './botMedia'
import type { BotsDb } from './botsDb'
import {
  buildBotSkillInclusionsList,
  buildSkillAmendmentsList,
  buildSkillBotRefs,
  buildSkillLibrarySummaries,
  listEffectivelyIncludingBotIds,
  resolveEffectiveSkillsForBot,
  validateBotInclusionCollision,
  validateIncludeInAllBotsCollisions,
  validateManagedLibrarySkillSaveCollisions,
} from './effectiveSkills'
import {
  ExternalSkillWatcherManager,
  makeExternalSourceId,
  resolveDefaultExternalSkillsDir,
  scanExternalSkillBundle,
  scanExternalSkillSource,
} from './externalSkillSources'
import { logger } from './log'
import {
  addAttachmentsToProfileSkill,
  cleanupUnreferencedProfileAttachmentFiles,
} from './profileSkillAttachmentStore'

const log = logger('skill-library')

const DEFAULT_SOURCE_INIT_FLAG = 'external_default_source_initialized'

export interface CreateSkillLibraryServiceDeps {
  dataDir: () => string
  botHomeDir: (botId: string) => string
  ensureDb: () => BotsDb
  tryEnsureDb: () => BotsDb | null
  getDegradedInfo: () => BotsDatabaseDegradedInfo | null
  now: () => number
  platform: NodeJS.Platform
  defaultExternalSkillsDir?: string | null
  /** Disable fs.watch in tests when desired (defaults to true). */
  enableWatching?: boolean
  watcherDebounceMs?: number
  extractorBinary?: string | null
  extractorTimeoutMs?: number
  thumbnailGenerator?: ImageThumbnailGenerator
  refreshBotsAgentsMd: (botIds: readonly string[]) => Promise<void>
  broadcastKnowledge: (botId: string) => void
  broadcastAttachments: (botId: string) => void
  broadcastSkillLibrary: (event: SkillLibraryChangedEvent) => void
  recordActivity: (entry: Omit<ActivityEntry, 'id'>) => void
  trackBackgroundTask: (promise: Promise<unknown>, scopeKey: string) => void
  onBotAttachmentAdded?: (botId: string, record: BotAttachmentRecord) => void
  /** Optional lookup for active CLI Agent Templates referencing a managed library skill (for delete-impact warnings). */
  getCliAgentTemplateSkillImpact?: (skillId: number) => Array<{ id: string; name: string }>
  /** Optional lookup for active Bot Templates referencing a managed library skill (for delete-impact warnings). */
  getBotTemplateSkillImpact?: (skillId: number) => Array<{ id: string; name: string }>
}

export interface SkillLibraryMutationOptions {
  /** Skip recording the owner `User:` activity entry when invoked by an audited admin bot tool. */
  skipActivityLog?: boolean
}

export interface SkillLibraryService {
  startupInit(): Promise<void>
  listSkillLibrary(options?: SkillLibraryListOptions): Promise<SkillLibraryListResult>
  getLibrarySkillDetail(ref: { source: SharedSkillSourceKind; id: string }): Promise<SkillLibraryDetailResult | null>
  getLibraryAttachment(attachmentId: string): ProfileSkillAttachmentRecord | null
  saveLibrarySkill(
    input: SaveLibrarySkillInput,
    opts?: SkillLibraryMutationOptions,
  ): Promise<SaveLibrarySkillResult>
  setLibrarySkillIncludeInAllBots(
    ref: { source: SharedSkillSourceKind; id: string },
    includeInAllBots: boolean,
    opts?: SkillLibraryMutationOptions,
  ): Promise<SetSkillIncludeAllResult>
  getLibrarySkillDeleteImpact(skillId: number): Promise<LibrarySkillDeleteImpact | null>
  deleteLibrarySkill(
    skillId: number,
    opts?: SkillLibraryMutationOptions,
  ): Promise<DeleteLibrarySkillResult>
  listBotSkillInclusions(botId: string): Promise<BotSkillInclusionItem[]>
  setBotSkillInclusion(
    botId: string,
    ref: { source: SharedSkillSourceKind; id: string },
    mode: BotSkillInclusionMode,
    opts?: SkillLibraryMutationOptions,
  ): Promise<BotSkillInclusionItem[]>
  copyBotSkillToLibrary(
    botId: string,
    knowledgeId: number,
    options?: { name?: string },
  ): Promise<CopyBotSkillToLibraryResult>
  duplicateLibrarySkillToBot(
    botId: string,
    librarySkillId: number,
    options?: { name?: string; unlinkLibrary?: boolean },
  ): Promise<DuplicateLibrarySkillToBotResult>
  removeBotSkillAmendment(
    botId: string,
    librarySkillId: number,
    opts?: SkillLibraryMutationOptions,
  ): Promise<RemoveBotSkillAmendmentResult>
  listExternalSkillSources(): Promise<ExternalSkillSourceRecord[]>
  addExternalSkillSource(input: { rootPath: string; label?: string }): Promise<ExternalSkillSourceRecord>
  setExternalSkillSourceEnabled(sourceId: string, enabled: boolean): Promise<ExternalSkillSourceRecord>
  removeExternalSkillSource(sourceId: string): Promise<boolean>
  rescanExternalSkillSources(sourceId?: string): Promise<ExternalSkillSourceRescanResult>
  pickExternalSkillSourceFolder(): Promise<string | null>
  close(): void
}

function formatSourceLabel(rootPath: string, isDefault: boolean): string {
  if (isDefault) return '~/.agents/skills'
  const base = path.basename(rootPath)
  const parent = path.basename(path.dirname(rootPath))
  return parent ? `${parent}/${base}` : base || rootPath
}

function uniqueBotIds(ids: Iterable<string>): string[] {
  return [...new Set(ids)].filter(Boolean)
}

export function createSkillLibraryService(deps: CreateSkillLibraryServiceDeps): SkillLibraryService {
  let closed = false
  const activeProfileExtractions = new Map<string, AbortController>()
  const inFlightSourceScans = new Map<string, Promise<ExternalSkillSourceRescanResult>>()

  const defaultExternalDir = resolveDefaultExternalSkillsDir(deps.defaultExternalSkillsDir)
  const watchingEnabled = deps.enableWatching !== false

  const watcher = new ExternalSkillWatcherManager({
    debounceMs: deps.watcherDebounceMs ?? 250,
    onSourceChanged: (sourceId) => {
      if (closed) return
      void rescanSourceInternal(sourceId, { broadcast: true }).catch((error) => {
        log.warn('external skill source watcher rescan failed', { sourceId, error })
      })
    },
    onSourceError: (sourceId, errMsg) => {
      if (closed) return
      const store = deps.tryEnsureDb()
      if (!store) return
      try {
        store.skillLibrary.updateSourceScanState(sourceId, {
          lastScannedAt: deps.now(),
          lastError: errMsg,
          now: deps.now(),
        })
        deps.broadcastSkillLibrary({ reason: 'source-error', at: deps.now() })
      } catch {
        // Ignore teardown errors.
      }
    },
  })

  function abortProfileExtraction(attachmentId: string): void {
    const controller = activeProfileExtractions.get(attachmentId)
    if (controller) {
      controller.abort()
      activeProfileExtractions.delete(attachmentId)
    }
  }

  function runBackgroundProfileExtraction(record: ProfileSkillAttachmentRecord): void {
    if (closed || record.kind === 'video' || record.kind === 'audio' || record.kind === 'image') return
    if (record.extractionStatus === 'done' || record.extractionStatus === 'skipped') return
    const store = deps.tryEnsureDb()
    if (!store) return
    abortProfileExtraction(record.id)
    const controller = new AbortController()
    activeProfileExtractions.set(record.id, controller)
    try {
      store.skillLibrary.updateProfileAttachmentExtraction(record.id, {
        extractionStatus: 'extracting',
        extractionError: null,
      })
    } catch {
      activeProfileExtractions.delete(record.id)
      return
    }
    const fakeBotRecord: BotAttachmentRecord = {
      id: record.id,
      botId: 'profile-skill-library',
      messageId: null,
      storedName: record.storedName,
      storedPath: record.storedPath,
      originalPath: record.originalPath,
      originalName: record.originalName,
      mimeType: record.mimeType,
      sizeBytes: record.sizeBytes,
      kind: record.kind,
      extractionStatus: record.extractionStatus,
      extractionError: record.extractionError,
      extractedText: record.extractedText,
      imageDescription: record.imageDescription,
      createdAt: record.createdAt,
    }
    deps.trackBackgroundTask(
      extractAttachmentContent(fakeBotRecord, {
        binaryPath: deps.extractorBinary,
        timeoutMs: deps.extractorTimeoutMs,
        signal: controller.signal,
      })
        .then((result) => {
          if (activeProfileExtractions.get(record.id) === controller) {
            activeProfileExtractions.delete(record.id)
          }
          if (closed || controller.signal.aborted) return
          const db = deps.tryEnsureDb()
          if (!db || !db.skillLibrary.getProfileAttachment(record.id)) return
          db.skillLibrary.updateProfileAttachmentExtraction(record.id, {
            extractionStatus: result.status,
            extractionError: result.error ?? null,
            ...(result.text !== undefined ? { extractedText: result.text } : {}),
          })
          deps.broadcastSkillLibrary({ reason: 'attachment-extracted', at: deps.now() })
        })
        .catch((error: unknown) => {
          if (activeProfileExtractions.get(record.id) === controller) {
            activeProfileExtractions.delete(record.id)
          }
          if (closed || controller.signal.aborted) return
          const db = deps.tryEnsureDb()
          if (!db || !db.skillLibrary.getProfileAttachment(record.id)) return
          try {
            db.skillLibrary.updateProfileAttachmentExtraction(record.id, {
              extractionStatus: 'failed',
              extractionError: error instanceof Error ? error.message : String(error),
            })
            deps.broadcastSkillLibrary({ reason: 'attachment-extracted', at: deps.now() })
          } catch {
            // Ignore teardown errors.
          }
        }),
      'skill-library',
    )
  }

  function refreshWatchers(store: BotsDb): void {
    if (!watchingEnabled || closed) return
    const sources = store.skillLibrary.listSources()
    for (const src of sources) {
      if (!src.enabled) {
        watcher.unwatchSource(src.id)
        continue
      }
      const extSkills = store.skillLibrary.listExternalSkills({ sourceId: src.id })
      const extraDirs = extSkills.filter((e) => e.status !== 'missing').map((e) => e.folderPath)
      watcher.watchSource(src.id, src.rootPath, extraDirs)
    }
  }

  async function rescanSourceInternal(
    sourceId: string,
    opts: { broadcast?: boolean } = {},
  ): Promise<ExternalSkillSourceRescanResult & { uiAffectedBotIds: string[] }> {
    const existingPromise = inFlightSourceScans.get(sourceId)
    if (existingPromise) {
      const res = await existingPromise
      return { ...res, uiAffectedBotIds: res.metadataChangedBotIds }
    }

    const task = (async (): Promise<ExternalSkillSourceRescanResult & { uiAffectedBotIds: string[] }> => {
      const store = deps.tryEnsureDb()
      if (!store || closed) {
        return { sourcesScanned: 0, added: 0, updated: 0, missing: 0, metadataChangedBotIds: [], uiAffectedBotIds: [] }
      }
      const source = store.skillLibrary.getSource(sourceId)
      if (!source || !source.enabled) {
        return { sourcesScanned: 0, added: 0, updated: 0, missing: 0, metadataChangedBotIds: [], uiAffectedBotIds: [] }
      }

      const scanAt = deps.now()
      const scanRes = await scanExternalSkillSource({
        sourceId: source.id,
        rootPath: source.rootPath,
        platform: deps.platform,
      })

      if (closed) {
        return { sourcesScanned: 0, added: 0, updated: 0, missing: 0, metadataChangedBotIds: [], uiAffectedBotIds: [] }
      }

      const freshStore = deps.tryEnsureDb()
      if (!freshStore) {
        return { sourcesScanned: 0, added: 0, updated: 0, missing: 0, metadataChangedBotIds: [], uiAffectedBotIds: [] }
      }

      let added = 0
      let updated = 0
      let missing = 0
      const metadataAffectedBots = new Set<string>()
      const uiAffectedBots = new Set<string>()
      let anyChange = false

      if (!scanRes.ok) {
        freshStore.skillLibrary.updateSourceScanState(source.id, {
          lastScannedAt: scanAt,
          lastError: scanRes.error,
          now: scanAt,
        })
        const newlyMissing = freshStore.skillLibrary.markExternalSkillsMissingExcept(
          source.id,
          new Set<string>(),
          scanRes.error ?? 'Source folder is currently unavailable.',
          scanAt,
        )
        missing += newlyMissing.length
        if (newlyMissing.length > 0 || source.lastError !== scanRes.error) {
          anyChange = true
        }
        for (const m of newlyMissing) {
          for (const b of listEffectivelyIncludingBotIds(freshStore, 'external', m.id, m.includeInAllBots)) {
            metadataAffectedBots.add(b.id)
            uiAffectedBots.add(b.id)
          }
        }
      } else {
        freshStore.skillLibrary.updateSourceScanState(source.id, {
          lastScannedAt: scanAt,
          lastError: null,
          now: scanAt,
        })
        if (source.lastError !== null) anyChange = true

        const presentRelPaths = new Set<string>()
        for (const bundle of scanRes.bundles) {
          presentRelPaths.add(bundle.relativePath)
          const up = freshStore.skillLibrary.upsertExternalSkill({
            id: bundle.id,
            sourceId: source.id,
            relativePath: bundle.relativePath,
            folderPath: bundle.folderPath,
            skillMdPath: bundle.skillMdPath,
            name: bundle.name,
            description: bundle.description,
            content: bundle.content,
            status: bundle.status,
            validationError: bundle.validationError,
            contentHash: bundle.contentHash,
            manifest: bundle.manifest,
            fileCount: bundle.fileCount,
            scriptCount: bundle.scriptCount,
            manifestTruncated: bundle.manifestTruncated,
            now: scanAt,
          })
          if (up.created) {
            added++
            anyChange = true
          } else if (up.metadataChanged || up.availabilityChanged || up.manifestChanged) {
            updated++
            anyChange = true
          }
          if (up.metadataChanged || up.availabilityChanged || up.manifestChanged) {
            const botsForSkill = listEffectivelyIncludingBotIds(
              freshStore,
              'external',
              up.skill.id,
              up.skill.includeInAllBots,
            )
            for (const b of botsForSkill) {
              uiAffectedBots.add(b.id)
              // Only refresh AGENTS.md when SKILL.md metadata/content or availability changed (NOT file-only changes; FR-19, FR-24).
              if (up.metadataChanged || up.availabilityChanged) {
                metadataAffectedBots.add(b.id)
              }
            }
          }
        }

        const newlyMissing = freshStore.skillLibrary.markExternalSkillsMissingExcept(
          source.id,
          presentRelPaths,
          'Skill folder is no longer present on disk.',
          scanAt,
        )
        missing += newlyMissing.length
        if (newlyMissing.length > 0) anyChange = true
        for (const m of newlyMissing) {
          for (const b of listEffectivelyIncludingBotIds(freshStore, 'external', m.id, m.includeInAllBots)) {
            metadataAffectedBots.add(b.id)
            uiAffectedBots.add(b.id)
          }
        }

        if (watchingEnabled && !closed) {
          const extraDirs = scanRes.bundles.map((b) => b.folderPath)
          watcher.watchSource(source.id, source.rootPath, extraDirs)
        }
      }

      const metadataChangedBotIds = uniqueBotIds(metadataAffectedBots)
      if (metadataChangedBotIds.length > 0) {
        await deps.refreshBotsAgentsMd(metadataChangedBotIds)
      }
      const uiAffectedBotIds = uniqueBotIds(uiAffectedBots)
      if (opts.broadcast && (anyChange || uiAffectedBotIds.length > 0)) {
        for (const botId of uiAffectedBotIds) {
          deps.broadcastKnowledge(botId)
        }
        deps.broadcastSkillLibrary({
          reason: 'external-rescan',
          at: deps.now(),
          ...(uiAffectedBotIds.length > 0 ? { affectedBotIds: uiAffectedBotIds } : {}),
        })
      }

      return {
        sourcesScanned: 1,
        added,
        updated,
        missing,
        metadataChangedBotIds,
        uiAffectedBotIds,
      }
    })()

    inFlightSourceScans.set(sourceId, task)
    try {
      return await task
    } finally {
      if (inFlightSourceScans.get(sourceId) === task) {
        inFlightSourceScans.delete(sourceId)
      }
    }
  }

  function computeDefaultSourceHint(store: BotsDb | null): DefaultExternalSourceHint | null {
    if (!defaultExternalDir) return null
    const exists = existsSync(defaultExternalDir)
    const registered = store ? Boolean(store.skillLibrary.getSourceByPath(defaultExternalDir)) : false
    return { rootPath: defaultExternalDir, exists, registered }
  }

  /** Read-only fallback listing of external skills when `bots.sqlite` is degraded (FR-23). */
  async function degradedReadOnlyExternalList(options?: SkillLibraryListOptions): Promise<SkillLibraryListResult> {
    const degraded = deps.getDegradedInfo()
    const external: ExternalSkillSummary[] = []
    const sources: ExternalSkillSourceRecord[] = []
    const scanAt = deps.now()

    if (defaultExternalDir && existsSync(defaultExternalDir) && options?.kind !== 'managed') {
      const sourceId = makeExternalSourceId(defaultExternalDir)
      const label = formatSourceLabel(defaultExternalDir, true)
      const res = await scanExternalSkillSource({
        sourceId,
        rootPath: defaultExternalDir,
        platform: deps.platform,
      })
      const q = options?.query?.trim().toLowerCase() ?? ''
      let validCount = 0
      let invalidCount = 0
      for (const b of res.bundles) {
        if (b.status === 'valid') validCount++
        else invalidCount++
        if (
          q &&
          !(b.name ?? '').toLowerCase().includes(q) &&
          !(b.description ?? '').toLowerCase().includes(q) &&
          !b.relativePath.toLowerCase().includes(q)
        ) {
          continue
        }
        external.push({
          source: 'external',
          id: b.id,
          handle: formatSkillHandle('external', b.id),
          sourceId,
          sourceLabel: label,
          sourceEnabled: true,
          relativePath: b.relativePath,
          folderPath: b.folderPath,
          skillMdPath: b.skillMdPath,
          name: b.name,
          description: b.description,
          status: b.status,
          validationError: b.validationError,
          fileCount: b.fileCount,
          scriptCount: b.scriptCount,
          manifestTruncated: b.manifestTruncated,
          includeInAllBots: false,
          effectiveBotCount: 0,
          explicitIncludeCount: 0,
          optedOutBotCount: 0,
          conflicts: [],
          discoveredAt: scanAt,
          updatedAt: scanAt,
          lastSeenAt: scanAt,
        })
      }
      sources.push({
        id: sourceId,
        rootPath: defaultExternalDir,
        label,
        isDefault: true,
        enabled: true,
        lastScannedAt: scanAt,
        lastError: res.error,
        skillCount: res.bundles.length,
        validCount,
        invalidCount,
        missingCount: 0,
        createdAt: scanAt,
        updatedAt: scanAt,
      })
    }

    return {
      managed: [],
      external,
      sources,
      defaultSourceHint: computeDefaultSourceHint(null),
      degraded: true,
      degradedMessage: degraded?.message ?? 'Bots database is unavailable (read-only external view).',
    }
  }

  let startupPromise: Promise<void> | null = null
  const ensureStartupReady = (): Promise<void> => {
    if (closed) return Promise.resolve()
    if (!startupPromise) {
      startupPromise = (async () => {
        if (closed) return
        const store = deps.tryEnsureDb()
        if (!store) return

        // Auto-register `~/.agents/skills` once when present on disk (FR-17).
        if (defaultExternalDir) {
          const alreadyInit = store.skillLibrary.getUiFlag(DEFAULT_SOURCE_INIT_FLAG) === '1'
          const existingDefault = store.skillLibrary.getSourceByPath(defaultExternalDir)
          if (!alreadyInit && !existingDefault) {
            const st = await fs.stat(defaultExternalDir).catch(() => null)
            if (st?.isDirectory()) {
              const nowMs = deps.now()
              store.skillLibrary.upsertSource({
                id: makeExternalSourceId(defaultExternalDir),
                rootPath: defaultExternalDir,
                label: formatSourceLabel(defaultExternalDir, true),
                isDefault: true,
                enabled: true,
                now: nowMs,
              })
              store.skillLibrary.setUiFlag(DEFAULT_SOURCE_INIT_FLAG, '1', nowMs)
            }
          }
        }

        const sources = store.skillLibrary.listSources()
        for (const src of sources) {
          if (!src.enabled || closed) continue
          await rescanSourceInternal(src.id, { broadcast: false }).catch((error) => {
            log.warn('startup scan failed for external skill source', { sourceId: src.id, error })
          })
        }
        if (!closed) {
          const fresh = deps.tryEnsureDb()
          if (fresh) refreshWatchers(fresh)
        }
      })()
    }
    return startupPromise
  }

  return {
    async startupInit() {
      await ensureStartupReady()
    },

    async listSkillLibrary(options = {}) {
      await ensureStartupReady()
      const store = deps.tryEnsureDb()
      if (!store) {
        if (deps.getDegradedInfo()) {
          return degradedReadOnlyExternalList(options)
        }
        // Trigger ensureDb so standard open/degraded error path runs if needed.
        const opened = deps.tryEnsureDb()
        if (!opened) return degradedReadOnlyExternalList(options)
      }
      const db = deps.tryEnsureDb()
      if (!db) return degradedReadOnlyExternalList(options)
      const built = buildSkillLibrarySummaries(db, options)
      return {
        ...built,
        defaultSourceHint: computeDefaultSourceHint(db),
        degraded: false,
        degradedMessage: null,
      }
    },

    getLibraryAttachment(attachmentId: string): ProfileSkillAttachmentRecord | null {
      const store = deps.tryEnsureDb()
      if (!store) return null
      return store.skillLibrary.getProfileAttachment(attachmentId)
    },

    async getLibrarySkillDetail(ref) {
      await ensureStartupReady()
      if (!isValidSharedSkillSourceKind(ref.source)) {
        throw new Error(`Invalid skill source: ${String(ref.source)}`)
      }
      const store = deps.tryEnsureDb()
      if (!store) {
        // Degraded read-only external detail fallback (FR-23).
        if (ref.source === 'external' && defaultExternalDir && existsSync(defaultExternalDir)) {
          const sourceId = makeExternalSourceId(defaultExternalDir)
          const scan = await scanExternalSkillSource({
            sourceId,
            rootPath: defaultExternalDir,
            platform: deps.platform,
          })
          const found = scan.bundles.find((b) => b.id === ref.id)
          if (!found) return null
          const nowMs = deps.now()
          const label = formatSourceLabel(defaultExternalDir, true)
          const sourceInfo: ExternalSkillSourceRecord = {
            id: sourceId,
            rootPath: defaultExternalDir,
            label,
            isDefault: true,
            enabled: true,
            lastScannedAt: nowMs,
            lastError: scan.error,
            skillCount: scan.bundles.length,
            validCount: scan.bundles.filter((b) => b.status === 'valid').length,
            invalidCount: scan.bundles.filter((b) => b.status === 'invalid').length,
            missingCount: 0,
            createdAt: nowMs,
            updatedAt: nowMs,
          }
          return {
            source: 'external',
            skill: {
              source: 'external',
              id: found.id,
              handle: formatSkillHandle('external', found.id),
              sourceId,
              sourceLabel: label,
              sourceEnabled: true,
              relativePath: found.relativePath,
              folderPath: found.folderPath,
              skillMdPath: found.skillMdPath,
              name: found.name,
              description: found.description,
              status: found.status,
              validationError: found.validationError,
              fileCount: found.fileCount,
              scriptCount: found.scriptCount,
              manifestTruncated: found.manifestTruncated,
              includeInAllBots: false,
              effectiveBotCount: 0,
              explicitIncludeCount: 0,
              optedOutBotCount: 0,
              conflicts: [],
              discoveredAt: nowMs,
              updatedAt: nowMs,
              lastSeenAt: nowMs,
            },
            content: found.content,
            files: found.manifest,
            scripts: found.manifest.filter((f) => f.isScript),
            sourceInfo,
            bots: [],
          }
        }
        return null
      }

      if (ref.source === 'library') {
        const numericId = Number(ref.id)
        if (!Number.isInteger(numericId) || numericId <= 0) return null
        const built = buildSkillLibrarySummaries(store, { kind: 'managed' })
        const summary = built.managed.find((s) => s.id === numericId)
        if (!summary) return null
        const attachments = store.skillLibrary.listProfileAttachments(numericId)
        const bots = buildSkillBotRefs(store, 'library', String(numericId), summary.includeInAllBots)
        const amendments = buildSkillAmendmentsList(store, numericId, summary.includeInAllBots)
        return {
          source: 'library',
          skill: summary,
          attachments,
          bots,
          amendments,
        }
      }

      const row = store.skillLibrary.getExternalSkill(ref.id)
      if (!row) return null
      const sourceRow = store.skillLibrary.getSource(row.sourceId)
      if (!sourceRow) return null

      // Refresh file manifest & content from disk when accessible so detail view always shows fresh files (FR-19, FR-20).
      let content = row.content
      let files = row.manifest
      if (row.status !== 'missing' && existsSync(row.folderPath)) {
        const fresh = await scanExternalSkillBundle({
          sourceId: row.sourceId,
          sourceRootReal: sourceRow.rootPath,
          relativePath: row.relativePath,
          folderPath: row.folderPath,
          platform: deps.platform,
        })
        content = fresh.content
        files = fresh.manifest
      }

      const built = buildSkillLibrarySummaries(store, { kind: 'external', sourceId: row.sourceId })
      const summary = built.external.find((s) => s.id === row.id)
      const sourceInfo = built.sources.find((s) => s.id === row.sourceId)
      if (!summary || !sourceInfo) return null
      const bots = buildSkillBotRefs(store, 'external', row.id, row.includeInAllBots)
      return {
        source: 'external',
        skill: summary,
        content,
        files,
        scripts: files.filter((f) => f.isScript),
        sourceInfo,
        bots,
      }
    },

    async saveLibrarySkill(
      input: SaveLibrarySkillInput,
      mutationOpts?: SkillLibraryMutationOptions,
    ): Promise<SaveLibrarySkillResult> {
      const store = deps.ensureDb()
      const startedAt = deps.now()
      const isEdit = input.id !== undefined

      const { upsertResult, affectedBotIds, affectedBotNames, botsToRefreshForAgentsMd } =
        store.skillLibrary.runInTransaction(() => {
          const existing = isEdit ? store.skillLibrary.getProfileSkill(input.id!) : null
          if (isEdit && !existing) {
            throw new Error(`Library skill #${input.id} was not found.`)
          }
          const nextName = (input.name ?? '').trim()
          const nextIncludeAll =
            input.includeInAllBots !== undefined
              ? Boolean(input.includeInAllBots)
              : (existing?.includeInAllBots ?? false)
          const isRename = Boolean(existing && normalizeSkillNameKey(existing.name) !== normalizeSkillNameKey(nextName))

          const previouslyIncluded = existing
            ? listEffectivelyIncludingBotIds(store, 'library', String(existing.id), existing.includeInAllBots)
            : []

          const collisionCheck = validateManagedLibrarySkillSaveCollisions(store, {
            editingSkillId: existing?.id,
            nextName,
            nextIncludeInAllBots: nextIncludeAll,
            isRename,
          })
          if (!collisionCheck.ok) {
            throw new Error(collisionCheck.error)
          }

          const res = store.skillLibrary.upsertProfileSkill({
            id: input.id,
            name: input.name,
            description: input.description,
            content: input.content,
            includeInAllBots: nextIncludeAll,
            removeAttachmentIds: input.removeAttachmentIds,
            now: startedAt,
            rejectDuplicateName: !isEdit,
          })

          const unionIds = uniqueBotIds([
            ...previouslyIncluded.map((b) => b.id),
            ...collisionCheck.affectedBotIds,
          ])
          const botsById = new Map(store.listBots().map((b) => [b.id, b.name]))
          const unionNames = unionIds.map((id) => botsById.get(id) ?? id)

          return {
            upsertResult: res,
            affectedBotIds: unionIds,
            affectedBotNames: unionNames,
            // FR-5: only rewrite AGENTS.md when metadata/content or includeInAllBots changed (attachment-only skips rewrite).
            botsToRefreshForAgentsMd: res.metadataChanged || res.includeInAllBotsChanged ? unionIds : [],
          }
        })

      if (upsertResult.removedAttachments.length > 0) {
        for (const att of upsertResult.removedAttachments) abortProfileExtraction(att.id)
        await cleanupUnreferencedProfileAttachmentFiles(store, upsertResult.removedAttachments)
      }

      let addedAttachments: ProfileSkillAttachmentRecord[] = []
      if (input.addAttachments?.length) {
        const addedRes = await addAttachmentsToProfileSkill({
          dataDir: deps.dataDir(),
          skillId: upsertResult.skill.id,
          attachments: input.addAttachments,
          store,
          thumbnailGenerator: deps.thumbnailGenerator,
          now: deps.now,
        })
        addedAttachments = addedRes.added
        for (const att of addedAttachments) {
          runBackgroundProfileExtraction(att)
        }
      }

      if (botsToRefreshForAgentsMd.length > 0) {
        await deps.refreshBotsAgentsMd(botsToRefreshForAgentsMd)
      }

      for (const botId of affectedBotIds) {
        deps.broadcastKnowledge(botId)
      }
      deps.broadcastSkillLibrary({
        reason: isEdit ? 'library-skill-updated' : 'library-skill-created',
        at: deps.now(),
        affectedBotIds,
      })

      const detailParts = [
        `${isEdit ? 'Updated' : 'Created'} library skill "${upsertResult.skill.name}" (library:${upsertResult.skill.id})`,
      ]
      if (addedAttachments.length > 0) {
        detailParts.push(`added attachments: ${addedAttachments.map((a) => a.originalName).join(', ')}`)
      }
      if (upsertResult.removedAttachments.length > 0) {
        detailParts.push(`removed attachments: ${upsertResult.removedAttachments.map((a) => a.originalName).join(', ')}`)
      }
      if (affectedBotNames.length > 0) {
        detailParts.push(`affected bots: ${affectedBotNames.join(', ')}`)
      }
      if (!mutationOpts?.skipActivityLog) {
        deps.recordActivity({
          scope: 'bot',
          botId: null,
          repoPath: null,
          at: startedAt,
          label: isEdit ? 'User: Edit library skill' : 'User: Create library skill',
          detail: detailParts.join('; '),
          durationMs: Math.max(0, deps.now() - startedAt),
          ok: true,
          error: '',
        })
      }

      const summary = buildSkillLibrarySummaries(store, { kind: 'managed' }).managed.find(
        (s) => s.id === upsertResult.skill.id,
      )!
      return {
        skill: summary,
        affectedBotIds,
        affectedBotNames,
      }
    },

    async setLibrarySkillIncludeInAllBots(
      ref,
      includeInAllBots,
      mutationOpts?: SkillLibraryMutationOptions,
    ): Promise<SetSkillIncludeAllResult> {
      if (!isValidSharedSkillSourceKind(ref.source)) {
        throw new Error(`Invalid skill source: ${String(ref.source)}`)
      }
      const store = deps.ensureDb()
      const startedAt = deps.now()

      const { skillName, affectedBotIds, affectedBotNames } = store.skillLibrary.runInTransaction(() => {
        let currentName = ''
        let currentIncludeAll = false

        if (ref.source === 'library') {
          const idNum = Number(ref.id)
          const row = store.skillLibrary.getProfileSkill(idNum)
          if (!row) throw new Error(`Library skill #${ref.id} was not found.`)
          currentName = row.name
          currentIncludeAll = row.includeInAllBots
        } else {
          const row = store.skillLibrary.getExternalSkill(ref.id)
          if (!row) throw new Error(`External skill "${ref.id}" was not found.`)
          if (includeInAllBots) {
            const src = store.skillLibrary.getSource(row.sourceId)
            if (!src || !src.enabled) {
              throw new Error('Cannot enable Include in all bots while this external skill’s source is disabled.')
            }
            if (row.status !== 'valid' || !row.name) {
              throw new Error(
                `Cannot enable Include in all bots for invalid or missing external skill: ${row.validationError ?? row.relativePath}.`,
              )
            }
          }
          currentName = row.name ?? row.relativePath
          currentIncludeAll = row.includeInAllBots
        }

        if (currentIncludeAll === includeInAllBots) {
          return { skillName: currentName, affectedBotIds: [] as string[], affectedBotNames: [] as string[] }
        }

        let changedIds: string[] = []
        let changedNames: string[] = []

        if (includeInAllBots) {
          const check = validateIncludeInAllBotsCollisions(store, ref.source, ref.id, currentName)
          if (!check.ok) {
            throw new Error(check.error)
          }
          changedIds = check.newlyAffectedBotIds
          changedNames = check.newlyAffectedBotNames
        } else {
          // Turning OFF removes only inherited inclusions (bots with mode === 'inherit'); explicit include/exclude stay intact (FR-14).
          const incRows = store.skillLibrary.listInclusionsForSkill(ref.source, ref.id)
          const modeByBot = new Map(incRows.map((r) => [r.botId, r.mode]))
          for (const bot of store.listBots()) {
            const mode = modeByBot.get(bot.id) ?? 'inherit'
            if (mode === 'inherit') {
              changedIds.push(bot.id)
              changedNames.push(bot.name)
            }
          }
        }

        if (ref.source === 'library') {
          store.skillLibrary.setProfileSkillIncludeInAllBots(Number(ref.id), includeInAllBots, startedAt)
        } else {
          store.skillLibrary.setExternalSkillIncludeInAllBots(ref.id, includeInAllBots, startedAt)
        }

        return { skillName: currentName, affectedBotIds: changedIds, affectedBotNames: changedNames }
      })

      if (affectedBotIds.length > 0) {
        await deps.refreshBotsAgentsMd(affectedBotIds)
        for (const botId of affectedBotIds) {
          deps.broadcastKnowledge(botId)
        }
      }
      deps.broadcastSkillLibrary({
        reason: 'include-in-all-bots-changed',
        at: deps.now(),
        affectedBotIds,
      })

      if (!mutationOpts?.skipActivityLog) {
        deps.recordActivity({
          scope: 'bot',
          botId: null,
          repoPath: null,
          at: startedAt,
          label: includeInAllBots
            ? 'User: Enable skill Include in all bots'
            : 'User: Disable skill Include in all bots',
          detail: `${includeInAllBots ? 'Enabled' : 'Disabled'} Include in all bots for ${ref.source} skill "${skillName}" (${ref.source}:${ref.id})${affectedBotNames.length > 0 ? `; affected bots: ${affectedBotNames.join(', ')}` : ''}`,
          durationMs: Math.max(0, deps.now() - startedAt),
          ok: true,
          error: '',
        })
      }

      return {
        source: ref.source,
        id: ref.id,
        includeInAllBots,
        affectedBotIds,
        affectedBotNames,
      }
    },

    async getLibrarySkillDeleteImpact(skillId: number): Promise<LibrarySkillDeleteImpact | null> {
      const store = deps.ensureDb()
      const skill = store.skillLibrary.getProfileSkill(skillId)
      if (!skill) return null
      const effectiveBots = listEffectivelyIncludingBotIds(
        store,
        'library',
        String(skill.id),
        skill.includeInAllBots,
      )
      const attachments = store.skillLibrary.listProfileAttachments(skill.id)
      const amendments = store.skillLibrary.listAmendmentsForSkill(skill.id)
      const botsById = new Map(store.listBots().map((b) => [b.id, b.name]))
      const amendedBotNames = amendments.map((am) => botsById.get(am.botId) ?? am.botId)
      const referencingTemplates = deps.getCliAgentTemplateSkillImpact?.(skill.id) ?? []
      const referencingBotTemplates = deps.getBotTemplateSkillImpact?.(skill.id) ?? []
      return {
        skillId: skill.id,
        skillName: skill.name,
        effectiveBotCount: effectiveBots.length,
        effectiveBots,
        attachmentCount: attachments.length,
        amendmentCount: amendments.length,
        amendedBotNames,
        cliAgentTemplateCount: referencingTemplates.length,
        cliAgentTemplateNames: referencingTemplates.map((t) => t.name),
        botTemplateCount: referencingBotTemplates.length,
        botTemplateNames: referencingBotTemplates.map((t) => t.name),
      }
    },

    async deleteLibrarySkill(
      skillId: number,
      mutationOpts?: SkillLibraryMutationOptions,
    ): Promise<DeleteLibrarySkillResult> {
      const store = deps.ensureDb()
      const startedAt = deps.now()

      const existing = store.skillLibrary.getProfileSkill(skillId)
      if (!existing) {
        return { deleted: false, detachedBotIds: [], detachedBotNames: [] }
      }
      const effectiveBots = listEffectivelyIncludingBotIds(
        store,
        'library',
        String(existing.id),
        existing.includeInAllBots,
      )
      const amendedBotIds = store.skillLibrary.listAmendmentsForSkill(skillId).map((am) => am.botId)
      const deleted = store.skillLibrary.deleteProfileSkill(skillId)
      if (!deleted) {
        return { deleted: false, detachedBotIds: [], detachedBotNames: [] }
      }

      for (const att of deleted.removedAttachments) {
        abortProfileExtraction(att.id)
      }
      await cleanupUnreferencedProfileAttachmentFiles(store, deleted.removedAttachments)

      const detachedBotIds = effectiveBots.map((b) => b.id)
      const detachedBotNames = effectiveBots.map((b) => b.name)
      const knowledgeBroadcastIds = uniqueBotIds([...detachedBotIds, ...amendedBotIds])
      if (detachedBotIds.length > 0) {
        await deps.refreshBotsAgentsMd(detachedBotIds)
      }
      for (const botId of knowledgeBroadcastIds) {
        deps.broadcastKnowledge(botId)
      }
      deps.broadcastSkillLibrary({
        reason: 'library-skill-deleted',
        at: deps.now(),
        affectedBotIds: knowledgeBroadcastIds,
      })

      if (!mutationOpts?.skipActivityLog) {
        deps.recordActivity({
          scope: 'bot',
          botId: null,
          repoPath: null,
          at: startedAt,
          label: 'User: Delete library skill',
          detail: `Deleted library skill "${deleted.skill.name}" (library:${deleted.skill.id}); detached ${detachedBotIds.length} ${detachedBotIds.length === 1 ? 'bot' : 'bots'}${detachedBotNames.length > 0 ? ` (${detachedBotNames.join(', ')})` : ''}; deleted ${deleted.removedAttachments.length} attachments`,
          durationMs: Math.max(0, deps.now() - startedAt),
          ok: true,
          error: '',
        })
      }

      return { deleted: true, detachedBotIds, detachedBotNames }
    },

    async listBotSkillInclusions(botId: string): Promise<BotSkillInclusionItem[]> {
      const store = deps.ensureDb()
      if (!store.getBot(botId)) throw new Error('That bot no longer exists.')
      return buildBotSkillInclusionsList(store, botId)
    },

    async setBotSkillInclusion(
      botId,
      ref,
      mode,
      mutationOpts?: SkillLibraryMutationOptions,
    ): Promise<BotSkillInclusionItem[]> {
      if (!isValidSharedSkillSourceKind(ref.source)) {
        throw new Error(`Invalid skill source: ${String(ref.source)}`)
      }
      if (!isValidBotSkillInclusionMode(mode)) {
        throw new Error(`Invalid inclusion mode: ${String(mode)}`)
      }
      const store = deps.ensureDb()
      const startedAt = deps.now()

      const { botName, skillName } = store.skillLibrary.runInTransaction(() => {
        const bot = store.getBot(botId)
        if (!bot) throw new Error('That bot no longer exists.')

        let name = ''
        let includeInAllBots = false

        if (ref.source === 'library') {
          const lib = store.skillLibrary.getProfileSkill(Number(ref.id))
          if (!lib) throw new Error(`Library skill #${ref.id} was not found.`)
          name = lib.name
          includeInAllBots = lib.includeInAllBots
        } else {
          const ext = store.skillLibrary.getExternalSkill(ref.id)
          if (!ext) throw new Error(`External skill "${ref.id}" was not found.`)
          const src = store.skillLibrary.getSource(ext.sourceId)
          if (mode === 'include' || (mode === 'inherit' && ext.includeInAllBots)) {
            if (!src || !src.enabled) {
              throw new Error('Cannot include an external skill whose source is disabled.')
            }
            if (ext.status !== 'valid' || !ext.name) {
              throw new Error(
                `Cannot include invalid or missing external skill: ${ext.validationError ?? ext.relativePath}.`,
              )
            }
          }
          name = ext.name ?? ext.relativePath
          includeInAllBots = ext.includeInAllBots
        }

        const willBeEffective = evaluateEffectiveSkillInclusion(includeInAllBots, mode).effective
        if (willBeEffective) {
          const collision = validateBotInclusionCollision(store, botId, ref.source, ref.id, name)
          if (!collision.ok) {
            throw new Error(collision.error)
          }
        }

        store.skillLibrary.setInclusionMode(botId, ref.source, ref.id, mode, startedAt)
        return { botName: bot.name, skillName: name }
      })

      await deps.refreshBotsAgentsMd([botId])
      deps.broadcastKnowledge(botId)
      deps.broadcastSkillLibrary({
        reason: 'bot-inclusion-changed',
        at: deps.now(),
        affectedBotIds: [botId],
      })

      if (!mutationOpts?.skipActivityLog) {
        deps.recordActivity({
          scope: 'bot',
          botId,
          repoPath: null,
          at: startedAt,
          label: 'User: Update bot skill inclusion',
          detail: `Set ${ref.source} skill "${skillName}" (${ref.source}:${ref.id}) inclusion to "${mode}" for ${botName}`,
          durationMs: Math.max(0, deps.now() - startedAt),
          ok: true,
          error: '',
        })
      }

      return buildBotSkillInclusionsList(store, botId)
    },

    async copyBotSkillToLibrary(botId, knowledgeId, options): Promise<CopyBotSkillToLibraryResult> {
      const store = deps.ensureDb()
      const startedAt = deps.now()
      const bot = store.getBot(botId)
      if (!bot) throw new Error('That bot no longer exists.')
      const localSkill = store.getKnowledge(botId, { id: knowledgeId, kind: 'skill', touch: false })
      if (!localSkill || !localSkill.name) {
        throw new Error(`Bot-local skill #${knowledgeId} was not found for this bot.`)
      }

      const targetName = (options?.name ?? localSkill.name).trim()
      const existingLib = store.skillLibrary.getProfileSkillByName(targetName)
      if (existingLib) {
        throw new Error(`A library skill named "${targetName}" already exists.`)
      }

      const created = store.skillLibrary.upsertProfileSkill({
        name: targetName,
        description: localSkill.description ?? '',
        content: localSkill.content,
        includeInAllBots: false,
        now: startedAt,
        rejectDuplicateName: true,
      })

      const localAtts = store.listAttachmentsByKnowledge(botId, localSkill.id)
      const fileInputs = localAtts
        .filter((att) => att.storedPath && existsSync(att.storedPath))
        .map((att) => ({
          path: att.storedPath,
          name: att.originalName,
        }))

      let copiedAttachments = 0
      if (fileInputs.length > 0) {
        const res = await addAttachmentsToProfileSkill({
          dataDir: deps.dataDir(),
          skillId: created.skill.id,
          attachments: fileInputs,
          store,
          thumbnailGenerator: deps.thumbnailGenerator,
          now: deps.now,
        })
        copiedAttachments = res.added.length + res.reused.length
        for (const att of res.added) runBackgroundProfileExtraction(att)
      }

      deps.broadcastSkillLibrary({
        reason: 'copied-to-library',
        at: deps.now(),
      })

      deps.recordActivity({
        scope: 'bot',
        botId,
        repoPath: null,
        at: startedAt,
        label: 'User: Copy skill to Skill Library',
        detail: `Copied local skill "${localSkill.name}" (#${localSkill.id}) from ${bot.name} to Skill Library as "${created.skill.name}" (library:${created.skill.id}; ${copiedAttachments} attachments copied)`,
        durationMs: Math.max(0, deps.now() - startedAt),
        ok: true,
        error: '',
      })

      const summary = buildSkillLibrarySummaries(store, { kind: 'managed' }).managed.find(
        (s) => s.id === created.skill.id,
      )!
      return { skill: summary, copiedAttachments }
    },

    async duplicateLibrarySkillToBot(botId, librarySkillId, options): Promise<DuplicateLibrarySkillToBotResult> {
      const store = deps.ensureDb()
      const startedAt = deps.now()
      const bot = store.getBot(botId)
      if (!bot) throw new Error('That bot no longer exists.')
      const libSkill = store.skillLibrary.getProfileSkill(librarySkillId)
      if (!libSkill) {
        throw new Error(`Library skill #${librarySkillId} was not found.`)
      }

      const inc = store.skillLibrary.getInclusion(botId, 'library', String(libSkill.id))
      const mode: BotSkillInclusionMode = inc?.mode ?? 'inherit'
      const currentlyIncluded = evaluateEffectiveSkillInclusion(libSkill.includeInAllBots, mode).effective

      // When duplicating an included library skill without an explicit alternate name,
      // unlink/opt-out the library reference on this bot so the user gets an independent
      // local copy with the same name and zero collision (FR-3, Decisions).
      const explicitName = options?.name?.trim()
      const shouldUnlink =
        options?.unlinkLibrary !== undefined
          ? Boolean(options.unlinkLibrary) && currentlyIncluded
          : currentlyIncluded && !explicitName

      const desiredName = explicitName || libSkill.name
      const desiredKey = normalizeSkillNameKey(desiredName)

      // Check collision with other skills on this bot (excluding this library skill if we're unlinking it).
      const { effective } = resolveEffectiveSkillsForBot(store, botId)
      const selfHandle = formatSkillHandle('library', libSkill.id)
      let finalName = desiredName
      const collides = (candidateKey: string) =>
        effective.some((e) => !(shouldUnlink && e.handle === selfHandle) && e.nameKey === candidateKey)

      if (collides(desiredKey)) {
        if (explicitName) {
          throw new Error(`Cannot duplicate library skill as "${explicitName}": a skill with that name already exists on ${bot.name}.`)
        }
        // Generate deterministic non-colliding suffix when duplicating without unlinking or when a local copy already exists.
        let suffix = 1
        while (true) {
          const candidate = suffix === 1 ? `${libSkill.name}-copy` : `${libSkill.name}-copy-${suffix}`
          const bounded = candidate.slice(0, 64).replace(/-+$/, '')
          if (!collides(normalizeSkillNameKey(bounded))) {
            finalName = bounded
            break
          }
          suffix++
          if (suffix > 100) {
            throw new Error(`Could not find an available local skill name for "${libSkill.name}" on ${bot.name}.`)
          }
        }
      }

      const savedLocal = store.skillLibrary.runInTransaction((): BotKnowledgeItem => {
        if (shouldUnlink) {
          const nextMode: BotSkillInclusionMode = libSkill.includeInAllBots ? 'exclude' : 'inherit'
          store.skillLibrary.setInclusionMode(botId, 'library', String(libSkill.id), nextMode, startedAt)
        }
        const up = store.upsertSkillWithAttachments(botId, {
          name: finalName,
          description: libSkill.description,
          content: libSkill.content,
          now: startedAt,
          rejectDuplicateName: true,
        })
        return up.item
      })

      // Copy profile attachments into independent per-bot durable attachments (FR-3).
      const libAtts = store.skillLibrary.listProfileAttachments(libSkill.id)
      const botHome = deps.botHomeDir(botId)
      let copiedAttachments = 0
      for (const att of libAtts) {
        if (!att.storedPath || !existsSync(att.storedPath)) continue
        const imported = await importFileToBotAttachmentStore({
          botId,
          homeDir: botHome,
          sourcePath: att.storedPath,
          displayName: att.originalName,
          knowledgeId: savedLocal.id,
          store,
          dedupe: false,
          thumbnailGenerator: deps.thumbnailGenerator,
          now: deps.now,
        })
        copiedAttachments++
        deps.onBotAttachmentAdded?.(botId, imported.record)
      }

      await deps.refreshBotsAgentsMd([botId])
      deps.broadcastKnowledge(botId)
      if (copiedAttachments > 0) deps.broadcastAttachments(botId)
      if (shouldUnlink) {
        deps.broadcastSkillLibrary({
          reason: 'duplicated-to-bot',
          at: deps.now(),
          affectedBotIds: [botId],
        })
      }

      deps.recordActivity({
        scope: 'bot',
        botId,
        repoPath: null,
        at: startedAt,
        label: 'User: Duplicate library skill to bot',
        detail: `Duplicated library skill "${libSkill.name}" (library:${libSkill.id}) to ${bot.name} as local skill "${savedLocal.name}" (#${savedLocal.id}; ${copiedAttachments} attachments copied${shouldUnlink ? '; unlinked library reference' : ''})`,
        durationMs: Math.max(0, deps.now() - startedAt),
        ok: true,
        error: '',
      })

      return {
        skill: savedLocal,
        unlinkedLibrary: shouldUnlink,
        copiedAttachments,
      }
    },

    async removeBotSkillAmendment(
      botId: string,
      librarySkillId: number,
      mutationOpts?: SkillLibraryMutationOptions,
    ): Promise<RemoveBotSkillAmendmentResult> {
      const store = deps.ensureDb()
      const startedAt = deps.now()
      const bot = store.getBot(botId)
      if (!bot) throw new Error('That bot no longer exists.')
      if (!Number.isInteger(librarySkillId) || librarySkillId <= 0) {
        throw new Error(`Invalid library skill ID: ${String(librarySkillId)}`)
      }
      const libSkill = store.skillLibrary.getProfileSkill(librarySkillId)
      if (!libSkill) {
        throw new Error(`Library skill #${librarySkillId} was not found.`)
      }

      const deleted = store.skillLibrary.deleteAmendment(botId, librarySkillId)
      if (!deleted) {
        return { removed: false, botId, profileSkillId: librarySkillId }
      }

      // Intentionally leave bot_loaded_skills untouched so the bot receives a normal next-turn stale-skill notice,
      // and do NOT rewrite AGENTS.md (catalog stays strictly name: description).
      deps.broadcastKnowledge(botId)
      deps.broadcastSkillLibrary({
        reason: 'skill-amendment-removed',
        at: deps.now(),
        affectedBotIds: [botId],
      })

      if (!mutationOpts?.skipActivityLog) {
        deps.recordActivity({
          scope: 'bot',
          botId,
          repoPath: null,
          at: startedAt,
          label: 'User: Remove bot skill amendment',
          detail: `Removed amendment for "${libSkill.name}" (library:${libSkill.id}) on ${bot.name}`,
          durationMs: Math.max(0, deps.now() - startedAt),
          ok: true,
          error: '',
        })
      }

      return { removed: true, botId, profileSkillId: librarySkillId }
    },

    async listExternalSkillSources(): Promise<ExternalSkillSourceRecord[]> {
      const store = deps.tryEnsureDb()
      if (!store) {
        const degraded = await degradedReadOnlyExternalList({ kind: 'external' })
        return degraded.sources
      }
      return buildSkillLibrarySummaries(store, { kind: 'external' }).sources
    },

    async addExternalSkillSource(input): Promise<ExternalSkillSourceRecord> {
      const store = deps.ensureDb()
      const startedAt = deps.now()
      const rawPath = typeof input.rootPath === 'string' ? input.rootPath.trim() : ''
      if (!rawPath) throw new Error('Enter a folder path for the external skill source.')
      const resolvedPath = path.resolve(rawPath)
      const stat = await fs.stat(resolvedPath).catch(() => null)
      if (!stat) throw new Error(`Folder does not exist: ${resolvedPath}`)
      if (!stat.isDirectory()) throw new Error(`Path is not a directory: ${resolvedPath}`)

      const existing = store.skillLibrary.getSourceByPath(resolvedPath)
      if (existing) {
        throw new Error(`External skill source "${resolvedPath}" is already registered.`)
      }

      const isDefault = Boolean(defaultExternalDir && path.resolve(defaultExternalDir) === resolvedPath)
      const label = input.label?.trim() || formatSourceLabel(resolvedPath, isDefault)
      const sourceId = makeExternalSourceId(resolvedPath)

      store.skillLibrary.upsertSource({
        id: sourceId,
        rootPath: resolvedPath,
        label,
        isDefault,
        enabled: true,
        now: startedAt,
      })
      if (isDefault) {
        store.skillLibrary.setUiFlag(DEFAULT_SOURCE_INIT_FLAG, '1', startedAt)
      }

      await rescanSourceInternal(sourceId, { broadcast: false })
      deps.broadcastSkillLibrary({ reason: 'source-added', at: deps.now() })

      deps.recordActivity({
        scope: 'bot',
        botId: null,
        repoPath: null,
        at: startedAt,
        label: 'User: Add external skill source',
        detail: `Added external skill source "${label}" (${botMessagePreview(resolvedPath, 160)})`,
        durationMs: Math.max(0, deps.now() - startedAt),
        ok: true,
        error: '',
      })

      const record = buildSkillLibrarySummaries(store, { kind: 'external' }).sources.find((s) => s.id === sourceId)
      if (!record) throw new Error('Failed to load newly added external skill source.')
      return record
    },

    async setExternalSkillSourceEnabled(sourceId: string, enabled: boolean): Promise<ExternalSkillSourceRecord> {
      const store = deps.ensureDb()
      const startedAt = deps.now()
      const existing = store.skillLibrary.getSource(sourceId)
      if (!existing) throw new Error('External skill source was not found.')

      const extSkills = store.skillLibrary.listExternalSkills({ sourceId })
      const affectedBots = new Set<string>()
      for (const ext of extSkills) {
        for (const b of listEffectivelyIncludingBotIds(store, 'external', ext.id, ext.includeInAllBots)) {
          affectedBots.add(b.id)
        }
      }

      store.skillLibrary.setSourceEnabled(sourceId, enabled, startedAt)
      if (enabled) {
        await rescanSourceInternal(sourceId, { broadcast: false })
      } else {
        watcher.unwatchSource(sourceId)
      }

      const affectedBotIds = uniqueBotIds(affectedBots)
      if (affectedBotIds.length > 0) {
        await deps.refreshBotsAgentsMd(affectedBotIds)
        for (const botId of affectedBotIds) deps.broadcastKnowledge(botId)
      }
      deps.broadcastSkillLibrary({
        reason: enabled ? 'source-enabled' : 'source-disabled',
        at: deps.now(),
        affectedBotIds,
      })

      deps.recordActivity({
        scope: 'bot',
        botId: null,
        repoPath: null,
        at: startedAt,
        label: enabled ? 'User: Enable external skill source' : 'User: Disable external skill source',
        detail: `${enabled ? 'Enabled' : 'Disabled'} external skill source "${existing.label}"`,
        durationMs: Math.max(0, deps.now() - startedAt),
        ok: true,
        error: '',
      })

      const updated = buildSkillLibrarySummaries(store, { kind: 'external' }).sources.find((s) => s.id === sourceId)
      if (!updated) throw new Error('External skill source was not found.')
      return updated
    },

    async removeExternalSkillSource(sourceId: string): Promise<boolean> {
      const store = deps.ensureDb()
      const startedAt = deps.now()
      const existing = store.skillLibrary.getSource(sourceId)
      if (!existing) return false

      const extSkills = store.skillLibrary.listExternalSkills({ sourceId })
      const affectedBots = new Set<string>()
      for (const ext of extSkills) {
        for (const b of listEffectivelyIncludingBotIds(store, 'external', ext.id, ext.includeInAllBots)) {
          affectedBots.add(b.id)
        }
      }

      watcher.unwatchSource(sourceId)
      const deleted = store.skillLibrary.deleteSource(sourceId)
      if (!deleted) return false
      if (existing.isDefault) {
        store.skillLibrary.setUiFlag(DEFAULT_SOURCE_INIT_FLAG, '1', startedAt)
      }

      const affectedBotIds = uniqueBotIds(affectedBots)
      if (affectedBotIds.length > 0) {
        await deps.refreshBotsAgentsMd(affectedBotIds)
        for (const botId of affectedBotIds) deps.broadcastKnowledge(botId)
      }
      deps.broadcastSkillLibrary({
        reason: 'source-removed',
        at: deps.now(),
        affectedBotIds,
      })

      deps.recordActivity({
        scope: 'bot',
        botId: null,
        repoPath: null,
        at: startedAt,
        label: 'User: Remove external skill source',
        detail: `Removed external skill source "${existing.label}" (source files on disk untouched)`,
        durationMs: Math.max(0, deps.now() - startedAt),
        ok: true,
        error: '',
      })

      return true
    },

    async rescanExternalSkillSources(sourceId?: string): Promise<ExternalSkillSourceRescanResult> {
      const store = deps.ensureDb()
      const sources = sourceId
        ? (() => {
            const one = store.skillLibrary.getSource(sourceId)
            return one ? [one] : []
          })()
        : store.skillLibrary.listSources().filter((s) => s.enabled)

      let sourcesScanned = 0
      let added = 0
      let updated = 0
      let missing = 0
      const metadataChangedBots = new Set<string>()
      const uiAffectedBots = new Set<string>()

      for (const src of sources) {
        const res = await rescanSourceInternal(src.id, { broadcast: false })
        sourcesScanned += res.sourcesScanned
        added += res.added
        updated += res.updated
        missing += res.missing
        for (const id of res.metadataChangedBotIds) metadataChangedBots.add(id)
        for (const id of res.uiAffectedBotIds) uiAffectedBots.add(id)
      }

      const metadataChangedBotIds = uniqueBotIds(metadataChangedBots)
      const affectedForBroadcast = uniqueBotIds(new Set([...metadataChangedBots, ...uiAffectedBots]))
      for (const botId of affectedForBroadcast) deps.broadcastKnowledge(botId)
      deps.broadcastSkillLibrary({
        reason: 'external-rescan',
        at: deps.now(),
        ...(affectedForBroadcast.length > 0 ? { affectedBotIds: affectedForBroadcast } : {}),
      })

      return {
        sourcesScanned,
        added,
        updated,
        missing,
        metadataChangedBotIds,
      }
    },

    async pickExternalSkillSourceFolder(): Promise<string | null> {
      if (process.env.OPENGIT_PICK_PATH !== undefined) {
        const picks = process.env.OPENGIT_PICK_PATH.split(path.delimiter).filter(Boolean)
        if (picks.length > 0) {
          const picked = picks.shift()!
          process.env.OPENGIT_PICK_PATH = picks.join(path.delimiter)
          return picked
        }
        return null
      }
      if (!process.versions.electron) return null
      const electron = await import('electron')
      const win = senderWindow() ?? electron.BrowserWindow.getFocusedWindow() ?? electron.BrowserWindow.getAllWindows()[0]
      const res = win
        ? await electron.dialog.showOpenDialog(win, {
            title: 'Select External Skill Source Folder',
            properties: ['openDirectory'],
          })
        : await electron.dialog.showOpenDialog({
            title: 'Select External Skill Source Folder',
            properties: ['openDirectory'],
          })
      if (res.canceled || res.filePaths.length === 0) return null
      return res.filePaths[0]
    },

    close() {
      closed = true
      watcher.closeAll()
      for (const controller of activeProfileExtractions.values()) {
        controller.abort()
      }
      activeProfileExtractions.clear()
    },
  }
}
