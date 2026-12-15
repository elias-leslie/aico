'use client'

import type { WorkflowStep } from '@aico/shared/project-workflow'
import { Maximize2, Minus, Plus, RotateCcw, X } from 'lucide-react'
import {
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useDeferredValue,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import css from './WorkflowDiagram.module.css'
import {
  clampZoom,
  computeFitTransform,
  computeWorkflowLayout,
  type DiagramEdgeLayout,
  type DiagramNodeLayout,
  type NodeRole,
  type Point,
  type ViewportTransform,
} from './WorkflowDiagramLayout'

export type { DiagramWorkflowStep } from './WorkflowDiagramLayout'

export interface WorkflowDiagramProps {
  steps: WorkflowStep[]
  selected: number | null
  onSelect: (index: number) => void
  onChoose?: (index: number, branch: number | null) => void
  onChange?: (steps: WorkflowStep[]) => void
  path?: number[]
  pathBranches?: (number | null)[]
}

interface DragRefState {
  index: number
  pointerId: number
  startClientX: number
  startClientY: number
  originX: number
  originY: number
  currentX: number
  currentY: number
  moved: boolean
}

interface DragPreview {
  index: number
  x: number
  y: number
}

type ConnectState =
  | {
      kind: 'reconnect'
      pointerId: number
      fromIndex: number
      branchIndex: number
      startClientX: number
      startClientY: number
      origin: Point
      cursor: Point
      hoverTarget: number | null
      active: boolean
    }
  | {
      kind: 'create'
      pointerId: number
      fromIndex: number
      startClientX: number
      startClientY: number
      origin: Point
      cursor: Point
      hoverTarget: number | null
      active: boolean
    }

type EdgeActionBar =
  | { kind: 'reconnect'; fromIndex: number; branchIndex: number }
  | { kind: 'create'; fromIndex: number; targetStep: number }

const DRAG_THRESHOLD_MOUSE = 5
const DRAG_THRESHOLD_TOUCH = 9
const DROP_HIT_PAD = 14
const KEYBOARD_NUDGE = 24
const ZOOM_STEP = 1.2
const MIN_TOUCH_TARGET_PX = 44
const DEFAULT_FRAME_W = 760
const DEFAULT_FRAME_H = 520

const ROLE_LABELS: Record<NodeRole, string> = {
  start: 'Start',
  main: 'Step',
  decision: 'Choice',
  outcome: 'Outcome',
  exit: 'Exit',
}

function dragThresholdFor(pointerType: string): number {
  return pointerType === 'touch' ? DRAG_THRESHOLD_TOUCH : DRAG_THRESHOLD_MOUSE
}

function formatTransform(v: ViewportTransform): string {
  return `translate3d(${v.x}px, ${v.y}px, 0) scale(${v.scale})`
}

function ensureNodeInView(
  node: DiagramNodeLayout,
  size: { width: number; height: number },
  prev: ViewportTransform,
): ViewportTransform {
  const padLeft = 24
  const padRight = 24
  const padTop = 52
  const padBottom = 42
  const availW = Math.max(80, size.width - padLeft - padRight)
  const availH = Math.max(80, size.height - padTop - padBottom)

  let scale = prev.scale
  if (node.width * scale > availW || node.height * scale > availH) {
    scale = clampZoom(
      Math.min(scale, availW / node.width, availH / node.height),
    )
  }

  const screenX = node.x * scale + prev.x
  const screenY = node.y * scale + prev.y
  const screenW = node.width * scale
  const screenH = node.height * scale

  const inView =
    screenX >= padLeft &&
    screenY >= padTop &&
    screenX + screenW <= size.width - padRight &&
    screenY + screenH <= size.height - padBottom

  if (inView && scale === prev.scale) return prev

  const centerX = padLeft + availW / 2
  const centerY = padTop + availH / 2
  return {
    scale: Math.round(scale * 1000) / 1000,
    x: Math.round((centerX - (node.x + node.width / 2) * scale) * 10) / 10,
    y: Math.round((centerY - (node.y + node.height / 2) * scale) * 10) / 10,
  }
}

function defaultBranchLabel(fromIndex: number, toIndex: number): string {
  if (toIndex === fromIndex) return 'Repeat'
  if (toIndex < fromIndex) return 'Return'
  return 'Next'
}

function findDropTarget(
  nodes: readonly DiagramNodeLayout[],
  point: Point,
): number | null {
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i]
    if (
      point.x >= n.x - DROP_HIT_PAD &&
      point.x <= n.x + n.width + DROP_HIT_PAD &&
      point.y >= n.y - DROP_HIT_PAD &&
      point.y <= n.y + n.height + DROP_HIT_PAD
    ) {
      return n.index
    }
  }
  return null
}

function stepIndexFromElement(target: EventTarget | null): number | null {
  if (!(target instanceof Element)) return null
  const match = target.closest('[data-step-index]')
  if (!match) return null
  const raw = match.getAttribute('data-step-index')
  if (raw === null) return null
  const parsed = Number(raw)
  return Number.isInteger(parsed) ? parsed : null
}

function quickDragEdgePath(
  from: { x: number; y: number; width: number; height: number },
  to: { x: number; y: number; width: number; height: number },
  sameNode: boolean,
): string {
  if (sameNode) {
    const rx = from.x + from.width
    const y1 = from.y + from.height * 0.72
    const y2 = from.y + from.height * 0.28
    return `M ${rx} ${y1} L ${rx + 40} ${y1} L ${rx + 40} ${y2} L ${rx} ${y2}`
  }
  const fcx = from.x + from.width / 2
  const fcy = from.y + from.height / 2
  const tcx = to.x + to.width / 2
  const tcy = to.y + to.height / 2
  if (tcy >= fcy + from.height * 0.35) {
    const sy = from.y + from.height
    const ey = to.y
    const my = (sy + ey) / 2
    return `M ${fcx} ${sy} L ${fcx} ${my} L ${tcx} ${my} L ${tcx} ${ey}`
  }
  if (fcy >= tcy + to.height * 0.35) {
    const sy = from.y
    const ey = to.y + to.height
    const my = (sy + ey) / 2
    return `M ${fcx} ${sy} L ${fcx} ${my} L ${tcx} ${my} L ${tcx} ${ey}`
  }
  const goRight = tcx >= fcx
  const sx = goRight ? from.x + from.width : from.x
  const ex = goRight ? to.x : to.x + to.width
  const mx = (sx + ex) / 2
  return `M ${sx} ${fcy} L ${mx} ${fcy} L ${mx} ${tcy} L ${ex} ${tcy}`
}

export function WorkflowDiagram({
  steps,
  selected,
  onSelect,
  onChoose,
  onChange,
  path,
  pathBranches,
}: WorkflowDiagramProps) {
  const markerPrefix = useId().replace(/:/g, '')
  const frameRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const nodeRefs = useRef<Map<number, HTMLButtonElement>>(new Map())

  const [frameSize, setFrameSize] = useState({
    width: DEFAULT_FRAME_W,
    height: DEFAULT_FRAME_H,
  })
  const [viewport, setViewport] = useState<ViewportTransform>({
    x: 0,
    y: 0,
    scale: 1,
  })
  // Tiny overviews are for orientation. Connection handles would cover adjacent nodes.
  const overview = viewport.scale < clampZoom(0)
  const editable = typeof onChange === 'function' && !overview
  const viewportRef = useRef<ViewportTransform>({ x: 0, y: 0, scale: 1 })

  const [hoveredNode, setHoveredNode] = useState<number | null>(null)
  const [dragPreview, setDragPreview] = useState<DragPreview | null>(null)
  const [connectState, setConnectState] = useState<ConnectState | null>(null)
  const [actionBar, setActionBar] = useState<EdgeActionBar | null>(null)
  const [panning, setPanning] = useState(false)

  const dragRef = useRef<DragRefState | null>(null)
  const dragRafRef = useRef<number | null>(null)
  const connectRef = useRef<ConnectState | null>(null)

  const panRef = useRef<{
    pointerId: number
    pointerType: string
    startX: number
    startY: number
    originX: number
    originY: number
    deferred: boolean
    moved: boolean
  } | null>(null)
  const suppressClickRef = useRef(false)

  const touchPointersRef = useRef<Map<number, Point>>(new Map())
  const pinchRef = useRef<{
    distance: number
    midX: number
    midY: number
    origin: ViewportTransform
  } | null>(null)

  // Defer layout recomputation while typing in StepEditor; never rerun full layout mid-drag.
  const deferredSteps = useDeferredValue(steps)
  const layout = useMemo(
    () => computeWorkflowLayout(deferredSteps),
    [deferredSteps],
  )

  const fitScale = useMemo(
    () =>
      computeFitTransform(layout.bounds, frameSize.width, frameSize.height)
        .scale,
    [layout.bounds, frameSize.width, frameSize.height],
  )

  const applyLiveTransform = useCallback((next: ViewportTransform) => {
    viewportRef.current = next
    if (stageRef.current) {
      stageRef.current.style.transform = formatTransform(next)
    }
  }, [])

  const commitViewport = useCallback(
    (next: ViewportTransform) => {
      applyLiveTransform(next)
      setViewport(next)
    },
    [applyLiveTransform],
  )

  const cancelDrag = useCallback(() => {
    dragRef.current = null
    if (dragRafRef.current !== null) {
      cancelAnimationFrame(dragRafRef.current)
      dragRafRef.current = null
    }
    setDragPreview(null)
  }, [])

  useEffect(() => {
    return () => {
      if (dragRafRef.current !== null) cancelAnimationFrame(dragRafRef.current)
    }
  }, [])

  const clearConnect = useCallback(() => {
    connectRef.current = null
    setConnectState(null)
  }, [])

  // Clear inline bar or edit gestures if leaving edit mode or referenced step/branch vanishes.
  useEffect(() => {
    if (!editable) {
      setActionBar(null)
      cancelDrag()
      clearConnect()
      return
    }
    if (!actionBar) return
    if (
      actionBar.kind === 'reconnect' &&
      !steps[actionBar.fromIndex]?.branches[actionBar.branchIndex]
    ) {
      setActionBar(null)
    } else if (actionBar.kind === 'create' && !steps[actionBar.fromIndex]) {
      setActionBar(null)
    }
  }, [editable, actionBar, steps, cancelDrag, clearConnect])

  useLayoutEffect(() => {
    const el = frameRef.current
    if (!el) return
    const updateSize = () => {
      const rect = el.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        setFrameSize({ width: rect.width, height: rect.height })
      }
    }
    updateSize()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(updateSize)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const fitView = useCallback(
    (targetBounds = layout.bounds, size = frameSize) => {
      commitViewport(computeFitTransform(targetBounds, size.width, size.height))
    },
    [layout.bounds, frameSize, commitViewport],
  )

  const validSelected =
    selected !== null && selected >= 0 && selected < steps.length
      ? selected
      : null

  const validPath = useMemo(() => {
    if (!path || path.length === 0) return []
    return path.filter(
      (idx) => Number.isInteger(idx) && idx >= 0 && idx < steps.length,
    )
  }, [path, steps.length])

  const pathSet = useMemo(() => new Set(validPath), [validPath])
  const currentPathIndex =
    validPath.length > 0 ? validPath[validPath.length - 1] : null

  const traversedTransitions = useMemo(() => {
    const exact = new Set<string>()
    const pairs = new Set<string>()
    if (!path || path.length < 2) {
      return { useExact: Boolean(pathBranches), exact, pairs }
    }
    const useExact = Array.isArray(pathBranches)
    for (let i = 0; i < path.length - 1; i++) {
      const from = path[i]
      const to = path[i + 1]
      if (
        !Number.isInteger(from) ||
        !Number.isInteger(to) ||
        from < 0 ||
        from >= steps.length ||
        to < 0 ||
        to >= steps.length
      ) {
        continue
      }
      if (useExact && i < pathBranches.length) {
        const branchIdx = pathBranches[i]
        if (branchIdx === null) {
          exact.add(`${from}->${to}:implicit`)
        } else if (Number.isInteger(branchIdx) && branchIdx >= 0) {
          exact.add(`${from}->${to}:b:${branchIdx}`)
        }
      } else if (!useExact) {
        pairs.add(`${from}->${to}`)
      }
    }
    return { useExact, exact, pairs }
  }, [path, pathBranches, steps.length])

  // Long workflows can fit at less than 10%. Start at the step the user is reading.
  const readStep = useCallback(
    (index: number) => {
      const node = layout.nodes[index]
      if (!node) return
      const scale = Math.min(1, Math.max(80, frameSize.width - 48) / node.width)
      commitViewport({
        x: frameSize.width / 2 - (node.x + node.width / 2) * scale,
        y: 68 - node.y * scale,
        scale,
      })
    },
    [layout.nodes, frameSize, commitViewport],
  )

  const anchor = currentPathIndex ?? validSelected ?? 0
  const previousFrame = useRef<typeof frameSize | null>(null)
  useLayoutEffect(() => {
    const previous = previousFrame.current
    previousFrame.current = layout.nodes.length ? frameSize : null
    if (!layout.nodes.length) return
    if (!previous) {
      readStep(anchor)
      return
    }
    if (
      previous.width === frameSize.width &&
      previous.height === frameSize.height
    )
      return
    const view = viewportRef.current
    const oldFit = computeFitTransform(
      layout.bounds,
      previous.width,
      previous.height,
    )
    if (
      view.scale === oldFit.scale &&
      view.x === oldFit.x &&
      view.y === oldFit.y
    ) {
      fitView()
      return
    }
    const shifted = {
      ...view,
      x: view.x + (frameSize.width - previous.width) / 2,
    }
    const node = layout.nodes[anchor]
    commitViewport(node ? ensureNodeInView(node, frameSize, shifted) : shifted)
  }, [layout, anchor, readStep, frameSize, fitView, commitViewport])

  // Keep the active walk-through step or newly selected step visible if it lies outside view.
  const lastFollowedPathRef = useRef<number | null>(null)
  const lastFollowedSelectedRef = useRef<number | null>(null)
  useEffect(() => {
    const pathChanged = currentPathIndex !== lastFollowedPathRef.current
    const selectedChanged = validSelected !== lastFollowedSelectedRef.current
    lastFollowedPathRef.current = currentPathIndex
    lastFollowedSelectedRef.current = validSelected
    if (dragRef.current) return

    const focusStep = pathChanged
      ? currentPathIndex
      : selectedChanged
        ? validSelected
        : null
    if (focusStep === null) return
    const node = layout.nodes[focusStep]
    if (!node) return
    if (viewportRef.current.scale < 0.65) {
      readStep(focusStep)
      return
    }
    const next = ensureNodeInView(node, frameSize, viewportRef.current)
    if (next !== viewportRef.current) commitViewport(next)
  }, [
    currentPathIndex,
    validSelected,
    layout.nodes,
    frameSize,
    commitViewport,
    readStep,
  ])

  const clientToDiagram = useCallback(
    (clientX: number, clientY: number): Point => {
      const rect = frameRef.current?.getBoundingClientRect()
      const left = rect && rect.width > 0 ? rect.left : 0
      const top = rect && rect.height > 0 ? rect.top : 0
      const v = viewportRef.current
      return {
        x: (clientX - left - v.x) / v.scale,
        y: (clientY - top - v.y) / v.scale,
      }
    },
    [],
  )

  const zoomAround = useCallback(
    (nextScaleRaw: number, focalX: number, focalY: number) => {
      const prev = viewportRef.current
      const nextScale = clampZoom(nextScaleRaw, fitScale)
      if (Math.abs(nextScale - prev.scale) < 0.001) return
      const ratio = nextScale / prev.scale
      commitViewport({
        scale: Math.round(nextScale * 1000) / 1000,
        x: Math.round((focalX - (focalX - prev.x) * ratio) * 10) / 10,
        y: Math.round((focalY - (focalY - prev.y) * ratio) * 10) / 10,
      })
    },
    [commitViewport, fitScale],
  )

  const zoomBy = useCallback(
    (factor: number) => {
      zoomAround(
        viewportRef.current.scale * factor,
        frameSize.width / 2,
        frameSize.height / 2,
      )
    },
    [frameSize.width, frameSize.height, zoomAround],
  )

  // Non-passive native wheel listener so Ctrl/Cmd+Wheel and trackpad pinch cleanly
  // prevent browser page zoom without passive-listener warnings.
  useEffect(() => {
    const el = frameRef.current
    if (!el) return
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      const rect = el.getBoundingClientRect()
      const focalX =
        rect.width > 0 ? event.clientX - rect.left : frameSize.width / 2
      const focalY =
        rect.height > 0 ? event.clientY - rect.top : frameSize.height / 2
      const factor = Math.exp(-event.deltaY * 0.0025)
      zoomAround(viewportRef.current.scale * factor, focalX, focalY)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [frameSize.width, frameSize.height, zoomAround])

  const handleResetLayout = useCallback(() => {
    if (!onChange) return
    const cleared = steps.map((step) => {
      if (!('position' in step) || step.position === undefined) return step
      const { position: _removed, ...rest } = step
      return rest
    })
    onChange(cleared)
    const nextLayout = computeWorkflowLayout(cleared)
    fitView(nextLayout.bounds)
  }, [onChange, steps, fitView])

  const commitReconnect = useCallback(
    (fromIndex: number, branchIndex: number, targetIndex: number) => {
      if (!onChange) return
      const source = steps[fromIndex]
      if (!source?.branches[branchIndex]) return
      if (targetIndex < 0 || targetIndex >= steps.length) return
      const nextTo = targetIndex + 1
      if (source.branches[branchIndex].to === nextTo) return
      const nextSteps = steps.map((step, idx) =>
        idx === fromIndex
          ? {
              ...step,
              branches: step.branches.map((branch, bIdx) =>
                bIdx === branchIndex ? { ...branch, to: nextTo } : branch,
              ),
            }
          : step,
      )
      onChange(nextSteps)
    },
    [onChange, steps],
  )

  const commitCreateBranch = useCallback(
    (fromIndex: number, targetIndex: number) => {
      if (!onChange) return
      const source = steps[fromIndex]
      if (!source || targetIndex < 0 || targetIndex >= steps.length) return
      const nextSteps = steps.map((step, idx) => {
        if (idx !== fromIndex) return step
        const { terminal: _cleared, ...rest } = step
        return {
          ...rest,
          branches: [
            ...step.branches,
            {
              label: defaultBranchLabel(fromIndex, targetIndex),
              to: targetIndex + 1,
            },
          ],
        }
      })
      onChange(nextSteps)
      onSelect(fromIndex)
    },
    [onChange, onSelect, steps],
  )

  // Cancel active drag/connect/bar on Escape.
  useEffect(() => {
    if (!dragPreview && !connectState && !actionBar) return
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        cancelDrag()
        clearConnect()
        setActionBar(null)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [dragPreview, connectState, actionBar, cancelDrag, clearConnect])

  // Track all touch pointers in capture phase so two-finger pinch works even when
  // finger 1 starts on a step card or port, and pointers never leak.
  const handleFramePointerDownCapture = (
    event: ReactPointerEvent<HTMLDivElement>,
  ) => {
    if (event.pointerType !== 'touch') return
    const targetEl = event.target as HTMLElement | null
    if (targetEl?.closest('[data-diagram-chrome="true"]')) return

    touchPointersRef.current.set(event.pointerId, {
      x: event.clientX,
      y: event.clientY,
    })

    if (touchPointersRef.current.size === 2) {
      const pts = [...touchPointersRef.current.values()]
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y)
      const rect = frameRef.current?.getBoundingClientRect()
      const left = rect && rect.width > 0 ? rect.left : 0
      const top = rect && rect.height > 0 ? rect.top : 0
      panRef.current = null
      setPanning(false)
      cancelDrag()
      clearConnect()
      suppressClickRef.current = true
      pinchRef.current = {
        distance: Math.max(1, dist),
        midX: (pts[0].x + pts[1].x) / 2 - left,
        midY: (pts[0].y + pts[1].y) / 2 - top,
        origin: viewportRef.current,
      }
      for (const pid of touchPointersRef.current.keys()) {
        frameRef.current?.setPointerCapture?.(pid)
      }
      event.stopPropagation()
    }
  }

  const handleFramePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 && event.button !== 1) return
    const targetEl = event.target as HTMLElement | null
    if (targetEl?.closest('[data-diagram-chrome="true"]')) return
    if (pinchRef.current) return
    suppressClickRef.current = false

    const onInteractive = Boolean(
      targetEl?.closest('[data-diagram-interactive="true"]'),
    )
    // On mouse/pen in edit mode, interactive card/handle/port handlers own their gestures.
    // On touch (or read-only mode), allow deferred pan over cards so mobile browsing/panning
    // is never blocked by cards or accidental drags.
    if (
      event.button === 0 &&
      onInteractive &&
      editable &&
      event.pointerType !== 'touch'
    ) {
      return
    }
    // Even on touch in edit mode, connect ports and reconnect handles own their own interaction.
    if (
      event.button === 0 &&
      editable &&
      event.pointerType === 'touch' &&
      targetEl?.closest('[data-connect-port="true"], [data-reconnect-from]')
    ) {
      return
    }

    const deferred = event.button === 0 && onInteractive
    if (!deferred) {
      setActionBar(null)
      setPanning(true)
      event.currentTarget.setPointerCapture?.(event.pointerId)
    }
    panRef.current = {
      pointerId: event.pointerId,
      pointerType: event.pointerType,
      startX: event.clientX,
      startY: event.clientY,
      originX: viewportRef.current.x,
      originY: viewportRef.current.y,
      deferred,
      moved: !deferred,
    }
  }

  const handleFramePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (touchPointersRef.current.has(event.pointerId)) {
      touchPointersRef.current.set(event.pointerId, {
        x: event.clientX,
        y: event.clientY,
      })
    }

    if (pinchRef.current && touchPointersRef.current.size === 2) {
      const pts = [...touchPointersRef.current.values()]
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y)
      const rect = frameRef.current?.getBoundingClientRect()
      const left = rect && rect.width > 0 ? rect.left : 0
      const top = rect && rect.height > 0 ? rect.top : 0
      const midX = (pts[0].x + pts[1].x) / 2 - left
      const midY = (pts[0].y + pts[1].y) / 2 - top
      const pinch = pinchRef.current
      const nextScale = clampZoom(
        pinch.origin.scale * (dist / pinch.distance),
        fitScale,
      )
      const ratio = nextScale / pinch.origin.scale
      applyLiveTransform({
        scale: Math.round(nextScale * 1000) / 1000,
        x: Math.round((midX - (pinch.midX - pinch.origin.x) * ratio) * 10) / 10,
        y: Math.round((midY - (pinch.midY - pinch.origin.y) * ratio) * 10) / 10,
      })
      return
    }

    const activeConnectRef = connectRef.current
    if (activeConnectRef && event.pointerId === activeConnectRef.pointerId) {
      const dist = Math.hypot(
        event.clientX - activeConnectRef.startClientX,
        event.clientY - activeConnectRef.startClientY,
      )
      const active =
        activeConnectRef.active || dist >= dragThresholdFor(event.pointerType)
      if (!active) return
      if (!activeConnectRef.active) {
        frameRef.current?.setPointerCapture?.(event.pointerId)
      }
      const cursor = clientToDiagram(event.clientX, event.clientY)
      const hoverTarget =
        findDropTarget(layout.nodes, cursor) ??
        stepIndexFromElement(event.target)
      const nextConnect: ConnectState = {
        ...activeConnectRef,
        active: true,
        cursor,
        hoverTarget,
      }
      connectRef.current = nextConnect
      setConnectState(nextConnect)
      return
    }

    const activeDrag = dragRef.current
    if (activeDrag && event.pointerId === activeDrag.pointerId) {
      const dxScreen = event.clientX - activeDrag.startClientX
      const dyScreen = event.clientY - activeDrag.startClientY
      const threshold = dragThresholdFor(event.pointerType)
      const moved =
        activeDrag.moved || Math.hypot(dxScreen, dyScreen) >= threshold
      if (!moved) return
      if (!activeDrag.moved) {
        activeDrag.moved = true
        frameRef.current?.setPointerCapture?.(event.pointerId)
      }
      const scale = viewportRef.current.scale
      activeDrag.currentX = Math.round(activeDrag.originX + dxScreen / scale)
      activeDrag.currentY = Math.round(activeDrag.originY + dyScreen / scale)

      if (dragRafRef.current === null) {
        dragRafRef.current = requestAnimationFrame(() => {
          dragRafRef.current = null
          const latest = dragRef.current
          if (latest?.moved) {
            setDragPreview({
              index: latest.index,
              x: latest.currentX,
              y: latest.currentY,
            })
          }
        })
      }
      return
    }

    const activePan = panRef.current
    if (activePan && event.pointerId === activePan.pointerId) {
      const dx = event.clientX - activePan.startX
      const dy = event.clientY - activePan.startY
      if (!activePan.moved) {
        if (Math.hypot(dx, dy) < dragThresholdFor(activePan.pointerType)) return
        activePan.moved = true
        setPanning(true)
        frameRef.current?.setPointerCapture?.(event.pointerId)
      }
      applyLiveTransform({
        ...viewportRef.current,
        x: Math.round((activePan.originX + dx) * 10) / 10,
        y: Math.round((activePan.originY + dy) * 10) / 10,
      })
    }
  }

  const releaseTouchPointer = (pointerId: number) => {
    if (!touchPointersRef.current.has(pointerId)) return
    touchPointersRef.current.delete(pointerId)

    if (pinchRef.current) {
      if (touchPointersRef.current.size < 2) {
        pinchRef.current = null
        commitViewport(viewportRef.current)
      }
      // Smoothly hand off from 2-finger pinch to 1-finger pan with the remaining finger.
      if (touchPointersRef.current.size === 1) {
        const [remainingId, remainingPt] = [
          ...touchPointersRef.current.entries(),
        ][0]
        panRef.current = {
          pointerId: remainingId,
          pointerType: 'touch',
          startX: remainingPt.x,
          startY: remainingPt.y,
          originX: viewportRef.current.x,
          originY: viewportRef.current.y,
          deferred: false,
          moved: true,
        }
        setPanning(true)
      }
    }
  }

  const finishPointer = (
    event: ReactPointerEvent<HTMLDivElement>,
    cancelled: boolean,
  ) => {
    releaseTouchPointer(event.pointerId)

    if (
      connectRef.current &&
      event.pointerId === connectRef.current.pointerId
    ) {
      const active = connectRef.current
      clearConnect()
      if (!cancelled && active.active) {
        suppressClickRef.current = true
        const cursor = clientToDiagram(event.clientX, event.clientY)
        const target =
          findDropTarget(layout.nodes, cursor) ??
          stepIndexFromElement(event.target) ??
          active.hoverTarget
        if (target !== null) {
          if (active.kind === 'reconnect') {
            commitReconnect(active.fromIndex, active.branchIndex, target)
          } else {
            commitCreateBranch(active.fromIndex, target)
          }
        }
      }
      return
    }

    if (dragRef.current && event.pointerId === dragRef.current.pointerId) {
      const active = dragRef.current
      cancelDrag()
      if (!cancelled && editable && onChange && active.moved) {
        suppressClickRef.current = true
        const nextSteps = steps.map((step, idx) =>
          idx === active.index
            ? {
                ...step,
                position: {
                  x: Math.round(active.currentX),
                  y: Math.round(active.currentY),
                },
              }
            : step,
        )
        onChange(nextSteps)
        onSelect(active.index)
      }
      return
    }

    if (panRef.current && event.pointerId === panRef.current.pointerId) {
      const active = panRef.current
      panRef.current = null
      setPanning(false)
      if (active.moved) {
        if (active.deferred) suppressClickRef.current = true
        commitViewport(viewportRef.current)
      }
    }
  }

  const handleFrameKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null
    if (target && ['INPUT', 'SELECT', 'TEXTAREA'].includes(target.tagName))
      return
    if (event.key === '+' || event.key === '=') {
      event.preventDefault()
      zoomBy(ZOOM_STEP)
    } else if (event.key === '-') {
      event.preventDefault()
      zoomBy(1 / ZOOM_STEP)
    } else if (event.key === '0') {
      event.preventDefault()
      fitView()
    }
  }

  const handleNodePointerDown = (
    event: ReactPointerEvent<HTMLButtonElement>,
    node: DiagramNodeLayout,
  ) => {
    // On coarse touch screens, let taps select and drags pan instead of accidentally moving nodes.
    if (!editable || event.button !== 0 || event.pointerType === 'touch') return
    if (pinchRef.current) return
    event.stopPropagation()
    suppressClickRef.current = false
    setActionBar(null)
    dragRef.current = {
      index: node.index,
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      originX: node.x,
      originY: node.y,
      currentX: node.x,
      currentY: node.y,
      moved: false,
    }
  }

  const handleNodeKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    node: DiagramNodeLayout,
  ) => {
    if (editable && onChange && event.shiftKey) {
      let dx = 0
      let dy = 0
      if (event.key === 'ArrowLeft') dx = -KEYBOARD_NUDGE
      else if (event.key === 'ArrowRight') dx = KEYBOARD_NUDGE
      else if (event.key === 'ArrowUp') dy = -KEYBOARD_NUDGE
      else if (event.key === 'ArrowDown') dy = KEYBOARD_NUDGE
      if (dx !== 0 || dy !== 0) {
        event.preventDefault()
        const nextSteps = steps.map((step, idx) =>
          idx === node.index
            ? {
                ...step,
                position: {
                  x: Math.round(node.x + dx),
                  y: Math.round(node.y + dy),
                },
              }
            : step,
        )
        onChange(nextSteps)
        return
      }
    }

    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
      event.preventDefault()
      const next = (node.index + 1) % steps.length
      nodeRefs.current.get(next)?.focus()
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
      event.preventDefault()
      const prev = (node.index - 1 + steps.length) % steps.length
      nodeRefs.current.get(prev)?.focus()
    }
  }

  const startReconnect = (
    event: ReactPointerEvent<SVGElement>,
    edge: DiagramEdgeLayout,
  ) => {
    if (!editable || edge.branchIndex === null || event.button !== 0) return
    if (pinchRef.current) return
    event.stopPropagation()
    event.preventDefault()
    setActionBar(null)
    const cursor = clientToDiagram(event.clientX, event.clientY)
    const nextConnect: ConnectState = {
      kind: 'reconnect',
      pointerId: event.pointerId,
      fromIndex: edge.from,
      branchIndex: edge.branchIndex,
      startClientX: event.clientX,
      startClientY: event.clientY,
      origin: edge.startPoint,
      cursor,
      hoverTarget: null,
      active: true,
    }
    connectRef.current = nextConnect
    setConnectState(nextConnect)
    frameRef.current?.setPointerCapture?.(event.pointerId)
  }

  const startCreateBranch = (
    event: ReactPointerEvent<HTMLButtonElement>,
    node: DiagramNodeLayout,
  ) => {
    if (!editable || event.button !== 0 || pinchRef.current) return
    event.stopPropagation()
    suppressClickRef.current = false
    const origin: Point = {
      x: node.x + node.width / 2,
      y: node.y + node.height,
    }
    const cursor = clientToDiagram(event.clientX, event.clientY)
    const nextConnect: ConnectState = {
      kind: 'create',
      pointerId: event.pointerId,
      fromIndex: node.index,
      startClientX: event.clientX,
      startClientY: event.clientY,
      origin,
      cursor,
      hoverTarget: null,
      active: false,
    }
    connectRef.current = nextConnect
    setConnectState(nextConnect)
  }

  const openCreatePicker = (node: DiagramNodeLayout) => {
    if (!editable) return
    onSelect(node.index)
    const defaultTarget = node.index + 2 <= steps.length ? node.index + 2 : 1
    setActionBar({
      kind: 'create',
      fromIndex: node.index,
      targetStep: defaultTarget,
    })
  }

  const focusIndex = hoveredNode ?? validSelected

  // Display nodes with cheap single-node override while dragging (no full relayout).
  const displayNodes = useMemo(() => {
    if (!dragPreview) return layout.nodes
    return layout.nodes.map((node) =>
      node.index === dragPreview.index
        ? { ...node, x: dragPreview.x, y: dragPreview.y }
        : node,
    )
  }, [layout.nodes, dragPreview])

  const edgeVisuals = useMemo(() => {
    const hasPath = validPath.length > 0
    return layout.edges.map((edge) => {
      const isPath = traversedTransitions.useExact
        ? edge.implicit
          ? traversedTransitions.exact.has(`${edge.from}->${edge.to}:implicit`)
          : edge.branchIndex !== null &&
            traversedTransitions.exact.has(
              `${edge.from}->${edge.to}:b:${edge.branchIndex}`,
            )
        : traversedTransitions.pairs.has(`${edge.from}->${edge.to}`)
      const emphasis: 'path' | 'out' | 'in' | 'none' = isPath
        ? 'path'
        : focusIndex !== null && edge.from === focusIndex
          ? 'out'
          : focusIndex !== null && edge.to === focusIndex
            ? 'in'
            : 'none'
      const dimmed = emphasis === 'none' && (hasPath || focusIndex !== null)
      const markerKind =
        emphasis === 'path'
          ? 'path'
          : emphasis === 'out'
            ? 'out'
            : emphasis === 'in'
              ? 'in'
              : edge.direction === 'backward' || edge.direction === 'self'
                ? 'loop'
                : 'default'

      const dragAffected =
        dragPreview !== null &&
        (edge.from === dragPreview.index || edge.to === dragPreview.index)
      const pathD = dragAffected
        ? quickDragEdgePath(
            displayNodes[edge.from],
            displayNodes[edge.to],
            edge.from === edge.to,
          )
        : edge.pathD

      return { edge, pathD, emphasis, dimmed, markerKind }
    })
  }, [
    layout.edges,
    validPath.length,
    traversedTransitions,
    focusIndex,
    dragPreview,
    displayNodes,
  ])

  const orderedEdgeVisuals = useMemo(() => {
    const rankOrder = { none: 0, in: 1, out: 2, path: 3 }
    return [...edgeVisuals].sort(
      (a, b) => rankOrder[a.emphasis] - rankOrder[b.emphasis],
    )
  }, [edgeVisuals])

  const presentRoles = useMemo(() => {
    const order: NodeRole[] = ['start', 'main', 'decision', 'outcome', 'exit']
    const set = new Set(layout.nodes.map((n) => n.role))
    return order.filter((role) => set.has(role))
  }, [layout.nodes])

  const hasLoops = useMemo(
    () =>
      layout.edges.some(
        (e) => e.direction === 'backward' || e.direction === 'self',
      ),
    [layout.edges],
  )

  // Zoom-compensated accessible hit sizes so connection ports & reconnect handles
  // always maintain >= 44 CSS px touch area at every zoom level.
  const portHitSize = Math.ceil(
    Math.max(MIN_TOUCH_TARGET_PX, MIN_TOUCH_TARGET_PX / viewport.scale),
  )
  const portDotScale =
    Math.round(Math.min(2, Math.max(1, 0.85 / viewport.scale)) * 100) / 100
  const reconnectHitRadius = Math.ceil(
    Math.max(MIN_TOUCH_TARGET_PX / 2, MIN_TOUCH_TARGET_PX / 2 / viewport.scale),
  )

  const stageStyle = {
    transform: formatTransform(viewportRef.current),
    '--port-dot-scale': String(portDotScale),
  } as CSSProperties

  const isZoomedIn = viewport.scale > fitScale + 0.04
  const activeConnect = connectState?.active ? connectState : null

  const reconnectBarBranch =
    actionBar?.kind === 'reconnect' &&
    steps[actionBar.fromIndex]?.branches[actionBar.branchIndex]
      ? {
          fromIndex: actionBar.fromIndex,
          branchIndex: actionBar.branchIndex,
          branch: steps[actionBar.fromIndex].branches[actionBar.branchIndex],
        }
      : null

  const createBarSource =
    actionBar?.kind === 'create' && steps[actionBar.fromIndex]
      ? {
          fromIndex: actionBar.fromIndex,
          targetStep: actionBar.targetStep,
          step: steps[actionBar.fromIndex],
        }
      : null

  const hintText = activeConnect
    ? activeConnect.kind === 'reconnect'
      ? 'Drop on a step to reconnect — Esc to cancel'
      : 'Drop on a step to add branch — Esc to cancel'
    : editable
      ? 'Drag steps to arrange · drag or click ports & arrows to connect'
      : null

  if (steps.length === 0) {
    return (
      <div
        ref={frameRef}
        className={css.frame}
        role="region"
        aria-label="Workflow diagram"
      >
        <div className={css.empty}>
          Add a step to preview the workflow diagram.
        </div>
      </div>
    )
  }

  return (
    <div
      ref={frameRef}
      className={css.frame}
      role="region"
      aria-label="Workflow diagram"
      data-panning={panning}
      data-zoomed={isZoomedIn}
      data-dragging={Boolean(dragPreview)}
      data-connecting={Boolean(activeConnect)}
      onPointerDownCapture={handleFramePointerDownCapture}
      onPointerDown={handleFramePointerDown}
      onPointerMove={handleFramePointerMove}
      onPointerUp={(e) => finishPointer(e, false)}
      onPointerCancel={(e) => finishPointer(e, true)}
      onLostPointerCapture={(e) => releaseTouchPointer(e.pointerId)}
      onKeyDown={handleFrameKeyDown}
    >
      {hintText && (
        <div
          className={css.hint}
          data-active={Boolean(activeConnect)}
          aria-live="polite"
        >
          {hintText}
        </div>
      )}

      <div
        className={css.toolbar}
        role="group"
        aria-label="Diagram controls"
        data-diagram-chrome="true"
      >
        <button
          type="button"
          className={css.toolBtn}
          aria-label="Zoom out"
          title="Zoom out (-)"
          onClick={() => zoomBy(1 / ZOOM_STEP)}
        >
          <Minus size={14} aria-hidden />
        </button>
        <button
          type="button"
          className={css.toolBtn}
          title="Return to the current step at reading size"
          aria-label="Read current step"
          onClick={() => readStep(anchor)}
        >
          <span className={css.zoomReadout} aria-label="Zoom level">
            {Math.round(viewport.scale * 100) || '<1'}%
          </span>
        </button>
        <button
          type="button"
          className={css.toolBtn}
          aria-label="Zoom in"
          title="Zoom in (+)"
          onClick={() => zoomBy(ZOOM_STEP)}
        >
          <Plus size={14} aria-hidden />
        </button>
        <span className={css.toolDivider} aria-hidden />
        <button
          type="button"
          className={css.toolBtn}
          aria-label="Fit diagram"
          title="Fit diagram to view (0)"
          onClick={() => fitView()}
        >
          <Maximize2 size={13} aria-hidden />
          <span className={css.toolBtnLabel}>Fit</span>
        </button>
        {editable && (
          <button
            type="button"
            className={css.toolBtn}
            aria-label="Reset layout"
            title="Reset all custom step positions to automatic layout"
            disabled={!layout.hasCustomPositions}
            onClick={handleResetLayout}
          >
            <RotateCcw size={13} aria-hidden />
            <span className={css.toolBtnLabel}>Reset layout</span>
          </button>
        )}
      </div>

      <div
        ref={stageRef}
        className={css.stage}
        data-testid="workflow-diagram-stage"
        style={stageStyle}
      >
        <svg className={css.edgesSvg} width="1" height="1" aria-hidden="true">
          <defs>
            <marker
              id={`${markerPrefix}-default`}
              viewBox="0 0 10 10"
              refX="8.5"
              refY="5"
              markerWidth="6.5"
              markerHeight="6.5"
              orient="auto-start-reverse"
            >
              <path
                d="M 1 1.5 L 9 5 L 1 8.5 z"
                fill="rgb(var(--bone-rgb) / 0.45)"
              />
            </marker>
            <marker
              id={`${markerPrefix}-loop`}
              viewBox="0 0 10 10"
              refX="8.5"
              refY="5"
              markerWidth="6.5"
              markerHeight="6.5"
              orient="auto-start-reverse"
            >
              <path
                d="M 1 1.5 L 9 5 L 1 8.5 z"
                fill="rgb(var(--lantern-rgb) / 0.55)"
              />
            </marker>
            <marker
              id={`${markerPrefix}-in`}
              viewBox="0 0 10 10"
              refX="8.5"
              refY="5"
              markerWidth="7"
              markerHeight="7"
              orient="auto-start-reverse"
            >
              <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--jade)" />
            </marker>
            <marker
              id={`${markerPrefix}-out`}
              viewBox="0 0 10 10"
              refX="8.5"
              refY="5"
              markerWidth="7"
              markerHeight="7"
              orient="auto-start-reverse"
            >
              <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--lantern)" />
            </marker>
            <marker
              id={`${markerPrefix}-path`}
              viewBox="0 0 10 10"
              refX="8.5"
              refY="5"
              markerWidth="7.5"
              markerHeight="7.5"
              orient="auto-start-reverse"
            >
              <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--beacon)" />
            </marker>
          </defs>
          {orderedEdgeVisuals.map(
            ({ edge, pathD, emphasis, dimmed, markerKind }) => (
              <path
                key={edge.id}
                d={pathD}
                className={css.edgePath}
                data-edge-id={edge.id}
                data-from={edge.from}
                data-to={edge.to}
                data-implicit={edge.implicit}
                data-direction={edge.direction}
                data-emphasis={emphasis}
                data-dimmed={dimmed}
                markerEnd={`url(#${markerPrefix}-${markerKind})`}
              />
            ),
          )}
        </svg>

        <div className={css.nodesLayer}>
          {displayNodes.map((node) => {
            const isSelected = validSelected === node.index
            const isOnPath = pathSet.has(node.index)
            const isCurrent = currentPathIndex === node.index
            const isDimmed = validPath.length > 0 && !isOnPath && !isSelected
            const isDragging = dragPreview?.index === node.index
            const isDropTarget = activeConnect?.hoverTarget === node.index

            return (
              <div
                key={node.index}
                className={css.nodeWrap}
                data-dragging={isDragging}
                data-selected={isSelected}
                style={{
                  transform: `translate3d(${node.x}px, ${node.y}px, 0)`,
                  width: node.width,
                  height: node.height,
                }}
              >
                <button
                  ref={(el) => {
                    if (el) nodeRefs.current.set(node.index, el)
                    else nodeRefs.current.delete(node.index)
                  }}
                  type="button"
                  className={css.node}
                  data-diagram-interactive="true"
                  data-step-index={node.index}
                  data-role={node.role}
                  data-editable={editable}
                  data-selected={isSelected}
                  data-on-path={isOnPath}
                  data-current={isCurrent}
                  data-dimmed={isDimmed}
                  data-dragging={isDragging}
                  data-drop-target={isDropTarget}
                  aria-pressed={isSelected}
                  aria-current={isCurrent ? 'step' : undefined}
                  aria-label={`Step ${node.number}: ${node.title} (${ROLE_LABELS[node.role]})`}
                  onPointerDown={(e) => handleNodePointerDown(e, node)}
                  onPointerEnter={() => setHoveredNode(node.index)}
                  onPointerLeave={() =>
                    setHoveredNode((prev) =>
                      prev === node.index ? null : prev,
                    )
                  }
                  onClick={(e) => {
                    e.stopPropagation()
                    if (suppressClickRef.current) {
                      suppressClickRef.current = false
                      return
                    }
                    if (viewport.scale < 0.65) readStep(node.index)
                    onSelect(node.index)
                  }}
                  onKeyDown={(e) => handleNodeKeyDown(e, node)}
                >
                  {isCurrent && <span className={css.pathTag}>Current</span>}
                  <div className={css.nodeHeader}>
                    <span className={css.badge} aria-hidden="true">
                      {node.number}
                    </span>
                    <span className={css.title}>{node.title}</span>
                  </div>
                  {node.excerpt && (
                    <p className={css.excerpt}>{node.excerpt}</p>
                  )}
                </button>
                {editable && (
                  <button
                    type="button"
                    className={css.connectPort}
                    data-diagram-interactive="true"
                    data-connect-port="true"
                    data-connect-from={node.index}
                    aria-label={`Connect branch from step ${node.number}`}
                    title={`Drag or press Enter to add a branch from step ${node.number}`}
                    style={{ width: portHitSize, height: portHitSize }}
                    onPointerDown={(e) => startCreateBranch(e, node)}
                    onClick={(e) => {
                      e.stopPropagation()
                      if (suppressClickRef.current) {
                        suppressClickRef.current = false
                        return
                      }
                      openCreatePicker(node)
                    }}
                  >
                    <span className={css.connectPortDot} aria-hidden="true">
                      <Plus size={12} strokeWidth={2.5} aria-hidden />
                    </span>
                  </button>
                )}
              </div>
            )
          })}
        </div>

        {(editable || activeConnect) && (
          <svg
            className={css.edgesOverlaySvg}
            width="1"
            height="1"
            aria-hidden="true"
          >
            <defs>
              <marker
                id={`${markerPrefix}-preview`}
                viewBox="0 0 10 10"
                refX="8.5"
                refY="5"
                markerWidth="7.5"
                markerHeight="7.5"
                orient="auto-start-reverse"
              >
                <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--beacon)" />
              </marker>
            </defs>
            {editable &&
              !dragPreview &&
              edgeVisuals.map(({ edge, emphasis }) => {
                if (edge.branchIndex === null) return null
                const prominent =
                  emphasis === 'out' ||
                  emphasis === 'in' ||
                  (actionBar?.kind === 'reconnect' &&
                    actionBar.fromIndex === edge.from &&
                    actionBar.branchIndex === edge.branchIndex)
                return (
                  <g key={edge.id}>
                    <circle
                      cx={edge.reconnectHandle.x}
                      cy={edge.reconnectHandle.y}
                      r={reconnectHitRadius}
                      className={css.reconnectHit}
                      data-diagram-interactive="true"
                      data-reconnect-from={edge.from}
                      data-reconnect-branch={edge.branchIndex}
                      onPointerDown={(e) => startReconnect(e, edge)}
                    />
                    <circle
                      cx={edge.reconnectHandle.x}
                      cy={edge.reconnectHandle.y}
                      r={prominent ? 5.5 : 4.2}
                      className={css.reconnectHandle}
                      data-prominent={prominent}
                      data-diagram-interactive="true"
                      onPointerDown={(e) => startReconnect(e, edge)}
                    />
                  </g>
                )
              })}
            {activeConnect && (
              <path
                className={css.edgePreview}
                d={`M ${activeConnect.origin.x} ${activeConnect.origin.y} L ${activeConnect.cursor.x} ${activeConnect.cursor.y}`}
                markerEnd={`url(#${markerPrefix}-preview)`}
              />
            )}
          </svg>
        )}

        <div className={css.labelsLayer}>
          {edgeVisuals.map(({ edge, emphasis, dimmed }) => {
            if (!edge.labelRect || !edge.displayLabel) return null
            if (
              dragPreview &&
              (edge.from === dragPreview.index || edge.to === dragPreview.index)
            ) {
              return null
            }
            const targetTitle = steps[edge.to]?.title ?? `Step ${edge.to + 1}`
            const isEditingThis =
              actionBar?.kind === 'reconnect' &&
              actionBar.fromIndex === edge.from &&
              actionBar.branchIndex === edge.branchIndex
            return (
              <button
                key={edge.id}
                type="button"
                className={css.edgeLabel}
                data-diagram-interactive="true"
                data-edge-label={edge.id}
                data-direction={edge.direction}
                data-emphasis={emphasis}
                data-dimmed={dimmed}
                data-editing-edge={isEditingThis}
                title={`${edge.label} → ${edge.to + 1}. ${targetTitle}`}
                aria-label={
                  editable && edge.branchIndex !== null
                    ? `Reconnect choice ${edge.label} from step ${edge.from + 1} to step ${edge.to + 1}`
                    : `Choice ${edge.label} to step ${edge.to + 1}: ${targetTitle}`
                }
                style={{
                  left: edge.labelRect.x,
                  top: edge.labelRect.y,
                  width: edge.labelRect.width,
                  height: edge.labelRect.height,
                }}
                onPointerEnter={() => setHoveredNode(edge.from)}
                onPointerLeave={() =>
                  setHoveredNode((prev) => (prev === edge.from ? null : prev))
                }
                onClick={(e) => {
                  e.stopPropagation()
                  if (suppressClickRef.current) {
                    suppressClickRef.current = false
                    return
                  }
                  if (editable && edge.branchIndex !== null) {
                    onSelect(edge.from)
                    setActionBar({
                      kind: 'reconnect',
                      fromIndex: edge.from,
                      branchIndex: edge.branchIndex,
                    })
                  } else if (onChoose && edge.from === currentPathIndex) {
                    onChoose(edge.to, edge.branchIndex)
                  } else {
                    onSelect(edge.to)
                  }
                }}
              >
                {edge.displayLabel}
              </button>
            )
          })}
        </div>
      </div>

      {presentRoles.length > 0 && (
        <div className={css.legend} aria-hidden="true">
          {presentRoles.map((role) => (
            <span key={role} className={css.legendItem}>
              <span className={css.swatch} data-role={role} />
              {ROLE_LABELS[role]}
            </span>
          ))}
          {hasLoops && (
            <span className={css.legendItem}>
              <span className={css.swatchLine} />
              Loop
            </span>
          )}
        </div>
      )}

      {editable && reconnectBarBranch && (
        <div
          className={css.reconnectBar}
          role="group"
          aria-label="Reconnect branch"
          data-diagram-chrome="true"
        >
          <span
            className={css.reconnectLabel}
            title={reconnectBarBranch.branch.label}
          >
            {reconnectBarBranch.branch.label ||
              `Choice ${reconnectBarBranch.branchIndex + 1}`}
          </span>
          <label>
            <span className="sr-only">Branch destination</span>
            <select
              className={css.reconnectSelect}
              aria-label="Reconnect to step"
              value={reconnectBarBranch.branch.to}
              onChange={(e) => {
                const nextTo = Number(e.target.value)
                if (
                  Number.isInteger(nextTo) &&
                  nextTo >= 1 &&
                  nextTo <= steps.length
                ) {
                  commitReconnect(
                    reconnectBarBranch.fromIndex,
                    reconnectBarBranch.branchIndex,
                    nextTo - 1,
                  )
                }
              }}
            >
              {layout.nodes.map((node) => (
                <option key={node.number} value={node.number}>
                  {node.number}. {node.title}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className={css.toolBtn}
            aria-label="Close reconnect controls"
            onClick={() => setActionBar(null)}
          >
            <X size={14} aria-hidden />
          </button>
        </div>
      )}

      {editable && createBarSource && (
        <div
          className={css.reconnectBar}
          role="group"
          aria-label="Add branch"
          data-diagram-chrome="true"
        >
          <span
            className={css.reconnectLabel}
            title={`Add branch from step ${createBarSource.fromIndex + 1}`}
          >
            From {createBarSource.fromIndex + 1}.{' '}
            {createBarSource.step.title.trim() ||
              `Step ${createBarSource.fromIndex + 1}`}
          </span>
          <label>
            <span className="sr-only">New branch destination</span>
            <select
              className={css.reconnectSelect}
              aria-label="Connect to step"
              value={createBarSource.targetStep}
              onChange={(e) => {
                const nextTo = Number(e.target.value)
                if (
                  Number.isInteger(nextTo) &&
                  nextTo >= 1 &&
                  nextTo <= steps.length
                ) {
                  setActionBar({
                    kind: 'create',
                    fromIndex: createBarSource.fromIndex,
                    targetStep: nextTo,
                  })
                }
              }}
            >
              {layout.nodes.map((node) => (
                <option key={node.number} value={node.number}>
                  {node.number}. {node.title}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="lantern-btn primary small"
            onClick={() => {
              commitCreateBranch(
                createBarSource.fromIndex,
                createBarSource.targetStep - 1,
              )
              setActionBar(null)
            }}
          >
            Add branch
          </button>
          <button
            type="button"
            className={css.toolBtn}
            aria-label="Close add branch controls"
            onClick={() => setActionBar(null)}
          >
            <X size={14} aria-hidden />
          </button>
        </div>
      )}
    </div>
  )
}
