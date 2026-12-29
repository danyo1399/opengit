/**
 * TypeScript port of coolname (v5.0.0) core types and error classes.
 *
 * Derived from alexanderlukanin13/coolname (https://github.com/alexanderlukanin13/coolname),
 * Copyright (c) 2015, Alexander Lukanin — BSD-2-Clause License (see ./LICENSE).
 */

export type CoolnameNodeType = 'nested' | 'cartesian' | 'words' | 'phrases' | 'const' | 'number'

export type CoolnamePhraseInput = string | readonly string[]

export interface CoolnameConfigList {
  type?: CoolnameNodeType | string
  comment?: string
  lists?: string[]
  words?: string[]
  phrases?: CoolnamePhraseInput[]
  number_of_words?: number
  value?: string
  generator?: boolean
  max_length?: number
  max_slug_length?: number
  ensure_unique?: boolean
  ensure_unique_prefix?: number
  allow_whitespace?: boolean
  strip_whitespace?: boolean
  separator?: string
  word_regex?: string
  digits?: number
  __nocheck?: boolean
  [key: string]: unknown
}

export type CoolnameConfig = Record<string, CoolnameConfigList>

export type CoolnamePattern = string | number | null | undefined

/** Injectable random number generator interface for unbiased integer draws in `[0, maxExclusive)`. */
export interface CoolnameRng {
  nextInt(maxExclusive: number): number
}

export interface RandomGeneratorOptions {
  rng?: CoolnameRng
  onWarning?: (message: string) => void
}

export interface RenderOptions {
  indent?: string | number
  maxItems?: number
}

export interface CoolnameListLike {
  readonly length: number
  readonly multiword: boolean
  get(index: number): string | string[]
  squash(hard: boolean, cache: Map<string, CoolnameListLike>): CoolnameListLike
  render(maxItems?: number): string
  write(lines: string[], indent: string, baseIndent: string, maxItems: number): void
}

/**
 * Base error class for all coolname initialization errors
 * (configuration files missing, file read error, filter emptied a list, etc.).
 */
export class InitializationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InitializationError'
  }
}

/**
 * Error raised when a coolname configuration or wordlist is invalid.
 */
export class ConfigurationError extends InitializationError {
  constructor(message: string) {
    super(`Invalid config: ${message}`)
    this.name = 'ConfigurationError'
  }
}
