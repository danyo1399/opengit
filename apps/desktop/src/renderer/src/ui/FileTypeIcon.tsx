import type { ReactNode } from 'react'
import { cx } from '@renderer/util/cx'
import { resolveFileIcon, type FileIconKind } from '@renderer/util/fileIcon'

const TS_GLYPH = (
  <>
    <path d="M2.2 5.4h5.6v1.5H5.8v5.7H4.2V6.9H2.2V5.4z" fill="currentColor" />
    <path
      d="M13.5 6.8c-.5-.35-1.15-.55-1.85-.55-.85 0-1.3.32-1.3.78 0 .52.52.72 1.48 1.02 1.32.42 2.17.98 2.17 2.25 0 1.42-1.15 2.4-2.85 2.4-.98 0-1.92-.28-2.6-.75l.65-1.35c.58.4 1.3.65 1.98.65.82 0 1.28-.32 1.28-.82 0-.52-.45-.75-1.45-1.08-1.3-.42-2.2-.95-2.2-2.2 0-1.35 1.12-2.28 2.72-2.28.88 0 1.72.22 2.32.6l-.35 1.33z"
      fill="currentColor"
    />
  </>
)

const REACT_GLYPH = (
  <>
    <circle cx="8" cy="8" r="1.35" fill="currentColor" />
    <ellipse cx="8" cy="8" rx="6" ry="2.25" stroke="currentColor" strokeWidth="1.15" />
    <ellipse cx="8" cy="8" rx="6" ry="2.25" transform="rotate(60 8 8)" stroke="currentColor" strokeWidth="1.15" />
    <ellipse cx="8" cy="8" rx="6" ry="2.25" transform="rotate(-60 8 8)" stroke="currentColor" strokeWidth="1.15" />
  </>
)

const JS_GLYPH = (
  <>
    <path
      d="M5.9 5.3h1.6v4.85c0 1.55-.88 2.5-2.45 2.5-.85 0-1.6-.28-2.1-.72l.75-1.28c.35.3.78.5 1.25.5.62 0 .95-.35.95-1.08V5.3z"
      fill="currentColor"
    />
    <path
      d="M13.5 6.8c-.5-.35-1.15-.55-1.85-.55-.85 0-1.3.32-1.3.78 0 .52.52.72 1.48 1.02 1.32.42 2.17.98 2.17 2.25 0 1.42-1.15 2.4-2.85 2.4-.98 0-1.92-.28-2.6-.75l.65-1.35c.58.4 1.3.65 1.98.65.82 0 1.28-.32 1.28-.82 0-.52-.45-.75-1.45-1.08-1.3-.42-2.2-.95-2.2-2.2 0-1.35 1.12-2.28 2.72-2.28.88 0 1.72.22 2.32.6l-.35 1.33z"
      fill="currentColor"
    />
  </>
)

const ICONS: Record<FileIconKind, ReactNode> = {
  typescript: TS_GLYPH,
  tsconfig: TS_GLYPH,
  'react-ts': REACT_GLYPH,
  react: REACT_GLYPH,
  javascript: JS_GLYPH,
  html: (
    <>
      <path d="M5.6 4.2L2 8l3.6 3.8M10.4 4.2L14 8l-3.6 3.8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </>
  ),
  css: (
    <path
      d="M6.4 2.8L4.8 13.2M11.2 2.8L9.6 13.2M2.8 6h10.8M2.2 10h10.8"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
    />
  ),
  scss: (
    <path
      d="M11.6 4.7c-.7-.8-1.9-1.2-3.2-1.2-1.8 0-3 .9-3 2.2 0 1.3 1.1 1.9 2.9 2.3 1.9.45 3.1 1.05 3.1 2.45 0 1.5-1.35 2.45-3.35 2.45-1.5 0-2.8-.45-3.65-1.35"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
    />
  ),
  less: (
    <>
      <path d="M4.3 3.3c-.9 0-1.3.5-1.3 1.4v1.9c0 .7-.4 1.1-1 1.4.6.3 1 .7 1 1.4v1.9c0 .9.4 1.4 1.3 1.4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      <path d="M6.7 4.2v7.6h4.2" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M11.7 3.3c.9 0 1.3.5 1.3 1.4v1.9c0 .7.4 1.1 1 1.4-.6.3-1 .7-1 1.4v1.9c0 .9-.4 1.4-1.3 1.4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </>
  ),
  json: (
    <>
      <path
        d="M5.6 2.8c-1.1 0-1.6.6-1.6 1.7v2.1c0 .75-.45 1.15-1.2 1.4.75.25 1.2.65 1.2 1.4v2.1c0 1.1.5 1.7 1.6 1.7"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M10.4 2.8c1.1 0 1.6.6 1.6 1.7v2.1c0 .75.45 1.15 1.2 1.4-.75.25-1.2.65-1.2 1.4v2.1c0 1.1-.5 1.7-1.6 1.7"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </>
  ),
  yaml: (
    <>
      <circle cx="3.2" cy="4.2" r="1.1" fill="currentColor" />
      <path d="M6 4.2h7.4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <circle cx="5.2" cy="8" r="1.1" fill="currentColor" />
      <path d="M8 8h5.4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <circle cx="3.2" cy="11.8" r="1.1" fill="currentColor" />
      <path d="M6 11.8h7.4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </>
  ),
  toml: (
    <>
      <path d="M5 3H3v10h2M11 3h2v10h-2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M5.7 8h4.6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </>
  ),
  xml: (
    <>
      <path d="M5 4.8L2.2 8 5 11.2M11 4.8L13.8 8 11 11.2" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M9.1 3.6L6.9 12.4" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" />
    </>
  ),
  svg: (
    <>
      <path d="M8 2.4L13.2 8 8 13.6 2.8 8 8 2.4z" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
      <circle cx="8" cy="2.4" r="1.1" fill="currentColor" />
      <circle cx="13.2" cy="8" r="1.1" fill="currentColor" />
      <circle cx="8" cy="13.6" r="1.1" fill="currentColor" />
      <circle cx="2.8" cy="8" r="1.1" fill="currentColor" />
    </>
  ),
  markdown: (
    <>
      <rect x="1.8" y="3.3" width="12.4" height="9.4" rx="1.4" stroke="currentColor" strokeWidth="1.35" />
      <path d="M4 10.3V5.8l1.9 2.4 1.9-2.4v4.5" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M11.2 5.7v4.4M9.7 8.7l1.5 1.6 1.5-1.6" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
    </>
  ),
  readme: (
    <>
      <circle cx="8" cy="8" r="5.8" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="8" cy="5.1" r="0.95" fill="currentColor" />
      <path d="M8 7.5v3.7" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </>
  ),
  python: (
    <>
      <path
        d="M7.9 2.2c-2.2 0-2.6.95-2.6 2.05v1.35h2.75v.65H4.15c-1.1 0-1.95.85-1.95 2.25 0 1.4.85 2.25 1.95 2.25h1.15V9.3c0-1.15.9-2.05 2.1-2.05h3.1c.9 0 1.6-.7 1.6-1.6V3.85c0-1-.95-1.65-2.45-1.65H7.9z"
        fill="currentColor"
      />
      <circle cx="6.7" cy="3.8" r="0.65" fill="var(--bg-panel)" />
      <path
        d="M8.1 13.8c2.2 0 2.6-.95 2.6-2.05v-1.35H7.95v-.65h3.9c1.1 0 1.95-.85 1.95-2.25 0-1.4-.85-2.25-1.95-2.25H10.7V6.7c0 1.15-.9 2.05-2.1 2.05H5.5c-.9 0-1.6.7-1.6 1.6v1.8c0 1 .95 1.65 2.45 1.65H8.1z"
        fill="var(--file-icon-yellow)"
      />
      <circle cx="9.3" cy="12.2" r="0.65" fill="var(--bg-panel)" />
    </>
  ),
  rust: (
    <>
      <path
        d="M8 2.2l.8 1.35 1.55-.3.15 1.55 1.5.45-.55 1.45 1.15 1.1-1.15 1.1.55 1.45-1.5.45-.15 1.55-1.55-.3L8 13.8l-.8-1.35-1.55.3-.15-1.55-1.5-.45.55-1.45L3.4 8l1.15-1.1L4 5.45l1.5-.45.15-1.55 1.55.3L8 2.2z"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
      <circle cx="8" cy="8" r="2.2" stroke="currentColor" strokeWidth="1.35" />
    </>
  ),
  go: (
    <>
      <path
        d="M7.5 6.4c-.45-.45-1.05-.7-1.75-.7-1.4 0-2.45 1.02-2.45 2.32 0 1.32 1.02 2.3 2.4 2.3 1.12 0 1.85-.58 2.02-1.48H5.8V7.6h3.25v.65c0 2.15-1.38 3.5-3.38 3.5-2.15 0-3.77-1.55-3.77-3.73 0-2.18 1.65-3.75 3.85-3.75 1.12 0 2.1.42 2.75 1.12L7.5 6.4z"
        fill="currentColor"
      />
      <path
        d="M12.05 4.27c1.9 0 3.3 1.55 3.3 3.73 0 2.18-1.4 3.73-3.3 3.73-1.92 0-3.3-1.55-3.3-3.73 0-2.18 1.38-3.73 3.3-3.73zm0 1.42c-1.02 0-1.75.95-1.75 2.31 0 1.36.73 2.31 1.75 2.31 1.02 0 1.75-.95 1.75-2.31 0-1.36-.73-2.31-1.75-2.31z"
        fill="currentColor"
      />
    </>
  ),
  java: (
    <>
      <path d="M4.2 7.2h6.2v3.3a3.1 3.1 0 01-6.2 0V7.2z" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
      <path d="M10.4 7.9h1.25a1.25 1.25 0 010 2.5H10.4" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <path d="M6.2 2.6c-.7.9.8 1.6 0 2.6M8.8 2.6c-.7.9.8 1.6 0 2.6" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
      <path d="M3.2 13.7h8.2" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
    </>
  ),
  kotlin: (
    <path d="M2.8 2.6h10.4L8 7.9l5.2 5.5H2.8V2.6z" fill="currentColor" />
  ),
  c: (
    <path
      d="M11.6 5.2A4.2 4.2 0 1011.6 10.8"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
    />
  ),
  cpp: (
    <>
      <path d="M8.5 5.4a3.6 3.6 0 100 5.2" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <path d="M10.2 8h2.6M11.5 6.7v2.6M13.2 8h1.8M14.1 6.7v2.6" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </>
  ),
  csharp: (
    <>
      <path d="M8.5 5.4a3.6 3.6 0 100 5.2" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <path d="M11.2 5.4l-.8 5.2M13.4 5.4l-.8 5.2M9.8 7.1h4.5M9.5 9h4.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </>
  ),
  ruby: (
    <>
      <path d="M4.6 3.2h6.8l2.6 3.4L8 13.4 2 6.6l2.6-3.4z" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
      <path d="M2.2 6.6h11.6M5.2 3.2l2.8 10.2L10.8 3.2" stroke="currentColor" strokeWidth="1.15" strokeLinejoin="round" />
    </>
  ),
  php: (
    <>
      <ellipse cx="8" cy="8" rx="6.2" ry="3.8" stroke="currentColor" strokeWidth="1.35" />
      <path d="M5.2 9.9V6.1h1.5a1.1 1.1 0 010 2.2H5.2M9.2 9.9V6.1h1.5a1.1 1.1 0 010 2.2H9.2" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
    </>
  ),
  swift: (
    <path
      d="M12.9 10.9c.7-1.9.15-4.3-1.45-6.2.45 1.35.3 2.7-.5 3.7-1.5-1.15-3.4-2.5-5.1-3.9 1.05 1.55 2.4 3.1 3.7 4.25-1.75-.7-3.4-1.8-4.7-3.2.85 1.65 2.25 3.15 3.9 4.1-1.6.4-3.35.15-5-.75 1.5 1.8 4.1 2.7 6.5 2.25.95-.18 1.65.1 2.4.75.4.35.85-.05.25-1z"
      fill="currentColor"
    />
  ),
  dart: (
    <>
      <path d="M4.5 3.5L11.5 5l1.8 5.2-3.5 3.3-5.3-1.8V3.5z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M4.5 3.5l7.2 7.2M4.5 7.5l4.2 4.2" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
    </>
  ),
  elixir: (
    <path
      d="M8.3 2.2C6 4.4 4.2 7.1 4.2 9.6a3.8 3.8 0 007.6 0c0-1.9-1.15-4.1-3.5-7.4zm-.1 3.2c1.1 1.7 1.8 3.1 1.8 4.2a1.9 1.9 0 01-3.8 0c0-1.2.75-2.6 2-4.2z"
      fill="currentColor"
    />
  ),
  lua: (
    <>
      <circle cx="7.4" cy="8.6" r="4.6" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="9.1" cy="6.9" r="1.2" fill="currentColor" />
      <circle cx="12.6" cy="3.4" r="1.35" fill="currentColor" />
    </>
  ),
  scala: (
    <>
      <path d="M4 4.6l8-1.6v2.1l-8 1.6V4.6zM4 8.3l8-1.6v2.1l-8 1.6V8.3zM4 12l8-1.6v2.1L4 14.1V12z" fill="currentColor" />
    </>
  ),
  zig: (
    <path
      d="M3.2 4.2h9.2l-5.6 7.6h6"
      stroke="currentColor"
      strokeWidth="2.1"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  ),
  vue: (
    <>
      <path d="M2.2 3.3L8 13.3l5.8-10" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M5.1 3.3L8 8.4l2.9-5.1" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </>
  ),
  svelte: (
    <path
      d="M11.6 4.2c-.8-1.1-2.3-1.5-3.6-.8L5.1 5c-1.1.65-1.5 2-.9 3.1.25.45.65.8 1.1 1-.35.75-.3 1.65.2 2.4.8 1.1 2.3 1.5 3.6.8l2.9-1.6c1.1-.65 1.5-2 .9-3.1-.25-.45-.65-.8-1.1-1 .35-.75.3-1.65-.2-2.4z"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinejoin="round"
    />
  ),
  astro: (
    <>
      <path d="M5.4 10.6L8 3.2l2.6 7.4M6.2 8.6h3.6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M6.4 12.1c.55.9 1.6 1.4 1.6 1.4s1.05-.5 1.6-1.4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </>
  ),
  shell: (
    <>
      <path d="M3.2 4.8L6.8 8l-3.6 3.2M8.2 11.4h4.6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </>
  ),
  sql: (
    <>
      <ellipse cx="8" cy="4.2" rx="4.7" ry="1.8" stroke="currentColor" strokeWidth="1.35" />
      <path d="M3.3 4.2v7.6c0 1 2.1 1.8 4.7 1.8s4.7-.8 4.7-1.8V4.2" stroke="currentColor" strokeWidth="1.35" />
      <path d="M3.3 8c0 1 2.1 1.8 4.7 1.8s4.7-.8 4.7-1.8" stroke="currentColor" strokeWidth="1.25" />
    </>
  ),
  graphql: (
    <>
      <polygon points="8,2.4 12.8,5.2 12.8,10.8 8,13.6 3.2,10.8 3.2,5.2" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
      <polygon points="8,2.6 12.6,10.7 3.4,10.7" stroke="currentColor" strokeWidth="1.15" strokeLinejoin="round" />
      <circle cx="8" cy="2.4" r="1.1" fill="currentColor" />
      <circle cx="12.8" cy="5.2" r="1.1" fill="currentColor" />
      <circle cx="12.8" cy="10.8" r="1.1" fill="currentColor" />
      <circle cx="8" cy="13.6" r="1.1" fill="currentColor" />
      <circle cx="3.2" cy="10.8" r="1.1" fill="currentColor" />
      <circle cx="3.2" cy="5.2" r="1.1" fill="currentColor" />
    </>
  ),
  prisma: (
    <>
      <path d="M8.6 2.3L3.1 11l3.6 2.6 6.2-2.2L8.6 2.3z" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
      <path d="M8.6 2.3L6.7 13.6" stroke="currentColor" strokeWidth="1.25" />
    </>
  ),
  docker: (
    <>
      <rect x="4.5" y="4.2" width="2" height="1.8" rx="0.25" fill="currentColor" />
      <rect x="7" y="4.2" width="2" height="1.8" rx="0.25" fill="currentColor" />
      <rect x="7" y="2" width="2" height="1.8" rx="0.25" fill="currentColor" />
      <rect x="4.5" y="6.4" width="2" height="1.8" rx="0.25" fill="currentColor" />
      <rect x="7" y="6.4" width="2" height="1.8" rx="0.25" fill="currentColor" />
      <rect x="9.5" y="6.4" width="2" height="1.8" rx="0.25" fill="currentColor" />
      <path
        d="M2.2 9.1h10.1c.65-.6 1.1-1.35 1.25-2.05.95.35 1.3 1.15.95 2.05-.4 1.05-1.1 1.6-1.85 1.85-.8 1.55-2.6 2.45-4.95 2.45-3.25 0-5.5-1.7-5.5-4.3z"
        fill="currentColor"
      />
    </>
  ),
  git: (
    <>
      <rect x="3.5" y="3.5" width="9" height="9" rx="1.6" transform="rotate(45 8 8)" stroke="currentColor" strokeWidth="1.35" />
      <path d="M6.4 5.2l3.4 3.4M7.8 6.6v4.1" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
      <circle cx="7.8" cy="6.6" r="1.05" fill="currentColor" />
      <circle cx="10" cy="8.8" r="1.05" fill="currentColor" />
      <circle cx="7.8" cy="10.9" r="1.05" fill="currentColor" />
    </>
  ),
  npm: (
    <>
      <polygon points="8,2.2 13.2,5.1 13.2,10.9 8,13.8 2.8,10.9 2.8,5.1" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
      <path d="M2.8 5.1L8 8l5.2-2.9M8 8v5.8" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
    </>
  ),
  lock: (
    <>
      <rect x="3.6" y="7" width="8.8" height="6.5" rx="1.3" stroke="currentColor" strokeWidth="1.35" />
      <path d="M5.5 7V5.2a2.5 2.5 0 015 0V7" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
      <circle cx="8" cy="10.1" r="1" fill="currentColor" />
    </>
  ),
  env: (
    <>
      <path d="M2.6 4.5h10.8M2.6 8h10.8M2.6 11.5h10.8" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
      <circle cx="5.5" cy="4.5" r="1.35" fill="var(--bg-panel)" stroke="currentColor" strokeWidth="1.3" />
      <circle cx="10.5" cy="8" r="1.35" fill="var(--bg-panel)" stroke="currentColor" strokeWidth="1.3" />
      <circle cx="6.5" cy="11.5" r="1.35" fill="var(--bg-panel)" stroke="currentColor" strokeWidth="1.3" />
    </>
  ),
  config: (
    <>
      <path
        d="M8 2.3l.7 1.4 1.55-.1.35 1.5 1.45.65-.45 1.45 1.05 1.15-1.05 1.15.45 1.45-1.45.65-.35 1.5-1.55-.1L8 13.7l-.7-1.4-1.55.1-.35-1.5-1.45-.65.45-1.45L3.35 8l1.05-1.15-.45-1.45 1.45-.65.35-1.5 1.55.1L8 2.3z"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinejoin="round"
      />
      <circle cx="8" cy="8" r="2.1" stroke="currentColor" strokeWidth="1.35" />
    </>
  ),
  makefile: (
    <>
      <path d="M10.2 3.2a3.1 3.1 0 00-3.9 4L3.1 10.4a1.2 1.2 0 001.7 1.7l3.2-3.2a3.1 3.1 0 004-3.9l-1.5 1.5-1.4-.3-.3-1.4 1.4-1.6z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
    </>
  ),
  eslint: (
    <>
      <polygon points="8,2.2 13.2,5.1 13.2,10.9 8,13.8 2.8,10.9 2.8,5.1" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
      <polygon points="8,5.1 10.6,8 8,10.9 5.4,8" fill="currentColor" />
    </>
  ),
  prettier: (
    <>
      <path d="M3 3.5h6.5M3 6.5h9.5M5.5 9.5h7.5M3 12.5h5" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" />
    </>
  ),
  vite: (
    <path d="M9.1 2L3.5 9h4.1l-.7 5 5.6-7H8.4L9.1 2z" fill="currentColor" />
  ),
  license: (
    <>
      <path d="M8 2.3l4.6 1.7v3.9c0 2.85-1.95 4.8-4.6 5.8-2.65-1-4.6-2.95-4.6-5.8V4L8 2.3z" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
      <path d="M5.8 7.9l1.5 1.5 2.9-3" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
    </>
  ),
  image: (
    <>
      <rect x="2.3" y="2.8" width="11.4" height="10.4" rx="1.4" stroke="currentColor" strokeWidth="1.35" />
      <circle cx="5.7" cy="6.1" r="1.15" fill="currentColor" />
      <path d="M2.6 11.4l3.1-2.9 2.2 2 2.4-2.8 3.1 3.7" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </>
  ),
  pdf: (
    <>
      <path d="M3.5 2.3h6l3 3v8.4H3.5V2.3z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M9.5 2.3v3h3" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <rect x="4.9" y="7.5" width="6.2" height="3.2" rx="0.6" fill="currentColor" />
    </>
  ),
  archive: (
    <>
      <rect x="2.8" y="2.8" width="10.4" height="10.4" rx="1.4" stroke="currentColor" strokeWidth="1.35" />
      <path d="M8 3.2v9.6M6.6 5h1.4M8 6.8h1.4M6.6 8.6h1.4M8 10.4h1.4" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
    </>
  ),
  font: (
    <>
      <path d="M4.2 12.6L8 3.4l3.8 9.2M5.4 9.7h5.2" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" />
    </>
  ),
  video: (
    <>
      <rect x="2.2" y="3.3" width="11.6" height="9.4" rx="1.4" stroke="currentColor" strokeWidth="1.35" />
      <polygon points="6.6,5.7 11.1,8 6.6,10.3" fill="currentColor" />
    </>
  ),
  audio: (
    <>
      <path d="M6.4 10.8V4.2l5.8-1.1v6.6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="4.8" cy="11.2" r="1.7" fill="currentColor" />
      <circle cx="10.6" cy="10.1" r="1.7" fill="currentColor" />
    </>
  ),
  csv: (
    <>
      <rect x="2.5" y="2.8" width="11" height="10.4" rx="1.2" stroke="currentColor" strokeWidth="1.35" />
      <path d="M2.5 6.3h11M2.5 9.7h11M6.2 2.8v10.4M9.8 2.8v10.4" stroke="currentColor" strokeWidth="1.15" />
    </>
  ),
  text: (
    <>
      <path d="M3.5 2.3h6l3 3v8.4H3.5V2.3z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M9.5 2.3v3h3" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M5.5 7.4h5M5.5 9.6h5M5.5 11.8h3.4" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
    </>
  ),
  default: (
    <>
      <path d="M3.5 2.3h6l3 3v8.4H3.5V2.3z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M9.5 2.3v3h3" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
    </>
  ),
}

/** VS Code (Seti-inspired) file type icon derived from the file's name or extension. */
export function FileTypeIcon({ path, className }: { path: string; className?: string }) {
  const { kind, tone } = resolveFileIcon(path)
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      className={cx('og-file-icon', `og-file-icon--${tone}`, className)}
      data-file-icon={kind}
      aria-hidden="true"
    >
      {ICONS[kind]}
    </svg>
  )
}
