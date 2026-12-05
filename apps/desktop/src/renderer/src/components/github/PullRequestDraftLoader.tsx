import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { api } from '@renderer/api/client'
import { Spinner } from '@renderer/ui/Misc'

interface PullRequestDraftLoaderProps {
  repoPath: string
  base: string
  head: string
  proposalOne: string
  bodyValue: string
  setBody: (value: string) => void
}

/** Drafts a pull request description in the background while showing a loading indicator in the dialog. */
export function PullRequestDraftLoader({ repoPath, base, head, proposalOne, bodyValue, setBody }: PullRequestDraftLoaderProps) {
  const [loading, setLoading] = useState(true)
  const prevBodyRef = useRef(bodyValue)
  const pendingApplyRef = useRef<string | null>(null)
  const userEditedRef = useRef(false)
  const setBodyRef = useRef(setBody)
  setBodyRef.current = setBody

  useLayoutEffect(() => {
    if (bodyValue === prevBodyRef.current) return
    prevBodyRef.current = bodyValue
    if (bodyValue === pendingApplyRef.current) {
      pendingApplyRef.current = null
      return
    }
    userEditedRef.current = true
    setLoading(false)
  }, [bodyValue])

  useEffect(() => {
    if (userEditedRef.current) {
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    api.ai
      .pullRequestDescription(repoPath, base, head)
      .then(
        (draft) => {
          if (cancelled || userEditedRef.current) return
          if (draft && draft !== prevBodyRef.current) {
            pendingApplyRef.current = draft
            setBodyRef.current(draft)
          }
        },
        () => undefined,
      )
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [repoPath, base, head])

  if (!loading) return null

  return (
    <div className="og-dialog__note og-dialog__note--info og-dialog__note--loading" role="status" data-testid="pr-draft-loading">
      <Spinner />
      <span>Generating {proposalOne} description…</span>
    </div>
  )
}
