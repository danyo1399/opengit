/**
 * TypeScript port of coolname (v5.0.0) config loader and wordlist/phrase filter.
 *
 * Derived from alexanderlukanin13/coolname (https://github.com/alexanderlukanin13/coolname),
 * Copyright (c) 2015, Alexander Lukanin — BSD-2-Clause License (see ./LICENSE).
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import {
  ALL_CONF_FIELDS,
  CONF,
  PhraseSplitter,
  getParameterBool,
  getParameterStr,
} from './config'
import {
  ConfigurationError,
  InitializationError,
  type CoolnameConfig,
  type CoolnameConfigList,
  type CoolnamePhraseInput,
} from './types'

const OPTION_LINE_RE = /^\s*([a-z_]+)\s*=\s*(\S.*?)\s*$/
const INT_OPTIONS = new Set<string>([CONF.FIELD.MAX_LENGTH, CONF.FIELD.NUMBER_OF_WORDS])
const BOOL_OPTIONS = new Set<string>([
  CONF.FIELD.ALLOW_WHITESPACE,
  CONF.FIELD.STRIP_WHITESPACE,
  CONF.FIELD.GENERATOR,
])
const STRING_OPTIONS = new Set<string>([CONF.FIELD.SEPARATOR, CONF.FIELD.WORD_REGEX])
const ALL_FIELDS_SET = new Set<string>(ALL_CONF_FIELDS)

function parseOption(line: string): readonly [string, number | boolean | string] {
  const match = OPTION_LINE_RE.exec(line)
  if (!match) {
    throw new Error('Invalid syntax')
  }
  const name = match[1]
  const rawValue = match[2]

  if (INT_OPTIONS.has(name)) {
    if (!/^-?\d+$/.test(rawValue.trim())) {
      throw new Error(`invalid literal for int: '${rawValue}'`)
    }
    return [name, Number.parseInt(rawValue.trim(), 10)]
  }
  if (BOOL_OPTIONS.has(name)) {
    switch (rawValue.trim().toLowerCase()) {
      case '0':
      case 'false':
      case 'no':
        return [name, false]
      case '1':
      case 'true':
      case 'yes':
        return [name, true]
      default:
        throw new Error('Parameter must be a valid boolean')
    }
  }
  if (STRING_OPTIONS.has(name)) {
    return [name, rawValue.trim()]
  }
  if (ALL_FIELDS_SET.has(name)) {
    throw new Error(`Parameter ${name} is not allowed in *.txt files`)
  }
  throw new Error('Unknown parameter')
}

/**
 * Parses a coolname `*.txt` wordlist/phraselist string into a `CoolnameConfigList`.
 */
export function parseWordlistText(
  name: string,
  text: string,
  options?: { separator?: string; stripWhitespace?: boolean },
): CoolnameConfigList {
  const words: string[] = []
  const phrases: string[][] = []
  let maxLength: number | null = null
  let multiword = false
  let numberOfWords: number | null = null
  let separator = options?.separator ?? PhraseSplitter.DEFAULT_SEPARATOR
  let stripWhitespace = options?.stripWhitespace ?? true
  let splitter = new PhraseSplitter(separator, { stripWhitespace, listName: name })
  const extraOptions: Record<string, number | boolean | string> = {}

  const lines = text.split(/\r?\n/)
  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1
    let line = lines[idx]
    const commentIdx = line.indexOf('#')
    if (commentIdx !== -1) {
      line = line.slice(0, commentIdx)
    }
    line = line.trim()
    if (!line) continue

    if (line.includes('=')) {
      if (words.length > 0 || phrases.length > 0) {
        throw new ConfigurationError(
          `Invalid assignment at list '${name}' line ${lineNo}: '${line}' (options must be defined before words)`,
        )
      }
      let optionName: string
      let optionValue: number | boolean | string
      try {
        ;[optionName, optionValue] = parseOption(line)
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err)
        throw new ConfigurationError(`Invalid assignment at list '${name}' line ${lineNo}: '${line}' (${detail})`)
      }

      if (optionName === CONF.FIELD.MAX_LENGTH) {
        maxLength = optionValue as number
      } else if (optionName === CONF.FIELD.NUMBER_OF_WORDS) {
        numberOfWords = optionValue as number
        if (numberOfWords > 1) multiword = true
      } else if (optionName === CONF.FIELD.STRIP_WHITESPACE) {
        stripWhitespace = optionValue as boolean
        splitter = new PhraseSplitter(separator, { stripWhitespace, listName: name })
      } else if (optionName === CONF.FIELD.SEPARATOR) {
        separator = optionValue as string
        splitter = new PhraseSplitter(separator, { stripWhitespace, listName: name })
      }
      extraOptions[optionName] = optionValue
      continue
    }

    let items: string[]
    try {
      items = splitter.split(line)
    } catch (err) {
      throw new ConfigurationError(err instanceof Error ? err.message : String(err))
    }

    if (!multiword) {
      if (items.length === 1) {
        const word = items[0]
        if (maxLength !== null && word.length > maxLength) {
          throw new ConfigurationError(`Word is too long at list '${name}' line ${lineNo}: '${word}'`)
        }
        words.push(word)
        continue
      }
      multiword = true
    }

    if (numberOfWords !== null && items.length !== numberOfWords) {
      throw new ConfigurationError(
        `Phrase has ${items.length} word(s) (while number_of_words=${numberOfWords}) at list '${name}' line ${lineNo}: '${line}'`,
      )
    }
    const charLen = items.reduce((sum, w) => sum + w.length, 0)
    if (maxLength !== null && charLen > maxLength) {
      throw new ConfigurationError(`Phrase is too long at list '${name}' line ${lineNo}: '${line}'`)
    }
    phrases.push(items)
  }

  const result: CoolnameConfigList = multiword
    ? {
        [CONF.FIELD.TYPE]: CONF.TYPE.PHRASES,
        [CONF.FIELD.PHRASES]: [...words.map((w) => [w]), ...phrases],
      }
    : {
        [CONF.FIELD.TYPE]: CONF.TYPE.WORDS,
        [CONF.FIELD.WORDS]: words,
      }

  return Object.assign(result, extraOptions)
}

function loadConfigJsonFile(configFilePath: string): CoolnameConfig {
  let raw: string
  try {
    raw = readFileSync(configFilePath, 'utf8')
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new InitializationError(`Failed to read config from ${configFilePath}: ${detail}`)
  }
  try {
    return JSON.parse(raw) as CoolnameConfig
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new ConfigurationError(`Invalid JSON: ${detail}`)
  }
}

/**
 * Loads a coolname configuration from either a standalone JSON file or a directory
 * containing `config.json` and zero or more `*.txt` wordlist/phraselist files.
 */
export function loadConfig(fileOrDirPath: string): CoolnameConfig {
  let stats: ReturnType<typeof statSync>
  try {
    stats = statSync(fileOrDirPath)
  } catch {
    throw new InitializationError(`File or directory not found: ${fileOrDirPath}`)
  }

  if (stats.isFile()) {
    return loadConfigJsonFile(fileOrDirPath)
  }
  if (!stats.isDirectory()) {
    throw new InitializationError(`File or directory not found: ${fileOrDirPath}`)
  }

  const absDir = path.resolve(fileOrDirPath)
  const config = loadConfigJsonFile(path.join(absDir, 'config.json'))

  let separatorAll: string
  let stripWhitespaceAll: boolean
  try {
    separatorAll = getParameterStr(config, 'all', CONF.FIELD.SEPARATOR, PhraseSplitter.DEFAULT_SEPARATOR)
    stripWhitespaceAll = getParameterBool(config, 'all', CONF.FIELD.STRIP_WHITESPACE, true)
  } catch (err) {
    throw new ConfigurationError(err instanceof Error ? err.message : String(err))
  }

  const entries = readdirSync(absDir)
    .filter((entry) => entry.endsWith('.txt'))
    .sort()

  for (const entry of entries) {
    const name = entry.slice(0, -4)
    const filePath = path.join(absDir, entry)
    let text: string
    try {
      text = readFileSync(filePath, 'utf8')
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      throw new InitializationError(`Failed to read ${filePath}: ${detail}`)
    }
    const wordlist = parseWordlistText(name, text, {
      separator: separatorAll,
      stripWhitespace: stripWhitespaceAll,
    })
    if (Object.prototype.hasOwnProperty.call(config, name)) {
      throw new InitializationError(
        `Conflict: list '${name}' is defined both in config.json and in ${name}.txt file. If it's a '${CONF.TYPE.WORDS}' or '${CONF.TYPE.PHRASES}' list, you should remove it from config.json - ${name}.txt file is enough.`,
      )
    }
    config[name] = wordlist
  }

  return config
}

/**
 * Filters words and phrases in `config` in place according to `wordFilter`,
 * returning `config`. Throws `InitializationError` if any list becomes empty.
 */
export function filterConfig(
  config: CoolnameConfig,
  wordFilter: (word: string) => boolean,
): CoolnameConfig {
  for (const [listName, listConfig] of Object.entries(config)) {
    const listType = listConfig[CONF.FIELD.TYPE]
    if (listType === CONF.TYPE.WORDS) {
      const filtered = (listConfig[CONF.FIELD.WORDS] as string[]).filter((w) => wordFilter(w))
      if (filtered.length === 0) {
        throw new InitializationError(`word_filter returned empty list for words list '${listName}'`)
      }
      listConfig[CONF.FIELD.WORDS] = filtered
    } else if (listType === CONF.TYPE.PHRASES) {
      let phraseFilter: (phrase: CoolnamePhraseInput) => boolean
      let filtered: CoolnamePhraseInput[]
      try {
        phraseFilter = PhraseSplitter.phraseFilter(listConfig, wordFilter, listName)
        filtered = (listConfig[CONF.FIELD.PHRASES] as CoolnamePhraseInput[]).filter((p) => phraseFilter(p))
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err)
        throw new InitializationError(`word_filter failed for phrase list '${listName}': ${detail}`)
      }
      if (filtered.length === 0) {
        throw new InitializationError(`word_filter returned empty list for phrase list '${listName}'`)
      }
      listConfig[CONF.FIELD.PHRASES] = filtered
    }
  }
  return config
}
