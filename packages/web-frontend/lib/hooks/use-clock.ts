'use client'

import { useCallback, useSyncExternalStore } from 'react'

interface ClockBucket {
  now: number
  listeners: Set<() => void>
  timer: ReturnType<typeof setInterval> | null
  onVisibility: (() => void) | null
}

const SERVER_NOW = 0
const buckets = new Map<number, ClockBucket>()

function notify(bucket: ClockBucket) {
  const next = Date.now()
  if (next === bucket.now) return
  bucket.now = next
  for (const listener of bucket.listeners) listener()
}

function startTimer(everyMs: number, bucket: ClockBucket) {
  if (bucket.timer !== null) return
  if (typeof document !== 'undefined' && document.hidden) return
  bucket.timer = setInterval(() => notify(bucket), everyMs)
}

function stopTimer(bucket: ClockBucket) {
  if (bucket.timer === null) return
  clearInterval(bucket.timer)
  bucket.timer = null
}

function getBucket(everyMs: number): ClockBucket {
  let bucket = buckets.get(everyMs)
  if (!bucket) {
    bucket = {
      now: Date.now(),
      listeners: new Set(),
      timer: null,
      onVisibility: null,
    }
    buckets.set(everyMs, bucket)
  }
  return bucket
}

function subscribeBucket(everyMs: number, listener: () => void): () => void {
  const bucket = getBucket(everyMs)
  const first = bucket.listeners.size === 0
  bucket.listeners.add(listener)
  if (first) {
    if (Math.abs(Date.now() - bucket.now) >= 1000) {
      bucket.now = Date.now()
    }
    startTimer(everyMs, bucket)
    if (typeof document !== 'undefined') {
      const onVisibility = () => {
        if (document.hidden) {
          stopTimer(bucket)
          return
        }
        notify(bucket)
        startTimer(everyMs, bucket)
      }
      bucket.onVisibility = onVisibility
      document.addEventListener('visibilitychange', onVisibility)
    }
  }
  return () => {
    bucket.listeners.delete(listener)
    if (bucket.listeners.size === 0) {
      stopTimer(bucket)
      if (bucket.onVisibility && typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', bucket.onVisibility)
        bucket.onVisibility = null
      }
      buckets.delete(everyMs)
    }
  }
}

/** Now in ms, shared per `everyMs` bucket across all callers: ages stay true
 * while nothing else changes, timers pause while the page is hidden, and values
 * refresh immediately when the page becomes visible again. Pass false for
 * the stable server snapshot without subscribing while a view is closed. */
export function useClock(everyMs: number | false = 30_000): number {
  const subscribe = useCallback(
    (listener: () => void) =>
      everyMs === false ? () => {} : subscribeBucket(everyMs, listener),
    [everyMs],
  )
  const getSnapshot = useCallback(
    () => (everyMs === false ? SERVER_NOW : getBucket(everyMs).now),
    [everyMs],
  )
  return useSyncExternalStore(subscribe, getSnapshot, () => SERVER_NOW)
}

/** Test-only helper to clear any unsubscribed buckets between tests. */
export function resetClocksForTest(): void {
  for (const bucket of buckets.values()) {
    stopTimer(bucket)
    if (bucket.onVisibility && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', bucket.onVisibility)
      bucket.onVisibility = null
    }
  }
  buckets.clear()
}
