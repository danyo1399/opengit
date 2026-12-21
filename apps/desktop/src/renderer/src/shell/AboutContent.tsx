import { useEffect, useRef, useState } from 'react'
import { Bug, Check, Copy } from 'lucide-react'
import { buildAboutSections, buildBugReportUrl, formatAboutClipboardText } from '@shared/aboutInfo'
import type { AppInfo } from '@shared/types'
import { api, errorMessage } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import { toast } from '@renderer/state/uiStore'
import { Button } from '@renderer/ui/Button'
import { writeClipboardText } from '@renderer/util/clipboard'

function InfoTable({ rows, testId }: { rows: { label: string; value: string }[]; testId: string }) {
  return (
    <table className="og-about" data-testid={testId}>
      <tbody>
        {rows.map((row) => (
          <tr key={row.label}>
            <th>{row.label}</th>
            <td>{row.value}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

/** Shared application and system information panel with clipboard copy and bug report actions. */
export function AboutContent({ info }: { info: AppInfo }) {
  const liveInfo = useApp((state) => state.info) ?? info
  const theme = useApp((state) => state.settings.theme)
  const zoom = useApp((state) => state.settings.zoom)
  const [copied, setCopied] = useState(false)
  const resetTimerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current)
      }
    }
  }, [])

  const context = { theme, zoom }
  const sections = buildAboutSections(liveInfo, context)
  const clipboardText = formatAboutClipboardText(liveInfo, context)
  const bugReportUrl = buildBugReportUrl(liveInfo, context)

  const handleCopy = async () => {
    try {
      await writeClipboardText(clipboardText)
      setCopied(true)
      if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current)
      resetTimerRef.current = window.setTimeout(() => {
        setCopied(false)
        resetTimerRef.current = null
      }, 2000)
      toast('success', 'System info copied')
    } catch (error) {
      toast('error', 'Could not copy system info', errorMessage(error))
    }
  }

  const handleReportBug = () => {
    void api.app.openExternal(bugReportUrl).catch((error: unknown) => {
      toast('error', 'Could not open bug report', errorMessage(error))
    })
  }

  return (
    <div className="og-about-content" data-testid="about-content">
      <section className="og-about__section">
        <h3 className="og-about__heading">Application</h3>
        <InfoTable rows={sections.application} testId="about-application-table" />
      </section>
      <section className="og-about__section">
        <h3 className="og-about__heading">System</h3>
        <InfoTable rows={sections.system} testId="about-system-table" />
      </section>
      <div className="og-about__footer">
        <p className="og-about__note">Include this information when filing a bug report to help with resolution.</p>
        <div className="og-about__actions">
          <Button icon={copied ? Check : Copy} onClick={() => void handleCopy()} data-testid="about-copy">
            {copied ? 'Copied' : 'Copy to clipboard'}
          </Button>
          <Button icon={Bug} variant="outline" onClick={handleReportBug} data-testid="about-report-bug">
            Report a bug
          </Button>
        </div>
      </div>
    </div>
  )
}
