/**
 * TypeScript port of coolname (v5.0.0) random human-readable slug generator.
 *
 * Derived from alexanderlukanin13/coolname (https://github.com/alexanderlukanin13/coolname),
 * Copyright (c) 2015, Alexander Lukanin — BSD-2-Clause License (see ./LICENSE).
 */

import { randomBytes, randomInt } from 'node:crypto'
import { CONF } from './config'
import { DEFAULT_COOLNAME_CONFIG } from './data'
import {
  TopLevelMultiWrapper,
  cloneConfig,
  createLists,
  validateAndNormalizeConfig,
} from './nodes'
import {
  ConfigurationError,
  type CoolnameConfig,
  type CoolnameListLike,
  type CoolnamePattern,
  type CoolnameRng,
  type RandomGeneratorOptions,
  type RenderOptions,
} from './types'

export { CONF, PhraseSplitter, PhraseSplitterError } from './config'
export { DEFAULT_COOLNAME_CONFIG } from './data'
export { filterConfig, loadConfig, parseWordlistText } from './loader'
export {
  AbstractNestedList,
  CartesianList,
  Constant,
  NestedList,
  NumberNode,
  PhraseList,
  TopLevelMultiWrapper,
  WordAsPhraseWrapper,
  WordList,
} from './nodes'
export {
  ConfigurationError,
  InitializationError,
  type CoolnameConfig,
  type CoolnameConfigList,
  type CoolnameListLike,
  type CoolnameNodeType,
  type CoolnamePattern,
  type CoolnamePhraseInput,
  type CoolnameRng,
  type RandomGeneratorOptions,
  type RenderOptions,
} from './types'

/** Maximum exclusive upper bound directly supported by Node's `crypto.randomInt`. */
const CRYPTO_RANDOM_INT_MAX = 281_474_976_710_655 // 2^48 - 1
const MAX_GENERATION_ATTEMPTS = 10_000

/**
 * Production cryptographic RNG using `crypto.randomInt` for unbiased, unpredictable draws.
 */
export const cryptoRng: CoolnameRng = {
  nextInt(maxExclusive: number): number {
    if (!Number.isSafeInteger(maxExclusive) || maxExclusive <= 0) {
      throw new RangeError(`maxExclusive must be a positive safe integer, got ${maxExclusive}`)
    }
    if (maxExclusive === 1) return 0
    if (maxExclusive <= CRYPTO_RANDOM_INT_MAX) {
      return randomInt(0, maxExclusive)
    }
    // Unbiased 56-bit rejection sampling for safe integers above 2^48 - 1.
    const range = BigInt(maxExclusive)
    const space = 1n << 56n
    const limit = space - (space % range)
    while (true) {
      const buf = randomBytes(7)
      let value = 0n
      for (const byte of buf) {
        value = (value << 8n) | BigInt(byte)
      }
      if (value < limit) {
        return Number(value % range)
      }
    }
  },
}

/**
 * Deterministic seeded RNG (SplitMix64 with unbiased rejection sampling) for reproducible tests.
 */
export function createSeededRng(seed: number | string | bigint): CoolnameRng {
  let state: bigint
  if (typeof seed === 'bigint') {
    state = BigInt.asUintN(64, seed)
  } else if (typeof seed === 'number') {
    state = BigInt.asUintN(64, BigInt(Math.trunc(seed)))
  } else {
    // FNV-1a 64-bit hash of string seed.
    let hash = 0xcbf29ce484222325n
    for (let i = 0; i < seed.length; i++) {
      hash ^= BigInt(seed.charCodeAt(i))
      hash = BigInt.asUintN(64, hash * 0x100000001b3n)
    }
    state = hash
  }

  function nextUint64(): bigint {
    state = BigInt.asUintN(64, state + 0x9e3779b97f4a7c15n)
    let z = state
    z = BigInt.asUintN(64, (z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n)
    z = BigInt.asUintN(64, (z ^ (z >> 27n)) * 0x94d049bb133111ebn)
    return BigInt.asUintN(64, z ^ (z >> 31n))
  }

  return {
    nextInt(maxExclusive: number): number {
      if (!Number.isSafeInteger(maxExclusive) || maxExclusive <= 0) {
        throw new RangeError(`maxExclusive must be a positive safe integer, got ${maxExclusive}`)
      }
      if (maxExclusive === 1) return 0
      const range = BigInt(maxExclusive)
      const space = 1n << 64n
      const limit = space - (space % range)
      while (true) {
        const value = nextUint64()
        if (value < limit) {
          return Number(value % range)
        }
      }
    },
  }
}

function normalizePatternKey(pattern: CoolnamePattern): string | number | null {
  if (pattern === undefined || pattern === null || pattern === 'all') {
    return null
  }
  if (typeof pattern === 'string' && /^\d+$/.test(pattern)) {
    return Number.parseInt(pattern, 10)
  }
  return pattern
}

function isRng(value: CoolnameRng | RandomGeneratorOptions | undefined): value is CoolnameRng {
  return typeof value === 'object' && value !== null && typeof (value as CoolnameRng).nextInt === 'function'
}

export class RandomGenerator {
  private readonly lists = new Map<string | number | null, CoolnameListLike>()
  private _rng: CoolnameRng
  private readonly ensureUnique: boolean
  private readonly checkPrefix: number | null
  private readonly maxSlugLength: number | null
  private readonly onWarning?: (message: string) => void

  constructor(config: CoolnameConfig, rngOrOptions?: CoolnameRng | RandomGeneratorOptions) {
    if (isRng(rngOrOptions)) {
      this._rng = rngOrOptions
    } else {
      this._rng = rngOrOptions?.rng ?? cryptoRng
      this.onWarning = rngOrOptions?.onWarning
    }

    const workingConfig = cloneConfig(config)
    validateAndNormalizeConfig(workingConfig)

    const built = new Map<string, CoolnameListLike>()
    createLists(workingConfig, built, 'all', [])

    for (const [key, listConfig] of Object.entries(workingConfig)) {
      if (listConfig[CONF.FIELD.GENERATOR] && !built.has(key)) {
        createLists(workingConfig, built, key, [])
      }
    }

    for (const [key, rawNode] of built.entries()) {
      const listConfig = workingConfig[key]
      if (key === 'all' || /^\d+$/.test(key) || listConfig?.[CONF.FIELD.GENERATOR]) {
        const patternKey: string | number | null =
          key === 'all' ? null : /^\d+$/.test(key) ? Number.parseInt(key, 10) : key
        const genList = rawNode.multiword ? rawNode : new TopLevelMultiWrapper(rawNode)
        this.lists.set(patternKey, genList)
      }
    }

    const allList = this.lists.get(null)!
    this.lists.set(null, allList.squash(true, new Map()))

    // ensure_unique (default true)
    const rawEnsureUnique = workingConfig.all[CONF.FIELD.ENSURE_UNIQUE]
    if (rawEnsureUnique === undefined) {
      this.ensureUnique = true
    } else if (typeof rawEnsureUnique === 'boolean') {
      this.ensureUnique = rawEnsureUnique
    } else {
      throw new ConfigurationError(
        `Invalid ${CONF.FIELD.ENSURE_UNIQUE} value: expected boolean, got ${JSON.stringify(rawEnsureUnique)}`,
      )
    }

    // ensure_unique_prefix (optional positive integer)
    const rawCheckPrefix = workingConfig.all[CONF.FIELD.ENSURE_UNIQUE_PREFIX]
    if (rawCheckPrefix === undefined) {
      this.checkPrefix = null
    } else {
      const parsed = typeof rawCheckPrefix === 'number' ? rawCheckPrefix : Number(rawCheckPrefix)
      if (typeof rawCheckPrefix === 'boolean' || !Number.isInteger(parsed) || parsed <= 0) {
        throw new ConfigurationError(
          `Invalid ${CONF.FIELD.ENSURE_UNIQUE_PREFIX} value: expected a positive integer, got ${JSON.stringify(rawCheckPrefix)}`,
        )
      }
      this.checkPrefix = parsed
    }

    // max_slug_length (optional integer)
    const rawMaxSlugLength = workingConfig.all[CONF.FIELD.MAX_SLUG_LENGTH]
    if (rawMaxSlugLength === undefined) {
      this.maxSlugLength = null
    } else {
      const parsed = typeof rawMaxSlugLength === 'number' ? rawMaxSlugLength : Number(rawMaxSlugLength)
      if (typeof rawMaxSlugLength === 'boolean' || !Number.isInteger(parsed)) {
        throw new ConfigurationError(
          `Invalid ${CONF.FIELD.MAX_SLUG_LENGTH} value: expected integer, got ${JSON.stringify(rawMaxSlugLength)}`,
        )
      }
      this.maxSlugLength = parsed
    }

    if (
      !workingConfig.all.__nocheck &&
      (this.ensureUnique || this.checkPrefix !== null || this.maxSlugLength !== null)
    ) {
      this.checkNotHanging()
    }
  }

  get rng(): CoolnameRng {
    return this._rng
  }

  set rng(nextRng: CoolnameRng) {
    this._rng = nextRng
  }

  private resolveList(pattern?: CoolnamePattern): CoolnameListLike {
    const key = normalizePatternKey(pattern)
    const list = this.lists.get(key)
    if (!list) {
      throw new RangeError(`Unknown coolname pattern: ${String(pattern)}`)
    }
    return list
  }

  /**
   * Direct indexed lookup into the underlying pattern node (before rejection constraints).
   * Useful for verifying upstream index-space compatibility in unit tests.
   */
  getAtIndex(index: number, pattern?: CoolnamePattern): string[] {
    const list = this.resolveList(pattern)
    const raw = list.get(index)
    return Array.isArray(raw) ? [...raw] : [raw]
  }

  private isRejected(words: readonly string[]): boolean {
    const n = words.length
    if (this.ensureUnique && new Set(words).size !== n) {
      return true
    }
    if (this.checkPrefix !== null) {
      const prefixes = new Set<string>()
      for (const word of words) {
        prefixes.add(word.slice(0, this.checkPrefix))
      }
      if (prefixes.size !== n) {
        return true
      }
    }
    if (this.maxSlugLength !== null) {
      let slugLength = n - 1
      for (const word of words) slugLength += word.length
      if (slugLength > this.maxSlugLength) {
        return true
      }
    }
    return false
  }

  generate(pattern?: CoolnamePattern): string[] {
    const list = this.resolveList(pattern)
    for (let attempt = 0; attempt < MAX_GENERATION_ATTEMPTS; attempt++) {
      const index = this._rng.nextInt(list.length)
      const result = list.get(index) as string[]
      if (!this.isRejected(result)) {
        return [...result]
      }
    }
    throw new ConfigurationError(
      `Unable to generate a valid slug within ${MAX_GENERATION_ATTEMPTS} attempts`,
    )
  }

  generateSlug(pattern?: CoolnamePattern): string {
    return this.generate(pattern).join('-')
  }

  getCombinationsCount(pattern?: CoolnamePattern): number {
    return this.resolveList(pattern).length
  }

  render(pattern?: CoolnamePattern, options?: RenderOptions): string {
    const indentOpt = options?.indent ?? 2
    const indent = typeof indentOpt === 'number' ? ' '.repeat(indentOpt) : indentOpt
    const maxItems = options?.maxItems ?? 4
    const lines = ['RandomGenerator']
    this.resolveList(pattern).write(lines, indent, indent, maxItems)
    return `${lines.join('\n')}\n`
  }

  private checkNotHanging(): void {
    interface ConstraintCheck {
      fieldName: string
      fieldValue: string
      predicate: (words: readonly string[]) => boolean
      warningMsg: string
      exceptionMsg: string
    }

    const checks: ConstraintCheck[] = []
    if (this.ensureUnique) {
      checks.push({
        fieldName: CONF.FIELD.ENSURE_UNIQUE,
        fieldValue: 'true',
        predicate: (words) => new Set(words).size !== words.length,
        warningMsg:
          '{generate} may be slow because a significant fraction of combinations contain repeating words and {fieldName} is set',
        exceptionMsg: 'Impossible to generate with {fieldName}',
      })
    }
    if (this.checkPrefix !== null) {
      const prefixLen = this.checkPrefix
      checks.push({
        fieldName: CONF.FIELD.ENSURE_UNIQUE_PREFIX,
        fieldValue: String(prefixLen),
        predicate: (words) => new Set(words.map((w) => w.slice(0, prefixLen))).size !== words.length,
        warningMsg:
          '{generate} may be slow because a significant fraction of combinations share prefixes with {fieldName}={fieldValue}',
        exceptionMsg: 'Impossible to generate with {fieldName}={fieldValue}',
      })
    }
    if (this.maxSlugLength !== null) {
      const maxLen = this.maxSlugLength
      checks.push({
        fieldName: CONF.FIELD.MAX_SLUG_LENGTH,
        fieldValue: String(maxLen),
        predicate: (words) => {
          let total = words.length - 1
          for (const w of words) total += w.length
          return total > maxLen
        },
        warningMsg:
          '{generate} may be slow because a significant fraction of combinations exceed {fieldName}={fieldValue}',
        exceptionMsg: 'Impossible to generate with {fieldName}={fieldValue}',
      })
    }

    const probeCount = 100
    const warningThreshold = 20
    const sortedEntries = Array.from(this.lists.entries()).sort(([a], [b]) => {
      const sa = a === null ? '' : String(a)
      const sb = b === null ? '' : String(b)
      return sa < sb ? -1 : sa > sb ? 1 : 0
    })

    for (const [listId, list] of sortedEntries) {
      const generateLabel = `coolname.generate(${listId === null ? '' : JSON.stringify(listId)})`
      for (const check of checks) {
        let badCount = 0
        for (let i = 0; i < probeCount; i++) {
          const sample = list.get(cryptoRng.nextInt(list.length)) as string[]
          if (check.predicate(sample)) badCount++
        }
        const format = (template: string) =>
          template
            .replace('{generate}', generateLabel)
            .replace('{fieldName}', check.fieldName)
            .replace('{fieldValue}', check.fieldValue)
        if (badCount >= probeCount) {
          throw new ConfigurationError(format(check.exceptionMsg))
        }
        if (badCount >= warningThreshold) {
          this.onWarning?.(format(check.warningMsg))
        }
      }
    }
  }
}

/**
 * Returns a fresh mutable deep clone of the built-in coolname v5.0.0 configuration
 * (safe to customize or pass to `filterConfig`).
 */
export function createDefaultCoolnameConfig(): CoolnameConfig {
  return cloneConfig(DEFAULT_COOLNAME_CONFIG)
}

let defaultGenerator: RandomGenerator | null = null

export function getDefaultGenerator(): RandomGenerator {
  if (!defaultGenerator) {
    const config = createDefaultCoolnameConfig()
    config.all.__nocheck = true
    defaultGenerator = new RandomGenerator(config, cryptoRng)
  }
  return defaultGenerator
}

export function generate(pattern?: CoolnamePattern): string[] {
  return getDefaultGenerator().generate(pattern)
}

export function generateSlug(pattern?: CoolnamePattern): string {
  return getDefaultGenerator().generateSlug(pattern)
}

export function getCombinationsCount(pattern?: CoolnamePattern): number {
  return getDefaultGenerator().getCombinationsCount(pattern)
}
