/** Pure helpers for HTML file detection, sandbox attributes, and preview URL construction. */

export const HTML_IFRAME_SANDBOX =
  'allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox'

const HTML_EXT = /\.html?$/i

/** True for `.html` and `.htm` files. */
export const isHtmlPath = (file: string): boolean => HTML_EXT.test(file)

/** Build an HTTP preview URL from a Live Server base URL and repository-relative path. */
export function buildPreviewUrl(baseUrl: string, relativePath: string): string {
  const cleanBase = baseUrl.replace(/\/+$/, '')
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!normalized) return `${cleanBase}/`
  const encoded = normalized
    .split('/')
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join('/')
  return `${cleanBase}/${encoded}`
}
