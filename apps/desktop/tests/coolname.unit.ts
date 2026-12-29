import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CartesianList,
  ConfigurationError,
  Constant,
  DEFAULT_COOLNAME_CONFIG,
  InitializationError,
  NestedList,
  NumberNode,
  PhraseList,
  PhraseSplitter,
  PhraseSplitterError,
  RandomGenerator,
  WordAsPhraseWrapper,
  WordList,
  createDefaultCoolnameConfig,
  createSeededRng,
  cryptoRng,
  filterConfig,
  generate,
  generateSlug,
  getCombinationsCount,
  getDefaultGenerator,
  loadConfig,
  parseWordlistText,
  type CoolnameConfig,
  type CoolnameRng,
} from '../src/main/coolname'
import { isValidBotId } from '../src/shared/bots'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-coolname-unit-'))
  tempDirs.push(dir)
  return dir
}

function cyclingRng(values: readonly number[]): CoolnameRng {
  let idx = 0
  return {
    nextInt(maxExclusive: number): number {
      const value = values[idx % values.length]
      idx++
      return value % maxExclusive
    },
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

describe('coolname v5.0.0 TypeScript port — built-in data and counts', () => {
  it('matches upstream v5.0.0 combination counts for patterns 2, 3, 4, and all', () => {
    expect(getCombinationsCount(2)).toBe(370_170)
    expect(getCombinationsCount('2')).toBe(370_170)
    expect(getCombinationsCount(3)).toBe(365_733_117)
    expect(getCombinationsCount(4)).toBe(83_564_101_798)
    expect(getCombinationsCount()).toBe(83_930_205_085)
    expect(getCombinationsCount(null)).toBe(83_930_205_085)
    expect(getCombinationsCount('all')).toBe(83_930_205_085)
    expect(getCombinationsCount(2) + getCombinationsCount(3) + getCombinationsCount(4)).toBe(
      getCombinationsCount(),
    )
  })

  it('bundles all 15 upstream word/phrase lists (1,841 entries) with lowercase ASCII tokens', () => {
    let listCount = 0
    let entryCount = 0
    for (const entry of Object.values(DEFAULT_COOLNAME_CONFIG)) {
      if (entry.type === 'words') {
        listCount++
        const words = entry.words ?? []
        entryCount += words.length
        for (const word of words) {
          expect(word).toMatch(/^[a-z]+$/)
          expect(word).not.toBe('bot')
        }
      } else if (entry.type === 'phrases') {
        listCount++
        const phrases = entry.phrases ?? []
        entryCount += phrases.length
        for (const phrase of phrases) {
          expect(Array.isArray(phrase)).toBe(true)
          for (const word of phrase as string[]) {
            expect(word).toMatch(/^[a-z]+$/)
            expect(word).not.toBe('bot')
          }
        }
      }
    }
    expect(listCount).toBe(15)
    expect(entryCount).toBe(1_841)
  })

  it('matches upstream v5.0.0 index-to-tokens mapping for boundary and sample indices', () => {
    const gen = getDefaultGenerator()
    expect(gen.getAtIndex(0, 2)).toEqual(['acrid', 'earthworm'])
    expect(gen.getAtIndex(1, 2)).toEqual(['acrid', 'leech'])
    expect(gen.getAtIndex(42, 2)).toEqual(['acrid', 'pronghorn'])
    expect(gen.getAtIndex(12_345, 2)).toEqual(['fuzzy', 'barnacle'])
    expect(gen.getAtIndex(370_169, 2)).toEqual(['woodoo', 'wyvern'])

    expect(gen.getAtIndex(0, 3)).toEqual(['acrid', 'acrid', 'earthworm'])
    expect(gen.getAtIndex(12_345, 3)).toEqual(['acrid', 'fuzzy', 'barnacle'])
    expect(gen.getAtIndex(365_733_116, 3)).toEqual(['zebra', 'shark', 'from', 'wonderland'])

    expect(gen.getAtIndex(0, 4)).toEqual(['acrid', 'acrid', 'earthworm', 'of', 'anger'])
    expect(gen.getAtIndex(83_564_101_797, 4)).toEqual(['new', 'zebra', 'shark', 'from', 'wonderland'])

    expect(gen.getAtIndex(0)).toEqual(['acrid', 'acrid', 'earthworm', 'of', 'anger'])
    expect(gen.getAtIndex(83_930_205_084)).toEqual(['woodoo', 'wyvern'])
  })

  it('produces valid unprefixed slugs across patterns 2, 3, 4, and all satisfying constraints and BOT_ID_PATTERN', () => {
    for (let i = 0; i < 60; i++) {
      const words2 = generate(2)
      expect(words2).toHaveLength(2)
      expect(new Set(words2).size).toBe(2)
      expect(new Set(words2.map((w) => w.slice(0, 4))).size).toBe(2)
      const slug2 = words2.join('-')
      expect(slug2).toMatch(/^[a-z]+-[a-z]+$/)
      expect(slug2.startsWith('bot-')).toBe(false)
      expect(slug2.length).toBeLessThanOrEqual(50)
      expect(isValidBotId(slug2)).toBe(true)
    }

    for (const pattern of [2, 3, 4, undefined] as const) {
      const slug = generateSlug(pattern)
      const words = slug.split('-')
      expect(new Set(words).size).toBe(words.length)
      expect(new Set(words.map((w) => w.slice(0, 4))).size).toBe(words.length)
      expect(slug.length).toBeLessThanOrEqual(50)
      expect(slug.startsWith('bot-')).toBe(false)
      expect(isValidBotId(slug)).toBe(true)
    }
  })

  it('supports deterministic seeded output stability across instances', () => {
    const g1 = new RandomGenerator(createDefaultCoolnameConfig(), createSeededRng(203))
    const g2 = new RandomGenerator(createDefaultCoolnameConfig(), createSeededRng(203))

    const seq1 = [g1.generateSlug(2), g1.generateSlug(2), g1.generateSlug(3), g1.generateSlug(4), g1.generateSlug()]
    const seq2 = [g2.generateSlug(2), g2.generateSlug(2), g2.generateSlug(3), g2.generateSlug(4), g2.generateSlug()]
    expect(seq1).toEqual(seq2)
    for (const slug of seq1) {
      expect(isValidBotId(slug)).toBe(true)
      expect(slug.startsWith('bot-')).toBe(false)
    }

    const s1 = new RandomGenerator(createDefaultCoolnameConfig(), createSeededRng('opengit-seed'))
    const s2 = new RandomGenerator(createDefaultCoolnameConfig(), createSeededRng('opengit-seed'))
    expect([s1.generate(2), s1.generate(2)]).toEqual([s2.generate(2), s2.generate(2)])
  })

  it('validates the built-in config without throwing or hanging checks', () => {
    const warnings: string[] = []
    const gen = new RandomGenerator(createDefaultCoolnameConfig(), {
      rng: createSeededRng(42),
      onWarning: (msg) => warnings.push(msg),
    })
    expect(warnings).toEqual([])
    expect(gen.generateSlug(2)).toMatch(/^[a-z]+-[a-z]+$/)
  })
})

describe('coolname grammar nodes and sampling', () => {
  it('supports NestedList descending-length ordering and bounds checking', () => {
    const nested = new NestedList([
      ['1', '2', '3'],
      ['4', '5'],
      ['6', '7', '8', '9'],
    ])
    expect(nested.length).toBe(9)
    expect(Array.from({ length: 9 }, (_, i) => nested.get(i))).toEqual([
      '6',
      '7',
      '8',
      '9',
      '1',
      '2',
      '3',
      '4',
      '5',
    ])
    expect(() => nested.get(9)).toThrow(RangeError)
    expect(() => nested.get(-1)).toThrow(RangeError)
  })

  it('supports CartesianList O(slots) decoding and nesting inside NestedList', () => {
    const cart = new CartesianList([
      ['1', '2', '3'],
      ['4', '5'],
      ['6', '7', '8', '9'],
    ])
    expect(cart.length).toBe(24)
    expect(cart.get(0)).toEqual(['1', '4', '6'])
    expect(cart.get(1)).toEqual(['1', '4', '7'])
    expect(cart.get(4)).toEqual(['1', '5', '6'])
    expect(cart.get(8)).toEqual(['2', '4', '6'])
    expect(cart.get(23)).toEqual(['3', '5', '9'])

    const union = new NestedList([
      new CartesianList([
        ['10', '11'],
        ['12', '13'],
      ]),
      cart,
    ])
    expect(union.length).toBe(28)
    expect(union.get(0)).toEqual(['1', '4', '6'])
    expect(union.get(23)).toEqual(['3', '5', '9'])
    expect(union.get(24)).toEqual(['10', '12'])
    expect(union.get(27)).toEqual(['11', '13'])
  })

  it('supports WordList, PhraseList, WordAsPhraseWrapper, Constant, NumberNode, and render()', () => {
    const phraseList = new PhraseList([
      ['black', 'cat'],
      ['white', 'dog'],
    ])
    expect(phraseList.length).toBe(2)
    expect(phraseList.multiword).toBe(true)
    expect(phraseList.get(0)).toEqual(['black', 'cat'])
    expect(phraseList.render()).toBe("PhraseList([('black', 'cat'), ('white', 'dog')], len=2)")

    const wrapper = new WordAsPhraseWrapper(new WordList(['one', 'two']))
    expect(wrapper.get(0)).toEqual(['one'])
    expect(wrapper.get(1)).toEqual(['two'])

    const constant = new Constant('of')
    expect(constant.random()).toBe('of')
    expect(constant.get(0)).toBe('of')

    const numNode = new NumberNode(3)
    expect(numNode.length).toBe(999)
    expect(numNode.get(0)).toBe('1')
    expect(numNode.get(998)).toBe('999')

    const gen = new RandomGenerator(
      {
        all: { type: 'cartesian', lists: ['word', 'num'] },
        word: { type: 'words', words: ['dog', 'cat', 'bird'] },
        num: { type: 'number', digits: 3 },
      },
      cyclingRng([578 + 999]),
    )
    expect(gen.getCombinationsCount()).toBe(2997)
    expect(gen.generateSlug()).toBe('cat-579')
    expect(gen.render()).toBe(
      "RandomGenerator\n  CartesianList(2, len=2997)\n    WordList(['dog', 'cat', 'bird'], len=3)\n    Number(digits=3)\n",
    )
  })

  it('supports custom generator patterns, mixed words/phrases, Unicode configs, and degenerate single-word configs', () => {
    const custom = new RandomGenerator(
      {
        all: { type: 'cartesian', lists: ['size', 'color', 'fruit'] },
        justcolor: { type: 'cartesian', generator: true, lists: ['color', 'fruit'] },
        size: { type: 'words', words: ['small', 'large'] },
        color: { type: 'words', words: ['green', 'yellow'] },
        fruit: { type: 'words', words: ['apple', 'banana'] },
      },
      cyclingRng([0]),
    )
    expect(custom.generateSlug()).toBe('small-green-apple')
    expect(custom.generateSlug('justcolor')).toBe('green-apple')
    expect(() => custom.generateSlug('nonexistent')).toThrow(RangeError)

    const mixed = new RandomGenerator(
      {
        all: { type: 'cartesian', lists: ['a', 'nested'] },
        a: { type: 'const', value: 'a' },
        nested: { type: 'nested', lists: ['words', 'phrases'] },
        words: { type: 'words', words: ['one', 'two'] },
        phrases: { type: 'phrases', phrases: ['three four', ['five', 'six']] },
      },
      cyclingRng([0, 1, 2, 3]),
    )
    expect([
      mixed.generateSlug(),
      mixed.generateSlug(),
      mixed.generateSlug(),
      mixed.generateSlug(),
    ].sort()).toEqual(['a-five-six', 'a-one', 'a-three-four', 'a-two'])

    const unicode = new RandomGenerator(
      {
        all: { type: 'cartesian', lists: ['прилагательное', 'существительное'] },
        прилагательное: { type: 'words', words: ['белый', 'черный'] },
        существительное: { type: 'words', words: ['круг', 'квадрат'] },
      },
      cyclingRng([0, 1, 2, 3]),
    )
    expect(unicode.generateSlug()).toBe('белый-круг')
    expect(unicode.generateSlug()).toBe('белый-квадрат')
    expect(unicode.generateSlug()).toBe('черный-круг')
    expect(unicode.generate()).toEqual(['черный', 'квадрат'])

    const degenerate = new RandomGenerator({
      all: { type: 'words', words: ['alpha', 'beta'] },
    })
    expect(['alpha', 'beta']).toContain(degenerate.generateSlug())
  })

  it('ignores unreferenced numeric keys without generator: true while still registering independent generator: true patterns', () => {
    const restricted = createDefaultCoolnameConfig()
    restricted.all.lists = ['2']

    const gen = new RandomGenerator(restricted, createSeededRng(203))
    expect(gen.getCombinationsCount()).toBe(370_170)
    expect(gen.getCombinationsCount(2)).toBe(370_170)
    expect(gen.generateSlug()).toMatch(/^[a-z]+-[a-z]+$/)
    expect(gen.generateSlug(2)).toMatch(/^[a-z]+-[a-z]+$/)
    expect(() => gen.generateSlug(3)).toThrow(RangeError)
    expect(() => gen.generateSlug(4)).toThrow(RangeError)

    // Unreferenced numeric key explicitly marked generator: true is still built and callable.
    const withStandaloneNumeric = createDefaultCoolnameConfig()
    withStandaloneNumeric.all.lists = ['2']
    withStandaloneNumeric['3'].generator = true
    const genWithStandalone = new RandomGenerator(withStandaloneNumeric, createSeededRng(203))
    expect(genWithStandalone.getCombinationsCount()).toBe(370_170)
    expect(genWithStandalone.getCombinationsCount(3)).toBe(365_733_117)
    expect(genWithStandalone.generateSlug(3)).toMatch(/^[a-z]+(?:-[a-z]+)+$/)
    expect(() => genWithStandalone.generateSlug(4)).toThrow(RangeError)
  })
})

describe('coolname rejection constraints and validation', () => {
  it('enforces ensure_unique, ensure_unique_prefix, and max_slug_length', () => {
    const dupConfig: CoolnameConfig = {
      all: { type: 'cartesian', lists: ['a', 'of', 'b'], ensure_unique: false },
      a: { type: 'words', words: ['one', 'two'] },
      of: { type: 'const', value: 'of' },
      b: { type: 'words', words: ['one', 'two'] },
    }
    const allowDup = new RandomGenerator(dupConfig, cyclingRng([0, 1, 2, 3]))
    expect(allowDup.generateSlug()).toBe('one-of-one')
    expect(allowDup.generateSlug()).toBe('one-of-two')

    const warnings: string[] = []
    const noDup = new RandomGenerator(
      { ...dupConfig, all: { ...dupConfig.all, ensure_unique: true } },
      { rng: cyclingRng([0, 1, 2, 3]), onWarning: (msg) => warnings.push(msg) },
    )
    expect(noDup.generateSlug()).toBe('one-of-two')
    expect(noDup.generateSlug()).toBe('two-of-one')
    expect(warnings.length).toBeGreaterThanOrEqual(1)

    const prefixGen = new RandomGenerator(
      {
        all: { type: 'cartesian', lists: ['w1', 'w2'], ensure_unique_prefix: 4 },
        w1: { type: 'words', words: ['brave', 'agile'] },
        w2: { type: 'words', words: ['bravery', 'brass', 'agility', 'age'] },
      },
      cyclingRng([0, 1, 2, 3, 4, 5, 6, 7]),
    )
    const prefixResults = Array.from({ length: 6 }, () => prefixGen.generateSlug())
    expect(prefixResults).toEqual([
      'brave-brass',
      'brave-agility',
      'brave-age',
      'agile-bravery',
      'agile-brass',
      'agile-age',
    ])

    const lenGen = new RandomGenerator(
      {
        all: { type: 'cartesian', lists: ['one', 'two'], max_slug_length: 9 },
        one: { type: 'words', words: ['big', 'small'] },
        two: { type: 'words', words: ['cat', 'tiger'] },
      },
      cyclingRng([0, 1, 2, 3]),
    )
    expect(new Set([lenGen.generateSlug(), lenGen.generateSlug(), lenGen.generateSlug()])).toEqual(
      new Set(['big-cat', 'big-tiger', 'small-cat']),
    )
  })

  it('rejects impossible/hanging configs, invalid configs, and stuck RNGs', () => {
    expect(
      () =>
        new RandomGenerator({
          all: { type: 'cartesian', lists: ['one', 'one'], ensure_unique: true },
          one: { type: 'words', words: ['same', 'same'] },
        }),
    ).toThrow(ConfigurationError)

    expect(
      () =>
        new RandomGenerator({
          all: { type: 'cartesian', lists: ['w1', 'w2'], ensure_unique_prefix: 4 },
          w1: { type: 'words', words: ['brave'] },
          w2: { type: 'words', words: ['bravery'] },
        }),
    ).toThrow(ConfigurationError)

    expect(
      () =>
        new RandomGenerator({
          all: { type: 'cartesian', lists: ['one', 'two'], max_slug_length: 3 },
          one: { type: 'words', words: ['alpha'] },
          two: { type: 'words', words: ['bravo'] },
        }),
    ).toThrow(ConfigurationError)

    expect(
      () =>
        new RandomGenerator({
          all: { type: 'words', words: ['one'], ensure_unique_prefix: 0 },
        }),
    ).toThrow(ConfigurationError)

    expect(
      () =>
        new RandomGenerator({
          all: { type: 'nested', lists: ['a'] },
          a: { type: 'nested', lists: ['all'] },
        }),
    ).toThrow(/recursive/i)

    expect(
      () =>
        new RandomGenerator({
          all: { type: 'cartesian', lists: ['w', 'c'] },
          w: { type: 'words', words: ['one'] },
          c: { type: 'cartesian', lists: ['w', 'w'] },
        }),
    ).toThrow(/Nested Cartesian/i)

    expect(
      () =>
        new RandomGenerator({
          all: { type: 'number', digits: 0 },
        }),
    ).toThrow(ConfigurationError)

    // Pathological stuck RNG always returning a rejected index must fail safely rather than hang.
    const stuck = new RandomGenerator(
      {
        all: { type: 'cartesian', lists: ['a', 'b'], ensure_unique: true, __nocheck: true },
        a: { type: 'words', words: ['same', 'good'] },
        b: { type: 'words', words: ['same', 'fine'] },
      },
      { nextInt: () => 0 },
    )
    expect(() => stuck.generateSlug()).toThrow(ConfigurationError)
  })
})

describe('coolname loader, filterConfig, PhraseSplitter, and cryptoRng', () => {
  it('loads custom directory configs with *.txt wordlists/phraselists and applies filterConfig', async () => {
    const dir = await makeTempDir()
    await fs.writeFile(
      path.join(dir, 'config.json'),
      JSON.stringify({
        all: { type: 'cartesian', lists: ['adj', 'noun'] },
      }),
      'utf8',
    )
    await fs.writeFile(
      path.join(dir, 'adj.txt'),
      ['# comment', 'max_length = 8', 'swift', 'calm', 'bright'].join('\n'),
      'utf8',
    )
    await fs.writeFile(
      path.join(dir, 'noun.txt'),
      ['# phrases auto-detected', 'fox', 'sea otter', 'red panda'].join('\n'),
      'utf8',
    )

    const loaded = loadConfig(dir)
    filterConfig(loaded, (word) => !word.includes('a'))
    const gen = new RandomGenerator(loaded, createSeededRng(7))
    // Remaining adj: ['swift', 'bright'], remaining noun: [['fox']]
    expect(gen.getCombinationsCount()).toBe(2)
    const slug = gen.generateSlug()
    expect(['swift-fox', 'bright-fox']).toContain(slug)

    // Filtering out every word raises InitializationError.
    expect(() => filterConfig(createDefaultCoolnameConfig(), () => false)).toThrow(InitializationError)
  })

  it('loads standalone JSON config and rejects conflicts or missing paths', async () => {
    const dir = await makeTempDir()
    const jsonPath = path.join(dir, 'custom.json')
    await fs.writeFile(
      jsonPath,
      JSON.stringify({
        all: { type: 'cartesian', lists: ['n', 'n'] },
        n: { type: 'words', words: ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'] },
      }),
      'utf8',
    )
    const gen = new RandomGenerator(loadConfig(jsonPath), cyclingRng([35]))
    expect(gen.generateSlug()).toBe('3-5')

    expect(() => loadConfig(path.join(dir, 'does-not-exist'))).toThrow(InitializationError)

    const conflictDir = await makeTempDir()
    await fs.writeFile(
      path.join(conflictDir, 'config.json'),
      JSON.stringify({
        all: { type: 'nested', lists: ['dup'] },
        dup: { type: 'words', words: ['a'] },
      }),
      'utf8',
    )
    await fs.writeFile(path.join(conflictDir, 'dup.txt'), 'b\n', 'utf8')
    expect(() => loadConfig(conflictDir)).toThrow(/Conflict/i)
  })

  it('parses wordlist text options and enforces PhraseSplitter rules', () => {
    const parsed = parseWordlistText('phrases', 'number_of_words = 2\nmax_length = 12\nred fox\nblue jay\n')
    expect(parsed).toMatchObject({
      type: 'phrases',
      number_of_words: 2,
      max_length: 12,
      phrases: [
        ['red', 'fox'],
        ['blue', 'jay'],
      ],
    })
    expect(() => parseWordlistText('bad', 'alpha\nmax_length = 5\n')).toThrow(ConfigurationError)

    const splitter = new PhraseSplitter('re:\\s*\\|\\s*')
    expect(splitter.split(' alpha | beta | gamma ')).toEqual(['alpha', 'beta', 'gamma'])
    expect(() => splitter.split('')).toThrow(PhraseSplitterError)
  })

  it('supports cryptoRng for small, pattern-all, and >48-bit safe integer ranges', () => {
    expect(cryptoRng.nextInt(1)).toBe(0)
    const small = cryptoRng.nextInt(10)
    expect(Number.isInteger(small)).toBe(true)
    expect(small).toBeGreaterThanOrEqual(0)
    expect(small).toBeLessThan(10)

    const hugeMax = 2 ** 50 + 123
    const huge = cryptoRng.nextInt(hugeMax)
    expect(Number.isSafeInteger(huge)).toBe(true)
    expect(huge).toBeGreaterThanOrEqual(0)
    expect(huge).toBeLessThan(hugeMax)

    expect(() => cryptoRng.nextInt(0)).toThrow(RangeError)
  })
})
