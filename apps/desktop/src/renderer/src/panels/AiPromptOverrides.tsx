import { useEffect, useId, useRef, useState } from 'react'
import { AI_PROMPT_OVERRIDE_SECTIONS, hasPromptPreset, togglePromptPreset, type AiPromptOverrideSection } from '@shared/aiPrompts'
import type { AiPromptOverrideKey, AiPromptOverrides } from '@shared/types'
import { Button } from '@renderer/ui/Button'
import { cx } from '@renderer/util/cx'

const SAVE_DEBOUNCE_MS = 250

function PromptOverrideBlock({
  section,
  stored,
  onSave,
}: {
  section: AiPromptOverrideSection
  stored: string
  onSave: (key: AiPromptOverrideKey, value: string) => void
}) {
  const id = useId()
  const [draft, setDraft] = useState(stored)
  const draftRef = useRef(draft)
  const lastCommittedRef = useRef(stored)
  const onSaveRef = useRef(onSave)
  const timerRef = useRef<number | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

  draftRef.current = draft
  onSaveRef.current = onSave

  useEffect(() => {
    lastCommittedRef.current = stored
    if (stored !== draftRef.current.trim()) {
      draftRef.current = stored
      setDraft(stored)
    }
  }, [stored])

  const cancelPendingSave = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }

  const commit = (value: string) => {
    cancelPendingSave()
    const trimmed = value.trim()
    if (trimmed === lastCommittedRef.current) return
    lastCommittedRef.current = trimmed
    onSaveRef.current(section.key, value)
  }

  useEffect(() => {
    return () => {
      cancelPendingSave()
      if (draftRef.current.trim() !== lastCommittedRef.current) {
        onSaveRef.current(section.key, draftRef.current)
      }
    }
  }, [section.key])

  const handleChange = (next: string) => {
    draftRef.current = next
    setDraft(next)
    cancelPendingSave()
    if (next.trim() === lastCommittedRef.current) return
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      commit(draftRef.current)
    }, SAVE_DEBOUNCE_MS)
  }

  const handlePresetClick = (preset: string) => {
    const result = togglePromptPreset(draftRef.current, preset)
    draftRef.current = result.value
    setDraft(result.value)
    commit(result.value)
    if (result.selection) {
      const [start, end] = result.selection
      requestAnimationFrame(() => {
        const el = textareaRef.current
        if (!el) return
        el.focus()
        el.setSelectionRange(start, end)
      })
    }
  }

  const handleClear = () => {
    draftRef.current = ''
    setDraft('')
    commit('')
  }

  return (
    <div className="og-ai-prompt-block" data-testid={`ai-prompt-${section.key}`}>
      <div className="og-ai-prompt-block__head">
        <h3 className="og-ai-prompt-block__title">{section.title}</h3>
        {draft.trim().length > 0 && (
          <Button
            size="sm"
            variant="ghost"
            className="og-ai-prompt-block__clear"
            onClick={handleClear}
            data-testid={`ai-prompt-clear-${section.key}`}
          >
            Clear
          </Button>
        )}
      </div>
      <div className="og-ai-prompt-block__row">
        <label className="og-ai-prompt-block__label" htmlFor={id}>
          Custom Instructions
        </label>
        <div className="og-ai-prompt-block__field">
          <div className="og-ai-prompt-block__chips">
            {section.presets.map((preset) => {
              const active = hasPromptPreset(draft, preset)
              return (
                <button
                  key={preset}
                  type="button"
                  className={cx('og-ai-prompt-chip', active && 'og-ai-prompt-chip--active')}
                  aria-pressed={active}
                  onClick={() => handlePresetClick(preset)}
                >
                  {preset}
                </button>
              )
            })}
          </div>
          <textarea
            ref={textareaRef}
            id={id}
            className="og-textarea og-ai-prompt-block__textarea"
            rows={4}
            aria-label={`${section.title} custom instructions`}
            data-testid={`ai-prompt-input-${section.key}`}
            value={draft}
            onChange={(event) => handleChange(event.target.value)}
            onBlur={() => commit(draftRef.current)}
          />
          <div className="og-hint">{section.description}</div>
        </div>
      </div>
    </div>
  )
}

export function AiPromptOverridesSection({
  overrides,
  onSave,
}: {
  overrides?: AiPromptOverrides
  onSave: (key: AiPromptOverrideKey, value: string) => void
}) {
  return (
    <section className="og-pref__group" data-testid="ai-prompt-overrides">
      <h2>Custom instructions</h2>
      {AI_PROMPT_OVERRIDE_SECTIONS.map((section) => (
        <PromptOverrideBlock
          key={section.key}
          section={section}
          stored={overrides?.[section.key] ?? ''}
          onSave={onSave}
        />
      ))}
    </section>
  )
}
