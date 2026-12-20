/** Shared ghost-text preview overlay and `tab` hint badge for chat composers. */

export function ChatComposerGhost({
  text,
  testIdPrefix,
}: {
  text: string | null
  testIdPrefix: string
}) {
  if (text === null) return null
  return (
    <div className="og-chat__ghost" aria-hidden="true" data-testid={`${testIdPrefix}-ghost`}>
      <span className="og-chat__ghost-text">{text}</span>
      <kbd className="og-chat__ghost-badge" data-testid={`${testIdPrefix}-ghost-badge`}>
        tab
      </kbd>
    </div>
  )
}
