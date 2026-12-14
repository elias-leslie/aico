'use client'

import { Mic, Square, X } from 'lucide-react'
import { useLayoutEffect, useRef, useState } from 'react'

interface Recognition {
  lang: string
  interimResults: boolean
  continuous: boolean
  onresult: ((event: { results: SpeechRecognitionResultList }) => void) | null
  onend: (() => void) | null
  onerror: ((event: { error: string }) => void) | null
  start(): void
  stop(): void
  abort?(): void
}
type RecognitionCtor = new () => Recognition

function recognitionCtor() {
  const browser = window as Window & {
    SpeechRecognition?: RecognitionCtor
    webkitSpeechRecognition?: RecognitionCtor
  }
  return browser.SpeechRecognition ?? browser.webkitSpeechRecognition
}

function release(recognition: Recognition, cancel = false) {
  recognition.onresult = null
  recognition.onend = null
  recognition.onerror = null
  if (cancel) {
    try {
      if (recognition.abort) recognition.abort()
      else recognition.stop()
    } catch {
      // The browser may have already closed the microphone.
    }
  }
}

interface Props {
  label: string
  onText: (text: string) => void
  onListeningChange?: (listening: boolean) => void
  disabled?: boolean
  fallback?: string
}

/** Browser dictation only. Each finalized segment is ready to append to the
 * current draft. Stop waits for the final result, while closing discards it. */
export function DictationButton({
  label,
  onText,
  onListeningChange,
  disabled,
  fallback,
}: Props) {
  const [available, setAvailable] = useState<boolean>()
  const [phase, setPhase] = useState<'idle' | 'listening' | 'finishing'>('idle')
  const [error, setError] = useState('')
  const active = useRef<Recognition | null>(null)
  const callbacks = useRef({ onText, onListeningChange })
  useLayoutEffect(() => {
    callbacks.current = { onText, onListeningChange }
  }, [onText, onListeningChange])
  useLayoutEffect(() => {
    setAvailable(Boolean(recognitionCtor()))
    return () => {
      const recognition = active.current
      if (!recognition) return
      active.current = null
      release(recognition, true)
      callbacks.current.onListeningChange?.(false)
    }
  }, [])

  const finish = (recognition: Recognition, message = '', cancel = false) => {
    if (active.current !== recognition) return
    active.current = null
    release(recognition, cancel)
    setPhase('idle')
    setError(message)
    callbacks.current.onListeningChange?.(false)
  }

  const toggle = () => {
    const current = active.current
    if (current) {
      if (phase === 'finishing') return finish(current, '', true)
      setPhase('finishing')
      try {
        current.stop()
      } catch {
        finish(current, 'Dictation stopped unexpectedly.', true)
      }
      return
    }
    const Ctor = recognitionCtor()
    if (!Ctor || disabled) return
    setError('')
    try {
      const recognition = new Ctor()
      recognition.lang = navigator.language || 'en-US'
      recognition.interimResults = false
      recognition.continuous = false
      let delivered = 0
      recognition.onresult = ({ results }) => {
        if (active.current !== recognition) return
        // Browsers include previous final results in later events.
        const parts: string[] = []
        while (
          delivered < results.length &&
          results[delivered].isFinal !== false
        ) {
          const text = results[delivered++][0]?.transcript.trim()
          if (text) parts.push(text)
        }
        if (parts.length) callbacks.current.onText(parts.join(' '))
      }
      recognition.onend = () => finish(recognition)
      recognition.onerror = ({ error }) =>
        finish(
          recognition,
          error === 'not-allowed' || error === 'service-not-allowed'
            ? 'Microphone access was denied.'
            : error === 'no-speech'
              ? 'No speech detected.'
              : 'Dictation is unavailable.',
        )
      active.current = recognition
      setPhase('listening')
      callbacks.current.onListeningChange?.(true)
      recognition.start()
    } catch {
      const message = 'Couldn’t start dictation.'
      if (active.current) finish(active.current, message, true)
      else setError(message)
    }
  }

  if (available === undefined) return null
  const listening = phase !== 'idle'
  const action =
    phase === 'finishing'
      ? 'Cancel dictation'
      : listening
        ? 'Stop dictating'
        : label
  const Icon = phase === 'finishing' ? X : listening ? Square : Mic
  const status = {
    listening: 'Listening…',
    finishing: 'Finishing dictation…',
    idle: available ? '' : fallback,
  }
  const hint = error
    ? `${error} ${fallback || 'Try the microphone on your keyboard.'}`
    : status[phase]
  return (
    <>
      {hint && (
        <span
          role="status"
          className="text-[12px]"
          style={{ color: 'var(--mist)' }}
        >
          {hint}
        </span>
      )}
      {available && (
        <button
          type="button"
          className="lantern-icon-btn compact"
          disabled={disabled && !listening}
          aria-pressed={listening}
          aria-label={action}
          title={action}
          onClick={toggle}
          style={listening ? { color: 'var(--lantern)' } : undefined}
        >
          <Icon
            className="h-[18px] w-[18px]"
            strokeWidth={1.7}
            aria-hidden="true"
          />
        </button>
      )}
    </>
  )
}
