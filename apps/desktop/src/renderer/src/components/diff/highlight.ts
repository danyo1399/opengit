/**
 * Syntax highlighting for code views, built on shiki's JavaScript regex engine.
 *
 * Grammars and themes are bundled, so highlighting works offline and never
 * loads code chunks at runtime. Call `setHighlightTheme` once at startup;
 * until the highlighter is ready, `highlightLines` returns no tokens.
 */
import { createHighlighterCore, type HighlighterCore } from 'shiki/core'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'
import githubDark from 'shiki/dist/themes/github-dark-default.mjs'
import githubLight from 'shiki/dist/themes/github-light-default.mjs'
import actionscript from '@shikijs/langs/actionscript'
import ada from '@shikijs/langs/ada'
import asm from '@shikijs/langs/asm'
import bash from '@shikijs/langs/bash'
import bat from '@shikijs/langs/bat'
import c from '@shikijs/langs/c'
import clojure from '@shikijs/langs/clojure'
import cpp from '@shikijs/langs/cpp'
import crystal from '@shikijs/langs/crystal'
import csharp from '@shikijs/langs/csharp'
import css from '@shikijs/langs/css'
import dart from '@shikijs/langs/dart'
import diff from '@shikijs/langs/diff'
import docker from '@shikijs/langs/docker'
import dockerfile from '@shikijs/langs/dockerfile'
import elixir from '@shikijs/langs/elixir'
import erlang from '@shikijs/langs/erlang'
import fsharp from '@shikijs/langs/fsharp'
import glsl from '@shikijs/langs/glsl'
import go from '@shikijs/langs/go'
import graphql from '@shikijs/langs/graphql'
import groovy from '@shikijs/langs/groovy'
import haskell from '@shikijs/langs/haskell'
import hcl from '@shikijs/langs/hcl'
import hlsl from '@shikijs/langs/hlsl'
import html from '@shikijs/langs/html'
import http from '@shikijs/langs/http'
import ini from '@shikijs/langs/ini'
import java from '@shikijs/langs/java'
import javascript from '@shikijs/langs/javascript'
import jsx from '@shikijs/langs/jsx'
import julia from '@shikijs/langs/julia'
import json from '@shikijs/langs/json'
import jsonc from '@shikijs/langs/jsonc'
import kotlin from '@shikijs/langs/kotlin'
import latex from '@shikijs/langs/latex'
import less from '@shikijs/langs/less'
import lisp from '@shikijs/langs/lisp'
import lua from '@shikijs/langs/lua'
import make from '@shikijs/langs/make'
import markdown from '@shikijs/langs/markdown'
import mdx from '@shikijs/langs/mdx'
import nginx from '@shikijs/langs/nginx'
import nim from '@shikijs/langs/nim'
import nix from '@shikijs/langs/nix'
import objectiveC from '@shikijs/langs/objective-c'
import objectiveCpp from '@shikijs/langs/objective-cpp'
import ocaml from '@shikijs/langs/ocaml'
import pascal from '@shikijs/langs/pascal'
import perl from '@shikijs/langs/perl'
import php from '@shikijs/langs/php'
import powershell from '@shikijs/langs/powershell'
import proto from '@shikijs/langs/proto'
import python from '@shikijs/langs/python'
import r from '@shikijs/langs/r'
import ruby from '@shikijs/langs/ruby'
import rust from '@shikijs/langs/rust'
import scala from '@shikijs/langs/scala'
import scheme from '@shikijs/langs/scheme'
import scss from '@shikijs/langs/scss'
import sql from '@shikijs/langs/sql'
import svelte from '@shikijs/langs/svelte'
import swift from '@shikijs/langs/swift'
import tcl from '@shikijs/langs/tcl'
import terraform from '@shikijs/langs/terraform'
import toml from '@shikijs/langs/toml'
import tsx from '@shikijs/langs/tsx'
import typescript from '@shikijs/langs/typescript'
import verilog from '@shikijs/langs/verilog'
import vhdl from '@shikijs/langs/vhdl'
import vim from '@shikijs/langs/vim'
import vue from '@shikijs/langs/vue'
import wgsl from '@shikijs/langs/wgsl'
import xml from '@shikijs/langs/xml'
import yaml from '@shikijs/langs/yaml'
import zig from '@shikijs/langs/zig'

export type HighlightTheme = 'dark' | 'light'

export type TokenStyle = 'italic' | 'bold' | 'bold-italic'

/** A coloured run inside a line, addressed by character offset. */
export interface SyntaxToken {
  offset: number
  length: number
  /** CSS colour; undefined means the theme's default text colour. */
  color: string | undefined
  style?: TokenStyle
}

const LANGUAGES = {
  actionscript,
  ada,
  asm,
  bash,
  bat,
  c,
  clojure,
  cpp,
  crystal,
  csharp,
  css,
  dart,
  diff,
  docker,
  dockerfile,
  elixir,
  erlang,
  fsharp,
  glsl,
  go,
  graphql,
  groovy,
  haskell,
  hcl,
  hlsl,
  html,
  http,
  ini,
  java,
  javascript,
  jsx,
  julia,
  json,
  jsonc,
  kotlin,
  latex,
  less,
  lisp,
  lua,
  make,
  markdown,
  mdx,
  nginx,
  nim,
  nix,
  'objective-c': objectiveC,
  'objective-cpp': objectiveCpp,
  ocaml,
  pascal,
  perl,
  php,
  powershell,
  proto,
  python,
  r,
  ruby,
  rust,
  scala,
  scheme,
  scss,
  sql,
  svelte,
  swift,
  tcl,
  terraform,
  toml,
  tsx,
  typescript,
  verilog,
  vhdl,
  vim,
  vue,
  wgsl,
  xml,
  yaml,
  zig,
}

const BY_EXTENSION: Record<string, string> = {
  as: 'actionscript',
  ada: 'ada',
  adb: 'ada',
  ads: 'ada',
  asm: 'asm',
  s: 'asm',
  bash: 'bash',
  sh: 'bash',
  zsh: 'bash',
  bat: 'bat',
  cmd: 'bat',
  c: 'c',
  h: 'c',
  clj: 'clojure',
  cljc: 'clojure',
  cljs: 'clojure',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  'c++': 'cpp',
  hpp: 'cpp',
  hh: 'cpp',
  hxx: 'cpp',
  cr: 'crystal',
  cs: 'csharp',
  csx: 'csharp',
  css: 'css',
  dart: 'dart',
  diff: 'diff',
  patch: 'diff',
  dockerfile: 'dockerfile',
  ex: 'elixir',
  exs: 'elixir',
  erl: 'erlang',
  hrl: 'erlang',
  fs: 'fsharp',
  fsx: 'fsharp',
  glsl: 'glsl',
  vert: 'glsl',
  frag: 'glsl',
  go: 'go',
  graphql: 'graphql',
  gql: 'graphql',
  groovy: 'groovy',
  gradle: 'groovy',
  jenkinsfile: 'groovy',
  hs: 'haskell',
  hcl: 'hcl',
  hlsl: 'hlsl',
  html: 'html',
  htm: 'html',
  http: 'http',
  ini: 'ini',
  cfg: 'ini',
  conf: 'ini',
  properties: 'ini',
  java: 'java',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'jsx',
  jl: 'julia',
  json: 'json',
  jsonc: 'jsonc',
  'json5': 'jsonc',
  webmanifest: 'jsonc',
  kt: 'kotlin',
  kts: 'kotlin',
  tex: 'latex',
  sty: 'latex',
  less: 'less',
  lisp: 'lisp',
  el: 'lisp',
  lua: 'lua',
  md: 'markdown',
  markdown: 'markdown',
  mdx: 'mdx',
  nginx: 'nginx',
  nim: 'nim',
  nix: 'nix',
  m: 'objective-c',
  mm: 'objective-cpp',
  ml: 'ocaml',
  mli: 'ocaml',
  pas: 'pascal',
  pp: 'pascal',
  pl: 'perl',
  pm: 'perl',
  php: 'php',
  ps1: 'powershell',
  psm1: 'powershell',
  proto: 'proto',
  py: 'python',
  pyi: 'python',
  r: 'r',
  rb: 'ruby',
  rake: 'ruby',
  rs: 'rust',
  scala: 'scala',
  sc: 'scala',
  scm: 'scheme',
  ss: 'scheme',
  scss: 'scss',
  sql: 'sql',
  svelte: 'svelte',
  swift: 'swift',
  tcl: 'tcl',
  tf: 'terraform',
  tfvars: 'terraform',
  toml: 'toml',
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'tsx',
  v: 'verilog',
  sv: 'verilog',
  vhd: 'vhdl',
  vhdl: 'vhdl',
  vim: 'vim',
  viml: 'vim',
  vue: 'vue',
  wgsl: 'wgsl',
  xml: 'xml',
  svg: 'xml',
  plist: 'xml',
  xsl: 'xml',
  xsd: 'xml',
  yml: 'yaml',
  yaml: 'yaml',
  zig: 'zig',
}

const BY_FILE_NAME: Record<string, string> = {
  dockerfile: 'dockerfile',
  makefile: 'make',
  gnumakefile: 'make',
  bsdmakefile: 'make',
  cmakecache: 'ini',
  '.editorconfig': 'ini',
  '.gitconfig': 'ini',
  '.babelrc': 'json',
  '.prettierrc': 'json',
  '.eslintrc': 'jsonc',
  'jenkinsfile': 'groovy',
  'pom.xml': 'xml',
}

const THEMES: Record<HighlightTheme, string> = { dark: 'github-dark-default', light: 'github-light-default' }

let highlighter: HighlighterCore | null = null
let pending: Promise<void> | null = null
let theme: HighlightTheme = 'dark'
const listeners = new Set<() => void>()

/** The shiki language for a file path, or null for files that are not code. */
export function languageForPath(path: string): string | null {
  const base = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1).toLowerCase()
  const dot = base.lastIndexOf('.')
  const extension = dot > 0 ? base.slice(dot + 1) : ''
  return BY_FILE_NAME[base] ?? (extension ? (BY_EXTENSION[extension] ?? null) : null)
}

/** Prepare the highlighter for a theme. Safe to call again when the theme changes. */
export function setHighlightTheme(next: HighlightTheme): Promise<void> {
  const changed = theme !== next
  theme = next
  if (highlighter) {
    if (changed) for (const listener of listeners) listener()
    return Promise.resolve()
  }
  if (!pending) {
    pending = createHighlighterCore({
      themes: [githubDark, githubLight],
      langs: Object.values(LANGUAGES),
      engine: createJavaScriptRegexEngine({ forgiving: true }),
    })
      .then((ready) => {
        highlighter = ready
      })
      .catch(() => {
        // Highlighting is cosmetic: carry on with plain text.
        pending = null
      })
      .then(() => {
        for (const listener of listeners) listener()
      })
  }
  return pending
}

export function isHighlightingReady(): boolean {
  return highlighter !== null
}

/** Be told when highlighting becomes ready or the theme changes. */
export function subscribeHighlighting(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/**
 * Tokenize lines of code. Returns one array of tokens per line; tokens are
 * empty until the highlighter is ready or when the language is unknown.
 */
export function highlightLines(code: readonly string[], language: string | null): SyntaxToken[][] {
  if (code.length === 0) return []
  if (!highlighter || !language || !(language in LANGUAGES)) return code.map(() => [])
  const lines = highlighter.codeToTokensBase(code.join('\n'), { lang: language, theme: THEMES[theme] })
  // shiki offsets are relative to the whole text: make them relative to each line, and give
  // every token a length (a token ends where the next one starts, or at the end of the line).
  let lineStart = 0
  return lines.map((tokens, lineIndex) => {
    const lineLength = code[lineIndex]?.length ?? 0
    lineStart += lineIndex > 0 ? (code[lineIndex - 1]?.length ?? 0) + 1 : 0
    return tokens.map((token, index) => {
      const offset = token.offset - lineStart
      const result: SyntaxToken = {
        offset,
        length: (tokens[index + 1] ? tokens[index + 1].offset - lineStart : lineLength) - offset,
        color: token.color,
      }
      if (token.fontStyle) {
        const italic = (token.fontStyle & 1) !== 0
        const bold = (token.fontStyle & 2) !== 0
        if (italic && bold) result.style = 'bold-italic'
        else if (italic) result.style = 'italic'
        else if (bold) result.style = 'bold'
      }
      return result
    })
  })
}
