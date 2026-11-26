/** The name `git format-patch` gives a commit's patch: its number, then its summary in lowercase words joined by dashes. */
export function patchFileName(summary: string): string {
  const words = summary
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 52)
    .replace(/[-.]+$/, '')
  return `0001-${words || 'patch'}.patch`
}

/** Name a patch file for pending file or folder changes, stripping path separators and unsafe characters. */
export function changesPatchFileName(label: string): string {
  const clean = label
    .replace(/^\/+|\/+$/g, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 60)
    .replace(/[-.]+$/, '')
  return `${clean || 'changes'}.patch`
}
