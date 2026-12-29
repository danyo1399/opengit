/**
 * TypeScript port of coolname (v5.0.0) grammar AST nodes, config validator, and tree builder.
 *
 * Derived from alexanderlukanin13/coolname (https://github.com/alexanderlukanin13/coolname),
 * Copyright (c) 2015, Alexander Lukanin — BSD-2-Clause License (see ./LICENSE).
 */

import { createHash } from 'node:crypto'
import {
  CONF,
  PhraseSplitter,
  getParameterBool,
  getParameterMatch,
  getParameterStr,
  isPlainObject,
} from './config'
import {
  ConfigurationError,
  InitializationError,
  type CoolnameConfig,
  type CoolnameListLike,
  type CoolnamePhraseInput,
} from './types'

function quoteStr(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function compareStringTuples(a: readonly string[], b: readonly string[]): number {
  const minLen = Math.min(a.length, b.length)
  for (let i = 0; i < minLen; i++) {
    const cmp = compareStrings(a[i], b[i])
    if (cmp !== 0) return cmp
  }
  return a.length - b.length
}

function parseExactInteger(value: unknown, label: string): number {
  if (typeof value === 'boolean' || value === null || value === undefined || value === '') {
    throw new Error(`Invalid ${label} value: expected integer`)
  }
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isInteger(num)) {
    throw new Error(`Invalid ${label} value: expected integer, got ${JSON.stringify(value)}`)
  }
  return num
}

export abstract class AbstractNestedList implements CoolnameListLike {
  length = 0
  multiword: boolean
  lists: CoolnameListLike[]

  protected readonly defaultMultiword: boolean

  constructor(lists: Array<CoolnameListLike | string[]>, defaultMultiword = false) {
    this.defaultMultiword = defaultMultiword
    this.lists = lists.map((x) => (Array.isArray(x) ? new WordList(x) : x))
    this.multiword = this.lists.some((x) => x.multiword) || this.defaultMultiword
  }

  abstract get(index: number): string | string[]

  render(_maxItems?: number): string {
    return `${this.constructor.name}(${this.lists.length}, len=${this.length})`
  }

  toString(): string {
    return this.render()
  }

  squash(hard: boolean, cache: Map<string, CoolnameListLike>): CoolnameListLike {
    if (this.lists.length === 1) {
      return this.lists[0].squash(hard, cache)
    }
    this.lists = this.lists.map((x) => x.squash(hard, cache))
    return this
  }

  write(lines: string[], indent: string, baseIndent: string, maxItems: number): void {
    lines.push(`${baseIndent}${this.render(maxItems)}`)
    const nextIndent = baseIndent + indent
    for (const sublist of this.lists) {
      sublist.write(lines, indent, nextIndent, maxItems)
    }
  }
}

export class WordList extends AbstractNestedList {
  readonly items: readonly string[]
  private cachedHash: string | null = null

  constructor(words: readonly string[]) {
    super([], false)
    this.items = [...words]
    this.length = this.items.length
  }

  get(index: number): string {
    if (index < 0 || index >= this.length) {
      throw new RangeError('list index out of range')
    }
    return this.items[index]
  }

  override squash(_hard: boolean, _cache: Map<string, CoolnameListLike>): CoolnameListLike {
    return this
  }

  override render(maxItems = 4): string {
    const shown = this.items.slice(0, maxItems).map(quoteStr)
    if (this.length > maxItems) shown.push('...')
    return `WordList([${shown.join(', ')}], len=${this.length})`
  }

  get hash(): string {
    if (this.cachedHash !== null) return this.cachedHash
    const h = createHash('sha256')
    h.update(`W:${this.length}:`)
    for (const word of this.items) {
      h.update(word)
      h.update('\0')
    }
    this.cachedHash = h.digest('hex')
    return this.cachedHash
  }
}

export class PhraseList extends AbstractNestedList {
  readonly items: readonly (readonly string[])[]
  private cachedHash: string | null = null

  constructor(phrases: readonly (readonly string[])[]) {
    super([], true)
    this.items = phrases.map((p) => [...p])
    this.length = this.items.length
  }

  get(index: number): string[] {
    if (index < 0 || index >= this.length) {
      throw new RangeError('list index out of range')
    }
    return [...this.items[index]]
  }

  override squash(_hard: boolean, _cache: Map<string, CoolnameListLike>): CoolnameListLike {
    return this
  }

  override render(maxItems = 4): string {
    const shown = this.items
      .slice(0, maxItems)
      .map((p) => `(${p.map(quoteStr).join(', ')}${p.length === 1 ? ',' : ''})`)
    if (this.length > maxItems) shown.push('...')
    return `PhraseList([${shown.join(', ')}], len=${this.length})`
  }

  get hash(): string {
    if (this.cachedHash !== null) return this.cachedHash
    const h = createHash('sha256')
    h.update(`P:${this.length}:`)
    for (const phrase of this.items) {
      h.update(JSON.stringify(phrase))
      h.update('\0')
    }
    this.cachedHash = h.digest('hex')
    return this.cachedHash
  }
}

export class WordAsPhraseWrapper implements CoolnameListLike {
  readonly multiword = true
  readonly length: number
  readonly list: CoolnameListLike

  constructor(list: CoolnameListLike) {
    this.list = list
    this.length = list.length
  }

  get(index: number): string[] {
    const value = this.list.get(index)
    return Array.isArray(value) ? value : [value]
  }

  squash(_hard: boolean, _cache: Map<string, CoolnameListLike>): CoolnameListLike {
    return this
  }

  render(): string {
    return `${this.constructor.name}(${this.list.render()})`
  }

  write(lines: string[], indent: string, baseIndent: string, maxItems: number): void {
    lines.push(`${baseIndent}${this.constructor.name}`)
    this.list.write(lines, indent, baseIndent + indent, maxItems)
  }
}

/**
 * Wrapper used when a generator's top-level node produces single words rather than word arrays.
 */
export class TopLevelMultiWrapper extends WordAsPhraseWrapper {
  constructor(list: CoolnameListLike) {
    super(list)
  }
}

export class NestedList extends AbstractNestedList {
  constructor(lists: Array<CoolnameListLike | string[]>) {
    super(lists, false)
    // If WordList and multiword nodes are mixed in the same NestedList, wrap WordList so get() always returns string[].
    if (this.lists.some((x) => x instanceof WordList) && this.lists.some((x) => x.multiword)) {
      this.lists = this.lists.map((x) => (x instanceof WordList ? new WordAsPhraseWrapper(x) : x))
    }
    // Fattest lists first (stable descending sort by length).
    this.lists.sort((a, b) => b.length - a.length)
    this.length = this.lists.reduce((acc, x) => acc + x.length, 0)
  }

  get(index: number): string | string[] {
    if (index < 0 || index >= this.length) {
      throw new RangeError('list index out of range')
    }
    let i = index
    for (const sublist of this.lists) {
      if (i < sublist.length) {
        return sublist.get(i)
      }
      i -= sublist.length
    }
    throw new RangeError('list index out of range')
  }

  override squash(hard: boolean, cache: Map<string, CoolnameListLike>): CoolnameListLike {
    const result = super.squash(hard, cache)
    if (result === this && hard) {
      if (this.lists.every((x): x is WordList => x instanceof WordList)) {
        const merged = Array.from(new Set(this.lists.flatMap((x) => x.items))).sort(compareStrings)
        const candidate = new WordList(merged)
        const existing = cache.get(candidate.hash)
        if (existing) return existing
        cache.set(candidate.hash, candidate)
        return candidate
      }
      if (this.lists.every((x): x is PhraseList => x instanceof PhraseList)) {
        const seen = new Map<string, readonly string[]>()
        for (const list of this.lists) {
          for (const phrase of list.items) {
            const key = JSON.stringify(phrase)
            if (!seen.has(key)) seen.set(key, phrase)
          }
        }
        const merged = Array.from(seen.values()).sort(compareStringTuples)
        const candidate = new PhraseList(merged)
        const existing = cache.get(candidate.hash)
        if (existing) return existing
        cache.set(candidate.hash, candidate)
        return candidate
      }
    }
    return result
  }
}

export class CartesianList extends AbstractNestedList {
  private readonly listDivs: ReadonlyArray<readonly [CoolnameListLike, number]>

  constructor(lists: Array<CoolnameListLike | string[]>) {
    super(lists, true)
    let total = 1
    for (const x of this.lists) {
      total *= x.length
    }
    this.length = total
    // Precompute O(slots) radix divisors before any subsequent squash(),
    // matching upstream coolname v5.0.0 indexing and combination counts.
    const divs: number[] = [1]
    let prod = 1
    for (let idx = this.lists.length - 1; idx >= 1; idx--) {
      prod *= this.lists[idx].length
      divs.push(prod)
    }
    divs.reverse()
    this.listDivs = this.lists.map((sublist, idx) => [sublist, divs[idx]] as const)
  }

  get(index: number): string[] {
    if (index < 0 || index >= this.length) {
      throw new RangeError('list index out of range')
    }
    let i = index
    const result: string[] = []
    for (const [sublist, div] of this.listDivs) {
      const q = Math.floor(i / div)
      const value = sublist.get(q)
      if (sublist.multiword) {
        result.push(...(value as string[]))
      } else {
        result.push(value as string)
      }
      i %= div
    }
    return result
  }
}

export class Constant extends AbstractNestedList {
  readonly value: string

  constructor(value: string) {
    super([], false)
    this.value = value
    this.length = 1
  }

  get(index: number): string {
    if (index < 0 || index >= this.length) {
      throw new RangeError('list index out of range')
    }
    return this.value
  }

  override render(): string {
    return `Constant(value=${quoteStr(this.value)})`
  }

  random(): string {
    return this.value
  }
}

export class NumberNode implements CoolnameListLike {
  readonly digits: number
  readonly length: number
  readonly multiword = false

  constructor(digits: number) {
    this.digits = digits
    this.length = 10 ** digits - 1
  }

  get(index: number): string {
    if (index < 0 || index >= this.length) {
      throw new RangeError('list index out of range')
    }
    return String(index + 1)
  }

  squash(_hard: boolean, _cache: Map<string, CoolnameListLike>): CoolnameListLike {
    return this
  }

  render(): string {
    return `Number(digits=${this.digits})`
  }

  write(lines: string[], _indent: string, baseIndent: string, _maxItems: number): void {
    lines.push(`${baseIndent}Number(digits=${this.digits})`)
  }
}

const WHITESPACE_RE = /\s+/
const ALL_WHITESPACE_RE = /\s+/g

export function cloneConfig(config: CoolnameConfig): CoolnameConfig {
  return structuredClone(config)
}

export function validateAndNormalizeConfig(config: CoolnameConfig): void {
  try {
    if (!isPlainObject(config)) {
      throw new Error(`Expected config dict, got ${Array.isArray(config) ? 'array' : typeof config}`)
    }
    if (!Object.prototype.hasOwnProperty.call(config, 'all')) {
      throw new Error("Config must have 'all' key")
    }
    if (!isPlainObject(config.all)) {
      throw new Error("Config at key 'all' is not a dict")
    }

    const referencedSublists = new Set<string>()
    for (const [key, listdef] of Object.entries(config)) {
      if (!isPlainObject(listdef)) {
        throw new Error(`Value at key '${key}' is not a dict`)
      }
      if (!Object.prototype.hasOwnProperty.call(listdef, CONF.FIELD.TYPE)) {
        throw new Error(`Config at key '${key}' has no '${CONF.FIELD.TYPE}'`)
      }
      const stripSpaces = getParameterBool(config, key, CONF.FIELD.STRIP_WHITESPACE, true)
      const allowSpaces = getParameterBool(config, key, CONF.FIELD.ALLOW_WHITESPACE, false)
      const wordRegex = getParameterStr(config, key, CONF.FIELD.WORD_REGEX, CONF.WORD_REGEX_DEFAULT)
      const rawMatchWord = getParameterMatch(config, key, CONF.FIELD.WORD_REGEX, CONF.WORD_REGEX_DEFAULT)
      const matchWord = allowSpaces
        ? (s: string) => rawMatchWord(s.replace(ALL_WHITESPACE_RE, ''))
        : rawMatchWord

      const listType = listdef[CONF.FIELD.TYPE]

      if (listType === CONF.TYPE.NESTED || listType === CONF.TYPE.CARTESIAN) {
        const sublists = listdef[CONF.FIELD.LISTS]
        if (sublists === undefined || sublists === null) {
          throw new Error(`Config at key '${key}' has no '${CONF.FIELD.LISTS}'`)
        }
        if (!Array.isArray(sublists) || sublists.length === 0 || !sublists.every((x) => typeof x === 'string')) {
          throw new Error(`Config at key '${key}' has invalid '${CONF.FIELD.LISTS}'`)
        }
        for (const sub of sublists) referencedSublists.add(sub)
      } else if (listType === CONF.TYPE.CONST) {
        if (!Object.prototype.hasOwnProperty.call(listdef, CONF.FIELD.VALUE)) {
          throw new Error(`Config at key '${key}' has no '${CONF.FIELD.VALUE}'`)
        }
        const value = listdef[CONF.FIELD.VALUE]
        if (typeof value !== 'string') {
          throw new Error(`Config at key '${key}' has invalid '${CONF.FIELD.VALUE}' (must be a string)`)
        }
        if (!matchWord(value)) {
          throw new Error(
            `Config at key '${key}' has invalid '${CONF.FIELD.VALUE}' (doesn't match ${CONF.FIELD.WORD_REGEX}='${wordRegex}')`,
          )
        }
      } else if (listType === CONF.TYPE.WORDS) {
        if (!Object.prototype.hasOwnProperty.call(listdef, CONF.FIELD.WORDS)) {
          throw new Error(`Config at key '${key}' has no '${CONF.FIELD.WORDS}'`)
        }
        const words = listdef[CONF.FIELD.WORDS]
        if (!Array.isArray(words)) {
          throw new Error(`Config at key '${key}' has invalid '${CONF.FIELD.WORDS}': expected list[str]`)
        }
        if (words.length === 0) {
          throw new Error(`Config at key '${key}' has invalid '${CONF.FIELD.WORDS}': list is empty`)
        }
        const maxLength =
          listdef[CONF.FIELD.MAX_LENGTH] !== undefined
            ? parseExactInteger(listdef[CONF.FIELD.MAX_LENGTH], CONF.FIELD.MAX_LENGTH)
            : null
        for (let i = 0; i < words.length; i++) {
          const original = words[i]
          if (typeof original !== 'string') {
            throw new Error(
              `Config at key '${key}' has invalid '${CONF.FIELD.WORDS}': expected all words to be str, got ${JSON.stringify(original)}`,
            )
          }
          if (!original) {
            throw new Error(
              `Config at key '${key}' has invalid '${CONF.FIELD.WORDS}': empty word is not allowed`,
            )
          }
          let word = original
          if (stripSpaces) {
            word = word.trim()
            if (!word) {
              throw new Error(
                `Config at key '${key}' has invalid '${CONF.FIELD.WORDS}': whitespace-only word ${JSON.stringify(original)} is not allowed`,
              )
            }
          }
          if (!allowSpaces && WHITESPACE_RE.test(word)) {
            throw new Error(
              `Config at key '${key}' has invalid '${CONF.FIELD.WORDS}': word '${original}' contains whitespace while ${CONF.FIELD.STRIP_WHITESPACE}=${stripSpaces}, ${CONF.FIELD.ALLOW_WHITESPACE}=${allowSpaces}`,
            )
          }
          if (!matchWord(word)) {
            throw new Error(
              `Config at key '${key}' has invalid '${CONF.FIELD.WORDS}': word '${original}' doesn't match ${CONF.FIELD.WORD_REGEX}='${wordRegex}'`,
            )
          }
          if (maxLength !== null && word.length > maxLength) {
            throw new Error(
              `Config at key '${key}' has invalid word '${original}' (longer than ${maxLength} characters)`,
            )
          }
          if (word !== original) {
            words[i] = word
          }
        }
      } else if (listType === CONF.TYPE.PHRASES) {
        if (!Object.prototype.hasOwnProperty.call(listdef, CONF.FIELD.PHRASES)) {
          throw new Error(`Config at key '${key}' has no '${CONF.FIELD.PHRASES}'`)
        }
        const phrases = listdef[CONF.FIELD.PHRASES] as CoolnamePhraseInput[]
        if (!Array.isArray(phrases)) {
          throw new Error(
            `Config at key '${key}' has invalid '${CONF.FIELD.PHRASES}': expected list[str] | list[list[str]]`,
          )
        }
        if (phrases.length === 0) {
          throw new Error(`Config at key '${key}' has invalid '${CONF.FIELD.PHRASES}': list is empty`)
        }
        const numberOfWords =
          listdef[CONF.FIELD.NUMBER_OF_WORDS] !== undefined
            ? parseExactInteger(listdef[CONF.FIELD.NUMBER_OF_WORDS], CONF.FIELD.NUMBER_OF_WORDS)
            : null
        const maxLength =
          listdef[CONF.FIELD.MAX_LENGTH] !== undefined
            ? parseExactInteger(listdef[CONF.FIELD.MAX_LENGTH], CONF.FIELD.MAX_LENGTH)
            : null
        const splitter = PhraseSplitter.fromConfig(listdef, key)
        for (let i = 0; i < phrases.length; i++) {
          const original = phrases[i]
          if (
            original === '' ||
            (Array.isArray(original) && original.length === 0) ||
            original === null ||
            original === undefined
          ) {
            throw new Error(
              `Config at key '${key}' has invalid '${CONF.FIELD.PHRASES}': empty phrase is not allowed`,
            )
          }
          let phrase: string[]
          if (typeof original === 'string') {
            phrase = splitter.split(original)
          } else if (Array.isArray(original) && original.every((x) => typeof x === 'string')) {
            phrase = [...original]
          } else {
            throw new Error(
              `Config at key '${key}' has invalid '${CONF.FIELD.PHRASES}': expected all phrases to be str | list[str], got ${JSON.stringify(original)}`,
            )
          }
          if (phrase.some((x) => !x)) {
            throw new Error(
              `Config at key '${key}' has invalid '${CONF.FIELD.PHRASES}': empty word within phrase ${JSON.stringify(original)} is not allowed`,
            )
          }
          if (stripSpaces) {
            phrase = phrase.map((x) => x.trim())
            if (phrase.some((x) => !x)) {
              throw new Error(
                `Config at key '${key}' has invalid '${CONF.FIELD.PHRASES}': whitespace-only word within phrase ${JSON.stringify(original)} is not allowed while ${CONF.FIELD.STRIP_WHITESPACE}=${stripSpaces}`,
              )
            }
            if (!allowSpaces && phrase.some((x) => WHITESPACE_RE.test(x))) {
              throw new Error(
                `Config at key '${key}' has invalid '${CONF.FIELD.PHRASES}': word within phrase ${JSON.stringify(original)} contains whitespace while ${CONF.FIELD.STRIP_WHITESPACE}=${stripSpaces}, ${CONF.FIELD.ALLOW_WHITESPACE}=${allowSpaces}`,
              )
            }
          }
          if (!phrase.every((x) => matchWord(x))) {
            throw new Error(
              `Config at key '${key}' has invalid '${CONF.FIELD.PHRASES}': word within phrase ${JSON.stringify(original)} doesn't match ${CONF.FIELD.WORD_REGEX}='${wordRegex}'`,
            )
          }
          if (numberOfWords !== null && phrase.length !== numberOfWords) {
            throw new Error(
              `Config at key '${key}' has invalid phrase ${JSON.stringify(original)} (${phrase.length} word(s) but ${CONF.FIELD.NUMBER_OF_WORDS}=${numberOfWords})`,
            )
          }
          const totalChars = phrase.reduce((sum, w) => sum + w.length, 0)
          if (maxLength !== null && totalChars > maxLength) {
            throw new Error(
              `Config at key '${key}' has invalid phrase ${JSON.stringify(original)} (longer than ${maxLength} characters)`,
            )
          }
          phrases[i] = phrase
        }
      } else if (listType === CONF.TYPE.NUMBER) {
        const rawDigits =
          listdef[CONF.FIELD.NUMBER_DIGITS] !== undefined
            ? listdef[CONF.FIELD.NUMBER_DIGITS]
            : CONF.NUMBER_DIGITS_DEFAULT
        const digits = parseExactInteger(rawDigits, CONF.FIELD.NUMBER_DIGITS)
        if (!(digits > 0 && digits <= CONF.NUMBER_DIGITS_MAX)) {
          throw new Error(
            `Config at key '${key}' has invalid '${CONF.FIELD.NUMBER_DIGITS}': must be between 1 and ${CONF.NUMBER_DIGITS_MAX}`,
          )
        }
      } else {
        throw new Error(`Config at key '${key}' has invalid '${CONF.FIELD.TYPE}'`)
      }
    }

    const missing = Array.from(referencedSublists)
      .filter((name) => !Object.prototype.hasOwnProperty.call(config, name))
      .sort(compareStrings)
    if (missing.length > 0) {
      throw new Error(`Lists are referenced but not defined: ${missing.slice(0, 10).join(', ')}`)
    }
  } catch (err) {
    if (err instanceof ConfigurationError) throw err
    throw new ConfigurationError(err instanceof Error ? err.message : String(err))
  }
}

export function createLists(
  config: CoolnameConfig,
  results: Map<string, CoolnameListLike>,
  current: string,
  stack: string[],
  insideCartesian: string | null = null,
): CoolnameListLike {
  const existing = results.get(current)
  if (existing) return existing

  if (stack.includes(current)) {
    throw new ConfigurationError(`Rule '${stack[0]}' is recursive: ${JSON.stringify(stack)}`)
  }
  if (stack.length > 99) {
    throw new ConfigurationError(`Rule '${stack[0]}' is too deep`)
  }

  stack.push(current)
  try {
    const listConfig = config[current]
    const listType = listConfig[CONF.FIELD.TYPE]
    let node: CoolnameListLike

    if (listType === CONF.TYPE.WORDS) {
      node = new WordList(listConfig[CONF.FIELD.WORDS] as string[])
    } else if (listType === CONF.TYPE.PHRASES) {
      node = new PhraseList(listConfig[CONF.FIELD.PHRASES] as string[][])
    } else if (listType === CONF.TYPE.NESTED) {
      const sublists = listConfig[CONF.FIELD.LISTS] as string[]
      node = new NestedList(sublists.map((x) => createLists(config, results, x, stack, insideCartesian)))
    } else if (listType === CONF.TYPE.CARTESIAN) {
      if (insideCartesian !== null) {
        throw new ConfigurationError(
          `Cartesian list '${insideCartesian}' contains another Cartesian list '${current}'. Nested Cartesian lists are not allowed.`,
        )
      }
      const sublists = listConfig[CONF.FIELD.LISTS] as string[]
      node = new CartesianList(sublists.map((x) => createLists(config, results, x, stack, current)))
    } else if (listType === CONF.TYPE.CONST) {
      node = new Constant(listConfig[CONF.FIELD.VALUE] as string)
    } else if (listType === CONF.TYPE.NUMBER) {
      const rawDigits =
        listConfig[CONF.FIELD.NUMBER_DIGITS] !== undefined
          ? Number(listConfig[CONF.FIELD.NUMBER_DIGITS])
          : CONF.NUMBER_DIGITS_DEFAULT
      node = new NumberNode(rawDigits)
    } else {
      throw new InitializationError(`Unknown list type: ${JSON.stringify(listType)}`)
    }

    results.set(current, node)
    return node
  } finally {
    stack.pop()
  }
}
