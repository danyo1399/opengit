/**
 * TypeScript port of coolname (v5.0.0) configuration constants, parameter accessors,
 * and phrase splitting helpers.
 *
 * Derived from alexanderlukanin13/coolname (https://github.com/alexanderlukanin13/coolname),
 * Copyright (c) 2015, Alexander Lukanin — BSD-2-Clause License (see ./LICENSE).
 */

import type { CoolnameConfig, CoolnameConfigList, CoolnamePhraseInput } from './types'

export const CONF = {
  TYPE: {
    NESTED: 'nested',
    CARTESIAN: 'cartesian',
    WORDS: 'words',
    PHRASES: 'phrases',
    CONST: 'const',
    NUMBER: 'number',
  },
  FIELD: {
    TYPE: 'type',
    LISTS: 'lists',
    WORDS: 'words',
    PHRASES: 'phrases',
    NUMBER_OF_WORDS: 'number_of_words',
    VALUE: 'value',
    GENERATOR: 'generator',
    MAX_LENGTH: 'max_length',
    MAX_SLUG_LENGTH: 'max_slug_length',
    ENSURE_UNIQUE: 'ensure_unique',
    ENSURE_UNIQUE_PREFIX: 'ensure_unique_prefix',
    ALLOW_WHITESPACE: 'allow_whitespace',
    STRIP_WHITESPACE: 'strip_whitespace',
    SEPARATOR: 'separator',
    WORD_REGEX: 'word_regex',
    NUMBER_DIGITS: 'digits',
  },
  NUMBER_DIGITS_DEFAULT: 3,
  NUMBER_DIGITS_MAX: 7,
  WORD_REGEX_DEFAULT: '\\w+',
} as const

export const ALL_CONF_FIELDS: readonly string[] = Object.values(CONF.FIELD)

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function getParameter(config: CoolnameConfig, key: string, parameter: string): unknown {
  if (key !== 'all') {
    const keyList = config[key]
    if (keyList && keyList[parameter] !== undefined && keyList[parameter] !== null) {
      return keyList[parameter]
    }
  }
  if (!Object.prototype.hasOwnProperty.call(config, 'all')) {
    throw new Error("Config must have 'all' key")
  }
  const allList = config.all
  if (!isPlainObject(allList)) {
    throw new Error("Config at key 'all' is not a dict")
  }
  return allList[parameter]
}

export function getParameterStr(
  config: CoolnameConfig,
  key: string,
  parameter: string,
  defaultValue: string,
): string {
  const value = getParameter(config, key, parameter)
  if (value === undefined || value === null) return defaultValue
  if (typeof value !== 'string') {
    throw new Error(`Config at key 'all' has invalid ${parameter}: must be a string`)
  }
  return value
}

export function getParameterBool(
  config: CoolnameConfig,
  key: string,
  parameter: string,
  defaultValue: boolean,
): boolean {
  const value = getParameter(config, key, parameter)
  if (value === undefined || value === null) return defaultValue
  if (typeof value !== 'boolean') {
    throw new Error(`Config at key 'all' has invalid ${parameter}: must be a boolean`)
  }
  return value
}

/**
 * Compiles a coolname `word_regex` into a full-string matcher.
 * Matches Python's `re.compile(pattern).fullmatch` semantics (including Unicode `\w`
 * for the default `\w+` pattern).
 */
export function compileWordMatcher(pattern: string): (word: string) => boolean {
  // Python's `\w` matches Unicode word characters (letters, digits, underscore).
  const effective = pattern === CONF.WORD_REGEX_DEFAULT ? '[\\p{L}\\p{N}_]+' : pattern
  let regex: RegExp
  try {
    regex = new RegExp(`^(?:${effective})$`, 'u')
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new Error(`Config at key 'all' has invalid ${CONF.FIELD.WORD_REGEX}: ${detail}`)
  }
  return (word: string) => regex.test(word)
}

export function getParameterMatch(
  config: CoolnameConfig,
  key: string,
  parameter: string,
  defaultValue: string,
): (word: string) => boolean {
  const value = getParameterStr(config, key, parameter, defaultValue)
  return compileWordMatcher(value)
}

export class PhraseSplitterError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PhraseSplitterError'
  }
}

export class PhraseSplitter {
  static readonly DEFAULT_SEPARATOR = 're:\\s+'
  static readonly UNKNOWN_KEY = '<???>'

  private readonly separator: string
  private readonly stripWhitespace: boolean
  private readonly listName: string
  private readonly splitFn: (input: string) => string[]

  constructor(
    separator: string = PhraseSplitter.DEFAULT_SEPARATOR,
    options?: { stripWhitespace?: boolean; listName?: string },
  ) {
    this.separator = separator
    this.stripWhitespace = options?.stripWhitespace ?? true
    this.listName = options?.listName ?? PhraseSplitter.UNKNOWN_KEY

    if (separator.startsWith('re:')) {
      const pattern = separator.slice(3)
      let regex: RegExp
      try {
        regex = new RegExp(pattern)
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err)
        throw new PhraseSplitterError(
          `Config at key '${this.listName}' has invalid ${CONF.FIELD.SEPARATOR} '${this.separator}': ${detail}`,
        )
      }
      this.splitFn = (s: string) => s.split(regex)
    } else {
      this.splitFn = (s: string) => s.split(separator)
    }
  }

  static fromConfig(listConfig: CoolnameConfigList, listName: string = PhraseSplitter.UNKNOWN_KEY): PhraseSplitter {
    const separator =
      typeof listConfig[CONF.FIELD.SEPARATOR] === 'string'
        ? (listConfig[CONF.FIELD.SEPARATOR] as string)
        : PhraseSplitter.DEFAULT_SEPARATOR
    const stripWhitespace =
      typeof listConfig[CONF.FIELD.STRIP_WHITESPACE] === 'boolean'
        ? (listConfig[CONF.FIELD.STRIP_WHITESPACE] as boolean)
        : true
    return new PhraseSplitter(separator, { stripWhitespace, listName })
  }

  split(input: string): string[] {
    const original = input
    if (!input) {
      throw new PhraseSplitterError(
        `Config at key '${this.listName}' has invalid '${CONF.FIELD.PHRASES}': empty phrase is not allowed`,
      )
    }
    let s = input
    if (this.stripWhitespace) {
      s = s.trim()
      if (!s) {
        throw new PhraseSplitterError(
          `Config at key '${this.listName}' has invalid '${CONF.FIELD.PHRASES}': whitespace-only phrase is not allowed with ${CONF.FIELD.STRIP_WHITESPACE}=true`,
        )
      }
    }
    const rawItems = this.splitFn(s)
    const items = this.stripWhitespace ? rawItems.map((x) => x.trim()) : rawItems
    if (items.some((x) => !x)) {
      throw new PhraseSplitterError(
        `Config at key '${this.listName}' has invalid '${CONF.FIELD.PHRASES}': can't split phrase '${original}' nicely into words using separator '${this.separator}' - refusing to guess`,
      )
    }
    return items
  }

  static phraseFilter(
    listConfig: CoolnameConfigList,
    wordFilter: (word: string) => boolean,
    listName: string = PhraseSplitter.UNKNOWN_KEY,
  ): (phrase: CoolnamePhraseInput) => boolean {
    const splitter = PhraseSplitter.fromConfig(listConfig, listName)
    return (phrase: CoolnamePhraseInput): boolean => {
      const words = typeof phrase === 'string' ? splitter.split(phrase) : phrase
      return words.every((w) => wordFilter(w))
    }
  }
}
