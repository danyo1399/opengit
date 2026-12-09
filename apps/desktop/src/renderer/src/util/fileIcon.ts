import { baseName } from '@renderer/util/format'

/** Semantic palette tones for Seti-inspired file type icons. */
export type FileIconTone = 'blue' | 'cyan' | 'yellow' | 'orange' | 'red' | 'pink' | 'purple' | 'green' | 'teal' | 'muted'

/** Supported file type icon identifiers. */
export type FileIconKind =
  | 'typescript'
  | 'react-ts'
  | 'javascript'
  | 'react'
  | 'html'
  | 'css'
  | 'scss'
  | 'less'
  | 'json'
  | 'yaml'
  | 'toml'
  | 'xml'
  | 'svg'
  | 'markdown'
  | 'readme'
  | 'python'
  | 'rust'
  | 'go'
  | 'java'
  | 'kotlin'
  | 'c'
  | 'cpp'
  | 'csharp'
  | 'ruby'
  | 'php'
  | 'swift'
  | 'dart'
  | 'elixir'
  | 'lua'
  | 'scala'
  | 'zig'
  | 'vue'
  | 'svelte'
  | 'astro'
  | 'shell'
  | 'sql'
  | 'graphql'
  | 'prisma'
  | 'docker'
  | 'git'
  | 'npm'
  | 'lock'
  | 'tsconfig'
  | 'env'
  | 'config'
  | 'makefile'
  | 'eslint'
  | 'prettier'
  | 'vite'
  | 'license'
  | 'image'
  | 'pdf'
  | 'archive'
  | 'font'
  | 'video'
  | 'audio'
  | 'csv'
  | 'text'
  | 'default'

/** Resolved icon kind and theme color tone for a file path. */
export interface FileIconSpec {
  kind: FileIconKind
  tone: FileIconTone
}

const DEFAULT_SPEC: FileIconSpec = { kind: 'default', tone: 'muted' }

const EXACT_FILENAMES: Record<string, FileIconSpec> = {
  'package.json': { kind: 'npm', tone: 'green' },

  'package-lock.json': { kind: 'lock', tone: 'yellow' },
  'pnpm-lock.yaml': { kind: 'lock', tone: 'yellow' },
  'yarn.lock': { kind: 'lock', tone: 'yellow' },
  'bun.lock': { kind: 'lock', tone: 'yellow' },
  'bun.lockb': { kind: 'lock', tone: 'yellow' },
  'cargo.lock': { kind: 'lock', tone: 'yellow' },
  'gemfile.lock': { kind: 'lock', tone: 'yellow' },
  'poetry.lock': { kind: 'lock', tone: 'yellow' },
  'uv.lock': { kind: 'lock', tone: 'yellow' },
  'composer.lock': { kind: 'lock', tone: 'yellow' },
  'podfile.lock': { kind: 'lock', tone: 'yellow' },
  'flake.lock': { kind: 'lock', tone: 'yellow' },
  'mix.lock': { kind: 'lock', tone: 'yellow' },
  'pubspec.lock': { kind: 'lock', tone: 'yellow' },
  'packages.lock.json': { kind: 'lock', tone: 'yellow' },

  'tsconfig.json': { kind: 'tsconfig', tone: 'blue' },
  'jsconfig.json': { kind: 'javascript', tone: 'yellow' },

  dockerfile: { kind: 'docker', tone: 'blue' },
  containerfile: { kind: 'docker', tone: 'blue' },
  '.dockerignore': { kind: 'docker', tone: 'blue' },
  'docker-compose.yml': { kind: 'docker', tone: 'blue' },
  'docker-compose.yaml': { kind: 'docker', tone: 'blue' },
  'compose.yml': { kind: 'docker', tone: 'blue' },
  'compose.yaml': { kind: 'docker', tone: 'blue' },

  '.gitignore': { kind: 'git', tone: 'orange' },
  '.gitattributes': { kind: 'git', tone: 'orange' },
  '.gitmodules': { kind: 'git', tone: 'orange' },
  '.gitkeep': { kind: 'git', tone: 'orange' },
  '.gitconfig': { kind: 'git', tone: 'orange' },
  '.gitmessage': { kind: 'git', tone: 'orange' },
  '.mailmap': { kind: 'git', tone: 'orange' },

  '.env': { kind: 'env', tone: 'yellow' },

  license: { kind: 'license', tone: 'yellow' },
  licence: { kind: 'license', tone: 'yellow' },
  copying: { kind: 'license', tone: 'yellow' },
  unlicense: { kind: 'license', tone: 'yellow' },

  readme: { kind: 'readme', tone: 'blue' },
  'readme.md': { kind: 'readme', tone: 'blue' },
  'readme.mdx': { kind: 'readme', tone: 'blue' },
  'readme.txt': { kind: 'readme', tone: 'blue' },
  'readme.rst': { kind: 'readme', tone: 'blue' },

  makefile: { kind: 'makefile', tone: 'orange' },
  gnumakefile: { kind: 'makefile', tone: 'orange' },
  'cmakelists.txt': { kind: 'makefile', tone: 'orange' },
  justfile: { kind: 'makefile', tone: 'orange' },
  rakefile: { kind: 'makefile', tone: 'orange' },
  procfile: { kind: 'makefile', tone: 'orange' },

  gemfile: { kind: 'ruby', tone: 'red' },
  podfile: { kind: 'ruby', tone: 'red' },
  fastfile: { kind: 'ruby', tone: 'red' },
  appfile: { kind: 'ruby', tone: 'red' },
  brewfile: { kind: 'ruby', tone: 'red' },
  vagrantfile: { kind: 'ruby', tone: 'red' },

  'go.mod': { kind: 'go', tone: 'cyan' },
  'go.sum': { kind: 'go', tone: 'cyan' },
  'go.work': { kind: 'go', tone: 'cyan' },

  'cargo.toml': { kind: 'rust', tone: 'orange' },

  'pyproject.toml': { kind: 'python', tone: 'blue' },
  pipfile: { kind: 'python', tone: 'blue' },
  'requirements.txt': { kind: 'python', tone: 'blue' },

  '.bashrc': { kind: 'shell', tone: 'green' },
  '.bash_profile': { kind: 'shell', tone: 'green' },
  '.zshrc': { kind: 'shell', tone: 'green' },
  '.zprofile': { kind: 'shell', tone: 'green' },
  '.profile': { kind: 'shell', tone: 'green' },

  '.editorconfig': { kind: 'config', tone: 'muted' },
  '.npmrc': { kind: 'config', tone: 'muted' },
  '.nvmrc': { kind: 'config', tone: 'muted' },
  '.node-version': { kind: 'config', tone: 'muted' },
  '.python-version': { kind: 'config', tone: 'muted' },
  '.ruby-version': { kind: 'config', tone: 'muted' },
  '.tool-versions': { kind: 'config', tone: 'muted' },
  '.browserslistrc': { kind: 'config', tone: 'muted' },
  '.yarnrc': { kind: 'config', tone: 'muted' },
  '.yarnrc.yml': { kind: 'config', tone: 'muted' },

  '.eslintrc': { kind: 'eslint', tone: 'purple' },
  '.eslintrc.js': { kind: 'eslint', tone: 'purple' },
  '.eslintrc.cjs': { kind: 'eslint', tone: 'purple' },
  '.eslintrc.mjs': { kind: 'eslint', tone: 'purple' },
  '.eslintrc.json': { kind: 'eslint', tone: 'purple' },
  '.eslintrc.yml': { kind: 'eslint', tone: 'purple' },
  '.eslintrc.yaml': { kind: 'eslint', tone: 'purple' },
  '.eslintignore': { kind: 'eslint', tone: 'purple' },

  '.prettierrc': { kind: 'prettier', tone: 'teal' },
  '.prettierrc.js': { kind: 'prettier', tone: 'teal' },
  '.prettierrc.cjs': { kind: 'prettier', tone: 'teal' },
  '.prettierrc.mjs': { kind: 'prettier', tone: 'teal' },
  '.prettierrc.json': { kind: 'prettier', tone: 'teal' },
  '.prettierrc.yml': { kind: 'prettier', tone: 'teal' },
  '.prettierrc.yaml': { kind: 'prettier', tone: 'teal' },
  '.prettierignore': { kind: 'prettier', tone: 'teal' },
}

const FILENAME_PATTERNS: ReadonlyArray<readonly [RegExp, FileIconSpec]> = [
  [/^tsconfig\..+\.json$/, { kind: 'tsconfig', tone: 'blue' }],
  [/^jsconfig\..+\.json$/, { kind: 'javascript', tone: 'yellow' }],
  [/^dockerfile\./, { kind: 'docker', tone: 'blue' }],
  [/\.dockerfile$/, { kind: 'docker', tone: 'blue' }],
  [/^(?:docker-)?compose\..+\.ya?ml$/, { kind: 'docker', tone: 'blue' }],
  [/^\.env\./, { kind: 'env', tone: 'yellow' }],
  [/\.env$/, { kind: 'env', tone: 'yellow' }],
  [/^licen[cs]e\./, { kind: 'license', tone: 'yellow' }],
  [/^copying\./, { kind: 'license', tone: 'yellow' }],
  [/^readme\./, { kind: 'readme', tone: 'blue' }],
  [/^eslint\.config\./, { kind: 'eslint', tone: 'purple' }],
  [/^prettier\.config\./, { kind: 'prettier', tone: 'teal' }],
  [/^(?:electron\.)?vite(?:st)?\.(?:[^.]+\.)?config\.(?:m|c)?[jt]s$/, { kind: 'vite', tone: 'purple' }],
  [/\.d\.(?:m|c)?ts$/, { kind: 'typescript', tone: 'blue' }],
  [/^requirements(?:-[^.]+)?\.txt$/, { kind: 'python', tone: 'blue' }],
]

const EXTENSION_SPECS: Record<string, FileIconSpec> = {
  ts: { kind: 'typescript', tone: 'blue' },
  mts: { kind: 'typescript', tone: 'blue' },
  cts: { kind: 'typescript', tone: 'blue' },
  tsx: { kind: 'react-ts', tone: 'blue' },
  js: { kind: 'javascript', tone: 'yellow' },
  mjs: { kind: 'javascript', tone: 'yellow' },
  cjs: { kind: 'javascript', tone: 'yellow' },
  jsx: { kind: 'react', tone: 'cyan' },
  html: { kind: 'html', tone: 'orange' },
  htm: { kind: 'html', tone: 'orange' },
  xhtml: { kind: 'html', tone: 'orange' },
  css: { kind: 'css', tone: 'blue' },
  scss: { kind: 'scss', tone: 'pink' },
  sass: { kind: 'scss', tone: 'pink' },
  less: { kind: 'less', tone: 'blue' },
  styl: { kind: 'less', tone: 'blue' },
  stylus: { kind: 'less', tone: 'blue' },
  json: { kind: 'json', tone: 'yellow' },
  jsonc: { kind: 'json', tone: 'yellow' },
  json5: { kind: 'json', tone: 'yellow' },
  webmanifest: { kind: 'json', tone: 'yellow' },
  geojson: { kind: 'json', tone: 'yellow' },
  yml: { kind: 'yaml', tone: 'purple' },
  yaml: { kind: 'yaml', tone: 'purple' },
  toml: { kind: 'toml', tone: 'orange' },
  ini: { kind: 'config', tone: 'muted' },
  cfg: { kind: 'config', tone: 'muted' },
  conf: { kind: 'config', tone: 'muted' },
  properties: { kind: 'config', tone: 'muted' },
  xml: { kind: 'xml', tone: 'orange' },
  plist: { kind: 'xml', tone: 'orange' },
  xaml: { kind: 'xml', tone: 'orange' },
  xsl: { kind: 'xml', tone: 'orange' },
  xslt: { kind: 'xml', tone: 'orange' },
  xsd: { kind: 'xml', tone: 'orange' },
  csproj: { kind: 'xml', tone: 'orange' },
  fsproj: { kind: 'xml', tone: 'orange' },
  vbproj: { kind: 'xml', tone: 'orange' },
  sln: { kind: 'xml', tone: 'orange' },
  svg: { kind: 'svg', tone: 'orange' },
  md: { kind: 'markdown', tone: 'blue' },
  mdx: { kind: 'markdown', tone: 'blue' },
  markdown: { kind: 'markdown', tone: 'blue' },
  rst: { kind: 'markdown', tone: 'blue' },
  adoc: { kind: 'markdown', tone: 'blue' },
  py: { kind: 'python', tone: 'blue' },
  pyi: { kind: 'python', tone: 'blue' },
  pyw: { kind: 'python', tone: 'blue' },
  ipynb: { kind: 'python', tone: 'blue' },
  rs: { kind: 'rust', tone: 'orange' },
  go: { kind: 'go', tone: 'cyan' },
  java: { kind: 'java', tone: 'red' },
  jar: { kind: 'java', tone: 'red' },
  class: { kind: 'java', tone: 'red' },
  gradle: { kind: 'java', tone: 'red' },
  kt: { kind: 'kotlin', tone: 'purple' },
  kts: { kind: 'kotlin', tone: 'purple' },
  c: { kind: 'c', tone: 'blue' },
  h: { kind: 'c', tone: 'blue' },
  cpp: { kind: 'cpp', tone: 'blue' },
  cc: { kind: 'cpp', tone: 'blue' },
  cxx: { kind: 'cpp', tone: 'blue' },
  hpp: { kind: 'cpp', tone: 'blue' },
  hh: { kind: 'cpp', tone: 'blue' },
  hxx: { kind: 'cpp', tone: 'blue' },
  mm: { kind: 'cpp', tone: 'blue' },
  m: { kind: 'cpp', tone: 'blue' },
  cs: { kind: 'csharp', tone: 'purple' },
  csx: { kind: 'csharp', tone: 'purple' },
  rb: { kind: 'ruby', tone: 'red' },
  erb: { kind: 'ruby', tone: 'red' },
  gemspec: { kind: 'ruby', tone: 'red' },
  rake: { kind: 'ruby', tone: 'red' },
  php: { kind: 'php', tone: 'purple' },
  phtml: { kind: 'php', tone: 'purple' },
  swift: { kind: 'swift', tone: 'orange' },
  dart: { kind: 'dart', tone: 'cyan' },
  ex: { kind: 'elixir', tone: 'purple' },
  exs: { kind: 'elixir', tone: 'purple' },
  eex: { kind: 'elixir', tone: 'purple' },
  heex: { kind: 'elixir', tone: 'purple' },
  lua: { kind: 'lua', tone: 'blue' },
  scala: { kind: 'scala', tone: 'red' },
  sc: { kind: 'scala', tone: 'red' },
  sbt: { kind: 'scala', tone: 'red' },
  zig: { kind: 'zig', tone: 'orange' },
  vue: { kind: 'vue', tone: 'green' },
  svelte: { kind: 'svelte', tone: 'orange' },
  astro: { kind: 'astro', tone: 'orange' },
  sh: { kind: 'shell', tone: 'green' },
  bash: { kind: 'shell', tone: 'green' },
  zsh: { kind: 'shell', tone: 'green' },
  fish: { kind: 'shell', tone: 'green' },
  ksh: { kind: 'shell', tone: 'green' },
  csh: { kind: 'shell', tone: 'green' },
  ps1: { kind: 'shell', tone: 'green' },
  psm1: { kind: 'shell', tone: 'green' },
  psd1: { kind: 'shell', tone: 'green' },
  bat: { kind: 'shell', tone: 'green' },
  cmd: { kind: 'shell', tone: 'green' },
  command: { kind: 'shell', tone: 'green' },
  sql: { kind: 'sql', tone: 'blue' },
  sqlite: { kind: 'sql', tone: 'blue' },
  sqlite3: { kind: 'sql', tone: 'blue' },
  db: { kind: 'sql', tone: 'blue' },
  psql: { kind: 'sql', tone: 'blue' },
  graphql: { kind: 'graphql', tone: 'pink' },
  gql: { kind: 'graphql', tone: 'pink' },
  prisma: { kind: 'prisma', tone: 'teal' },
  lock: { kind: 'lock', tone: 'yellow' },
  png: { kind: 'image', tone: 'purple' },
  jpg: { kind: 'image', tone: 'purple' },
  jpeg: { kind: 'image', tone: 'purple' },
  gif: { kind: 'image', tone: 'purple' },
  webp: { kind: 'image', tone: 'purple' },
  ico: { kind: 'image', tone: 'purple' },
  bmp: { kind: 'image', tone: 'purple' },
  avif: { kind: 'image', tone: 'purple' },
  tif: { kind: 'image', tone: 'purple' },
  tiff: { kind: 'image', tone: 'purple' },
  heic: { kind: 'image', tone: 'purple' },
  icns: { kind: 'image', tone: 'purple' },
  psd: { kind: 'image', tone: 'purple' },
  pdf: { kind: 'pdf', tone: 'red' },
  zip: { kind: 'archive', tone: 'yellow' },
  tar: { kind: 'archive', tone: 'yellow' },
  gz: { kind: 'archive', tone: 'yellow' },
  tgz: { kind: 'archive', tone: 'yellow' },
  bz2: { kind: 'archive', tone: 'yellow' },
  xz: { kind: 'archive', tone: 'yellow' },
  '7z': { kind: 'archive', tone: 'yellow' },
  rar: { kind: 'archive', tone: 'yellow' },
  dmg: { kind: 'archive', tone: 'yellow' },
  pkg: { kind: 'archive', tone: 'yellow' },
  deb: { kind: 'archive', tone: 'yellow' },
  rpm: { kind: 'archive', tone: 'yellow' },
  asar: { kind: 'archive', tone: 'yellow' },
  woff: { kind: 'font', tone: 'red' },
  woff2: { kind: 'font', tone: 'red' },
  ttf: { kind: 'font', tone: 'red' },
  otf: { kind: 'font', tone: 'red' },
  eot: { kind: 'font', tone: 'red' },
  mp4: { kind: 'video', tone: 'purple' },
  mov: { kind: 'video', tone: 'purple' },
  webm: { kind: 'video', tone: 'purple' },
  avi: { kind: 'video', tone: 'purple' },
  mkv: { kind: 'video', tone: 'purple' },
  m4v: { kind: 'video', tone: 'purple' },
  mp3: { kind: 'audio', tone: 'pink' },
  wav: { kind: 'audio', tone: 'pink' },
  ogg: { kind: 'audio', tone: 'pink' },
  flac: { kind: 'audio', tone: 'pink' },
  m4a: { kind: 'audio', tone: 'pink' },
  aac: { kind: 'audio', tone: 'pink' },
  csv: { kind: 'csv', tone: 'green' },
  tsv: { kind: 'csv', tone: 'green' },
  xls: { kind: 'csv', tone: 'green' },
  xlsx: { kind: 'csv', tone: 'green' },
  txt: { kind: 'text', tone: 'muted' },
  log: { kind: 'text', tone: 'muted' },
  rtf: { kind: 'text', tone: 'muted' },
}

/** Resolve a repository-relative or full file path to its Seti-inspired file icon kind and color tone. */
export function resolveFileIcon(filePath: string): FileIconSpec {
  const name = baseName(filePath).toLowerCase()
  if (!name) return DEFAULT_SPEC

  const exact = EXACT_FILENAMES[name]
  if (exact) return exact

  for (const [pattern, spec] of FILENAME_PATTERNS) {
    if (pattern.test(name)) return spec
  }

  // Strictly require dot > 0 so unknown dotfiles like `.hidden` do not treat `hidden` as an extension.
  const dot = name.lastIndexOf('.')
  const ext = dot > 0 ? name.slice(dot + 1) : ''
  if (ext) {
    const byExt = EXTENSION_SPECS[ext]
    if (byExt) return byExt
  }

  return DEFAULT_SPEC
}
