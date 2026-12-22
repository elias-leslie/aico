'use client'

import { isLocalAddress } from '@aico/shared/project-environment'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ConnectionStatus } from '../../components/terminal.types'
import { onServerRecovery } from '../frame/server-reach'
import {
  type AccessModeFrame,
  type HistoryFrame,
  type HostStateFrame,
  openWebSocketConnection,
  type SizeHolderFrame,
} from './use-websocket-connection'

/** How long a socket that looks open may stay silent after the app returns
 * to the foreground before it is replaced. */
const RESUME_PROBE_MS = 2_500

interface UseTerminalWebSocketOptions {
  sessionId: string
  workingDir?: string
  sendInitialResize?: boolean
  /** Called when connection status changes */
  onStatusChange?: (status: ConnectionStatus) => void
  /** Called when the WebSocket disconnects */
  onDisconnect?: () => void
  /** Called when data is received from the server */
  onMessage?: (data: string) => void
  /** Called when the server says who holds the shared size */
  onSizeHolder?: (holder: SizeHolderFrame) => void
  /** Called when the server says whether a remote session's host can be reached */
  onHostState?: (frame: HostStateFrame) => void
  /** Called when the server reports watch-only or interactive mode on a shared session */
  onAccessMode?: (frame: AccessModeFrame) => void
  /** Called with how much history the server's seed carries (sent before the seed) */
  onHistoryLines?: (historyLines: number) => void
  /** Called after each seed with the history it carried and could have */
  onHistory?: (frame: HistoryFrame) => void
  /** History lines to ask the seeds for; null: all the server carries */
  getHistoryLines?: () => number | null
  /** Called before reconnect data arrives — clear terminal buffer to prevent duplicates */
  onBeforeReconnectData?: () => void
  /** Get current terminal dimensions for resize message */
  getDimensions?: () => { cols: number; rows: number } | null
}

interface UseTerminalWebSocketReturn {
  /** Current connection status */
  status: ConnectionStatus
  /** WebSocket ref for external access (sending data) */
  wsRef: React.RefObject<WebSocket | null>
  /** Manually reconnect */
  reconnect: () => void
  /** Send data to the server */
  sendInput: (data: string) => void
  /** Connect to WebSocket (called by terminal init) */
  connect: () => void
  /** Disconnect from WebSocket */
  disconnect: () => void
}

/**
 * Hook for managing WebSocket connection to terminal backend.
 *
 * Handles:
 * - Connection with timeout and exponential-backoff retry
 * - Status tracking
 * - Message forwarding
 *
 * Connection logic lives in use-websocket-connection.ts.
 */
export function useTerminalWebSocket({
  sessionId,
  workingDir,
  sendInitialResize = true,
  onStatusChange,
  onDisconnect,
  onMessage,
  onSizeHolder,
  onHostState,
  onAccessMode,
  onHistoryLines,
  onHistory,
  getHistoryLines,
  onBeforeReconnectData,
  getDimensions,
}: UseTerminalWebSocketOptions): UseTerminalWebSocketReturn {
  const wsRef = useRef<WebSocket | null>(null)
  const [status, setStatus] = useState<ConnectionStatus>('connecting')
  const retryCountRef = useRef(0)
  const timeoutIdRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const retryTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)
  const connectRef = useRef<(() => void) | undefined>(undefined)
  const connectingRef = useRef(false)
  // Hidden terminals stay mounted, but disconnect until shown again.
  const activeRef = useRef(false)
  const hasConnectedRef = useRef(false)
  const pingIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null)

  // Store callbacks in refs to avoid re-render loops
  const onStatusChangeRef = useRef(onStatusChange)
  const onDisconnectRef = useRef(onDisconnect)
  const onMessageRef = useRef(onMessage)
  const onSizeHolderRef = useRef(onSizeHolder)
  const onHostStateRef = useRef(onHostState)
  const onAccessModeRef = useRef(onAccessMode)
  const onHistoryLinesRef = useRef(onHistoryLines)
  const onHistoryRef = useRef(onHistory)
  const getHistoryLinesRef = useRef(getHistoryLines)
  const onBeforeReconnectDataRef = useRef(onBeforeReconnectData)
  const getDimensionsRef = useRef(getDimensions)

  // Update callback refs when they change
  useEffect(() => {
    onStatusChangeRef.current = onStatusChange
    onDisconnectRef.current = onDisconnect
    onMessageRef.current = onMessage
    onSizeHolderRef.current = onSizeHolder
    onHostStateRef.current = onHostState
    onAccessModeRef.current = onAccessMode
    onHistoryLinesRef.current = onHistoryLines
    onHistoryRef.current = onHistory
    getHistoryLinesRef.current = getHistoryLines
    onBeforeReconnectDataRef.current = onBeforeReconnectData
    getDimensionsRef.current = getDimensions
  }, [
    onStatusChange,
    onDisconnect,
    onMessage,
    onSizeHolder,
    onHostState,
    onAccessMode,
    onHistoryLines,
    onHistory,
    getHistoryLines,
    onBeforeReconnectData,
    getDimensions,
  ])

  const statusRef = useRef(status)
  // Notify parent of status changes
  useEffect(() => {
    statusRef.current = status
    onStatusChangeRef.current?.(status)
  }, [status])

  // Track mounted state for cleanup
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const connect = useCallback(() => {
    activeRef.current = true
    if (connectingRef.current) return
    connectingRef.current = true

    openWebSocketConnection(
      sessionId,
      workingDir,
      {
        wsRef,
        mountedRef,
        connectingRef,
        hasConnectedRef,
        retryCountRef,
        timeoutIdRef,
        retryTimeoutRef,
        pingIntervalRef,
        connectRef,
      },
      {
        onSizeHolder: (holder) => onSizeHolderRef.current?.(holder),
        onHostState: (frame) => onHostStateRef.current?.(frame),
        onAccessMode: (frame) => onAccessModeRef.current?.(frame),
        onMessage: (data) => onMessageRef.current?.(data),
        onHistoryLines: (historyLines) =>
          onHistoryLinesRef.current?.(historyLines),
        onHistory: (frame) => onHistoryRef.current?.(frame),
        getHistoryLines: () => getHistoryLinesRef.current?.() ?? null,
        onBeforeReconnectData: () => onBeforeReconnectDataRef.current?.(),
        onDisconnect: () => onDisconnectRef.current?.(),
        getDimensions: () => getDimensionsRef.current?.() ?? null,
        sendInitialResize,
        setStatus: (next) => {
          statusRef.current = next
          setStatus(next)
        },
      },
    )
  }, [sendInitialResize, sessionId, workingDir])

  // Keep ref in sync for recursive timeout calls
  useEffect(() => {
    connectRef.current = connect
  }, [connect])

  const disconnect = useCallback(() => {
    activeRef.current = false
    connectingRef.current = false
    if (timeoutIdRef.current) {
      clearTimeout(timeoutIdRef.current)
      timeoutIdRef.current = null
    }
    if (retryTimeoutRef.current) {
      clearTimeout(retryTimeoutRef.current)
      retryTimeoutRef.current = null
    }
    if (pingIntervalRef.current) {
      clearInterval(pingIntervalRef.current)
      pingIntervalRef.current = null
    }
    if (wsRef.current) {
      wsRef.current.close()
      wsRef.current = null
    }
  }, [])

  const reconnect = useCallback(() => {
    disconnect()
    retryCountRef.current = 0
    setStatus('connecting')
    connect()
  }, [connect, disconnect])

  const sendInput = useCallback((data: string) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(data)
    }
  }, [])

  // A network change won't restore a closed session or changed permissions.
  const canAutoReconnect = useCallback(
    () =>
      mountedRef.current &&
      activeRef.current &&
      statusRef.current !== 'session_dead' &&
      statusRef.current !== 'access_denied',
    [],
  )

  // A device waking up and the hub answering again both warrant the same
  // check. Do not tear down a healthy terminal when HTTP recovers.
  useEffect(() => {
    let stopProbe: (() => void) | undefined
    const checkConnection = () => {
      if (document.visibilityState !== 'visible') return
      if (!canAutoReconnect()) return
      stopProbe?.()
      const ws = wsRef.current
      if (
        !ws ||
        ws.readyState === WebSocket.CLOSED ||
        ws.readyState === WebSocket.CLOSING
      ) {
        reconnect()
        return
      }
      if (ws.readyState !== WebSocket.OPEN) return
      // A socket can look open after the phone slept and still be dead:
      // ask the server for a word, and replace the socket if none comes.
      const finish = () => {
        clearTimeout(timer)
        ws.removeEventListener('message', finish)
        stopProbe = undefined
      }
      const timer = setTimeout(() => {
        finish()
        if (canAutoReconnect() && wsRef.current === ws) reconnect()
      }, RESUME_PROBE_MS)
      stopProbe = finish
      ws.addEventListener('message', finish)
      ws.send(JSON.stringify({ __ctrl: true, ping: true, probe: true }))
    }
    const unsubscribe = onServerRecovery(checkConnection)
    document.addEventListener('visibilitychange', checkConnection)
    return () => {
      unsubscribe()
      stopProbe?.()
      document.removeEventListener('visibilitychange', checkConnection)
    }
  }, [canAutoReconnect, reconnect])

  // Remote sockets can look open minutes after the network drops. Keep
  // loopback sockets intact and let their own close/error events drive retries.
  useEffect(() => {
    const handleNetworkChange = () => {
      if (!canAutoReconnect()) return
      const ws = wsRef.current
      if (
        ws &&
        (ws.readyState === WebSocket.OPEN ||
          ws.readyState === WebSocket.CONNECTING) &&
        isLocalAddress(new URL(ws.url))
      )
        return
      reconnect()
    }
    window.addEventListener('offline', handleNetworkChange)
    window.addEventListener('online', handleNetworkChange)
    return () => {
      window.removeEventListener('offline', handleNetworkChange)
      window.removeEventListener('online', handleNetworkChange)
    }
  }, [canAutoReconnect, reconnect])

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      disconnect()
    }
  }, [disconnect])

  return { status, wsRef, reconnect, sendInput, connect, disconnect }
}
