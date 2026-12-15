import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { type DiagramWorkflowStep, WorkflowDiagram } from './WorkflowDiagram'

beforeAll(() => {
  if (typeof window.PointerEvent === 'undefined') {
    class JsdomPointerEvent extends MouseEvent {
      readonly pointerId: number
      readonly pointerType: string
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init)
        this.pointerId = init.pointerId ?? 1
        this.pointerType = init.pointerType ?? 'mouse'
      }
    }
    window.PointerEvent = JsdomPointerEvent as unknown as typeof PointerEvent
  }
})

const sampleWorkflow: DiagramWorkflowStep[] = [
  {
    title: 'Take survey',
    detail: 'Ten questions build a profile.',
    branches: [
      { label: 'Matches found', to: 2 },
      { label: 'No matches yet', to: 3 },
    ],
  },
  {
    title: 'Pick up to five',
    detail: 'Review and shortlist churches.',
    branches: [
      { label: 'Request host', to: 4 },
      { label: 'Refine filters', to: 3 },
    ],
  },
  {
    title: 'Refine search',
    detail: 'Adjust distance or preferences.',
    branches: [{ label: 'Try again', to: 1 }],
  },
  {
    title: 'Church home found',
    detail: 'Record the outcome.',
    branches: [],
  },
]

afterEach(() => {
  cleanup()
})

describe('WorkflowDiagram', () => {
  it('renders branching steps, readable labels, zero-based selection, and walk-through path highlights in read-only mode', () => {
    const onSelect = vi.fn()
    const { container } = render(
      <WorkflowDiagram
        steps={sampleWorkflow}
        selected={1}
        onSelect={onSelect}
        path={[0, 1, 2, 0]}
      />,
    )

    expect(
      screen.getByRole('region', { name: 'Workflow diagram' }),
    ).toBeInTheDocument()
    const step1 = screen.getByRole('button', {
      name: 'Step 1: Take survey (Start)',
    })
    const step2 = screen.getByRole('button', {
      name: 'Step 2: Pick up to five (Choice)',
    })
    const step4 = screen.getByRole('button', {
      name: 'Step 4: Church home found (Outcome)',
    })

    // Zero-based selection & walk-through path (looping back to step 0 as current).
    expect(step2).toHaveAttribute('aria-pressed', 'true')
    expect(step1).toHaveAttribute('aria-current', 'step')
    expect(step1).toHaveAttribute('data-on-path', 'true')
    expect(step2).toHaveAttribute('data-on-path', 'true')
    expect(step4).toHaveAttribute('data-on-path', 'false')

    // Traversed loop edge 2 -> 0 (3 -> 1 in 1-based) is highlighted as part of the path.
    const loopEdge = container.querySelector('[data-edge-id="b-2-0"]')
    expect(loopEdge).toHaveAttribute('data-emphasis', 'path')
    expect(loopEdge).toHaveAttribute('data-direction', 'backward')

    // Read-only mode omits editing handles, connect ports, and reset layout control.
    expect(screen.queryByRole('button', { name: 'Reset layout' })).toBeNull()
    expect(container.querySelector('[data-connect-from]')).toBeNull()
    expect(container.querySelector('[data-reconnect-from]')).toBeNull()

    // Clicking a node selects its zero-based index.
    fireEvent.click(step4)
    expect(onSelect).toHaveBeenCalledWith(3)

    // Clicking an edge label in read-only mode jumps to its destination step.
    fireEvent.click(
      screen.getByRole('button', { name: /Choice Try again to step 1/ }),
    )
    expect(onSelect).toHaveBeenLastCalledWith(0)
  })

  it('supports drag-to-reposition and Reset layout only in edit mode, preserving 1-based branch targets', () => {
    const onSelect = vi.fn()
    const onChange = vi.fn()

    const { rerender } = render(
      <WorkflowDiagram
        steps={sampleWorkflow}
        selected={0}
        onSelect={onSelect}
        onChange={onChange}
      />,
    )

    const resetBtn = screen.getByRole('button', { name: 'Reset layout' })
    expect(resetBtn).toBeDisabled()

    // Drag step 2 (index 1) by +60px, +40px.
    const frame = screen.getByRole('region', { name: 'Workflow diagram' })
    const step2 = screen.getByRole('button', {
      name: /Step 2: Pick up to five/,
    })
    fireEvent.pointerDown(step2, {
      pointerId: 1,
      button: 0,
      clientX: 100,
      clientY: 100,
    })
    fireEvent.pointerMove(frame, { pointerId: 1, clientX: 160, clientY: 140 })
    // Should not spam onChange mid-drag.
    expect(onChange).not.toHaveBeenCalled()
    fireEvent.pointerUp(frame, { pointerId: 1, clientX: 160, clientY: 140 })

    expect(onChange).toHaveBeenCalledTimes(1)
    const updatedSteps = onChange.mock.calls[0][0] as DiagramWorkflowStep[]
    expect(updatedSteps[1].position).toBeDefined()
    expect(Number.isFinite(updatedSteps[1].position?.x)).toBe(true)
    expect(Number.isFinite(updatedSteps[1].position?.y)).toBe(true)
    // Untouched steps remain automatic (no position added) and branches stay 1-based.
    expect(updatedSteps[0].position).toBeUndefined()
    expect(updatedSteps[0].branches).toEqual(sampleWorkflow[0].branches)

    // Rerender with the custom position -> Reset layout becomes enabled and clears positions.
    rerender(
      <WorkflowDiagram
        steps={updatedSteps}
        selected={1}
        onSelect={onSelect}
        onChange={onChange}
      />,
    )
    expect(screen.getByRole('button', { name: 'Reset layout' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Reset layout' }))

    expect(onChange).toHaveBeenCalledTimes(2)
    const resetSteps = onChange.mock.calls[1][0] as DiagramWorkflowStep[]
    for (const step of resetSteps) {
      expect('position' in step).toBe(false)
    }
  })

  it('reconnects an existing branch via drag handle and via accessible label picker using 1-based branch.to', () => {
    const onSelect = vi.fn()
    const onChange = vi.fn()

    const { container } = render(
      <WorkflowDiagram
        steps={sampleWorkflow}
        selected={0}
        onSelect={onSelect}
        onChange={onChange}
      />,
    )

    // 1. Accessible click-on-label reconnect picker.
    fireEvent.click(
      screen.getByRole('button', {
        name: /Reconnect choice Matches found from step 1 to step 2/,
      }),
    )
    expect(onSelect).toHaveBeenCalledWith(0)
    const select = screen.getByLabelText('Reconnect to step')
    expect(select).toHaveValue('2')
    fireEvent.change(select, { target: { value: '4' } })

    expect(onChange).toHaveBeenCalledTimes(1)
    const afterSelect = onChange.mock.calls[0][0] as DiagramWorkflowStep[]
    expect(afterSelect[0].branches[0]).toEqual({
      label: 'Matches found',
      to: 4,
    })
    expect(afterSelect[0].branches[1]).toEqual({
      label: 'No matches yet',
      to: 3,
    })

    // 2. Direct drag of reconnect handle onto step 4 (index 3).
    const frame = screen.getByRole('region', { name: 'Workflow diagram' })
    const handle = container.querySelector(
      '[data-reconnect-from="2"][data-reconnect-branch="0"]',
    ) as SVGElement
    expect(handle).not.toBeNull()
    const step4 = screen.getByRole('button', {
      name: /Step 4: Church home found/,
    })

    fireEvent.pointerDown(handle, {
      pointerId: 3,
      button: 0,
      clientX: 20,
      clientY: 20,
    })
    fireEvent.pointerMove(step4, { pointerId: 3, clientX: 30, clientY: 30 })
    fireEvent.pointerUp(step4, { pointerId: 3, clientX: 30, clientY: 30 })

    expect(onChange).toHaveBeenCalledTimes(2)
    const afterDrag = onChange.mock.calls[1][0] as DiagramWorkflowStep[]
    expect(afterDrag[2].branches[0]).toEqual({ label: 'Try again', to: 4 })

    // Escape cancels an active connect gesture without mutating steps.
    fireEvent.pointerDown(handle, {
      pointerId: 4,
      button: 0,
      clientX: 20,
      clientY: 20,
    })
    fireEvent.keyDown(window, { key: 'Escape' })
    fireEvent.pointerUp(frame, { pointerId: 4, clientX: 30, clientY: 30 })
    expect(onChange).toHaveBeenCalledTimes(2)
  })

  it('adds a new branch by dragging from a step connect port in edit mode and clears terminal', () => {
    const onSelect = vi.fn()
    const onChange = vi.fn()
    const withTerminal: DiagramWorkflowStep[] = sampleWorkflow.map((s, idx) =>
      idx === 3 ? { ...s, terminal: true } : s,
    )

    render(
      <WorkflowDiagram
        steps={withTerminal}
        selected={3}
        onSelect={onSelect}
        onChange={onChange}
      />,
    )

    const port = screen.getByRole('button', {
      name: 'Connect branch from step 4',
    })
    const step1 = screen.getByRole('button', { name: /Step 1: Take survey/ })

    fireEvent.pointerDown(port, {
      pointerId: 7,
      button: 0,
      clientX: 10,
      clientY: 10,
    })
    fireEvent.pointerMove(step1, { pointerId: 7, clientX: 15, clientY: 15 })
    fireEvent.pointerUp(step1, { pointerId: 7, clientX: 15, clientY: 15 })

    expect(onChange).toHaveBeenCalledTimes(1)
    const nextSteps = onChange.mock.calls[0][0] as DiagramWorkflowStep[]
    expect(nextSteps[3].branches).toEqual([{ label: 'Return', to: 1 }])
    expect('terminal' in nextSteps[3]).toBe(false)
  })

  it('highlights only matching parallel or implicit edges when pathBranches is provided', () => {
    const parallelSteps: DiagramWorkflowStep[] = [
      {
        title: 'Choose channel',
        detail: 'Pick how to reach out.',
        branches: [
          { label: 'Send email', to: 2 },
          { label: 'Send text', to: 2 },
        ],
      },
      {
        title: 'Confirm reply',
        detail: 'Continues automatically.',
        branches: [],
      },
      {
        title: 'Done',
        detail: 'Finished.',
        branches: [],
      },
    ]

    const { container } = render(
      <WorkflowDiagram
        steps={parallelSteps}
        selected={null}
        onSelect={vi.fn()}
        path={[0, 1, 2]}
        pathBranches={[1, null]}
      />,
    )

    expect(container.querySelector('[data-edge-id="b-0-0"]')).toHaveAttribute(
      'data-emphasis',
      'none',
    )
    expect(container.querySelector('[data-edge-id="b-0-1"]')).toHaveAttribute(
      'data-emphasis',
      'path',
    )
    expect(container.querySelector('[data-edge-id="i-1-2"]')).toHaveAttribute(
      'data-emphasis',
      'path',
    )
  })

  it('supports mobile touch pan over cards in read-only mode, touch jitter tolerance in edit mode, and two-finger pinch zoom', () => {
    const onSelect = vi.fn()
    const { rerender } = render(
      <WorkflowDiagram
        steps={sampleWorkflow}
        selected={0}
        onSelect={onSelect}
      />,
    )

    const frame = screen.getByRole('region', { name: 'Workflow diagram' })
    const stage = screen.getByTestId('workflow-diagram-stage')
    const step1 = screen.getByRole('button', { name: /Step 1: Take survey/ })

    // One-finger touch drag starting on a card in read-only mode pans smoothly without selecting.
    const beforePan = stage.style.transform
    fireEvent.pointerDown(step1, {
      pointerId: 11,
      pointerType: 'touch',
      button: 0,
      clientX: 120,
      clientY: 120,
    })
    fireEvent.pointerMove(frame, {
      pointerId: 11,
      pointerType: 'touch',
      clientX: 175,
      clientY: 165,
    })
    fireEvent.pointerUp(frame, {
      pointerId: 11,
      pointerType: 'touch',
      clientX: 175,
      clientY: 165,
    })
    fireEvent.click(step1)
    expect(stage.style.transform).not.toBe(beforePan)
    expect(onSelect).not.toHaveBeenCalled()

    // Two-finger touch pinch zooms cleanly.
    const zoomReadout = screen.getByLabelText('Zoom level')
    const beforePinch = Number.parseInt(zoomReadout.textContent ?? '100', 10)
    fireEvent.pointerDown(frame, {
      pointerId: 21,
      pointerType: 'touch',
      button: 0,
      clientX: 100,
      clientY: 150,
    })
    fireEvent.pointerDown(frame, {
      pointerId: 22,
      pointerType: 'touch',
      button: 0,
      clientX: 200,
      clientY: 150,
    })
    fireEvent.pointerMove(frame, {
      pointerId: 22,
      pointerType: 'touch',
      clientX: 280,
      clientY: 150,
    })
    fireEvent.pointerUp(frame, {
      pointerId: 21,
      pointerType: 'touch',
      clientX: 100,
      clientY: 150,
    })
    fireEvent.pointerUp(frame, {
      pointerId: 22,
      pointerType: 'touch',
      clientX: 280,
      clientY: 150,
    })
    expect(Number.parseInt(zoomReadout.textContent ?? '0', 10)).toBeGreaterThan(
      beforePinch,
    )

    // In edit mode, a tiny 6px touch wobble on a card does NOT accidentally reposition it.
    const onChange = vi.fn()
    rerender(
      <WorkflowDiagram
        steps={sampleWorkflow}
        selected={0}
        onSelect={onSelect}
        onChange={onChange}
      />,
    )
    const editStep1 = screen.getByRole('button', {
      name: /Step 1: Take survey/,
    })
    fireEvent.pointerDown(editStep1, {
      pointerId: 31,
      pointerType: 'touch',
      button: 0,
      clientX: 100,
      clientY: 100,
    })
    fireEvent.pointerMove(frame, {
      pointerId: 31,
      pointerType: 'touch',
      clientX: 105,
      clientY: 103,
    })
    fireEvent.pointerUp(frame, {
      pointerId: 31,
      pointerType: 'touch',
      clientX: 105,
      clientY: 103,
    })
    expect(onChange).not.toHaveBeenCalled()
  })

  it('keeps the selected node visible when the diagram container resizes', () => {
    let resizeCallback: ResizeObserverCallback | null = null
    let mockRect = { width: 1000, height: 700 }

    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }

    vi.stubGlobal('ResizeObserver', MockResizeObserver)
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(() => ({
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        right: mockRect.width,
        bottom: mockRect.height,
        width: mockRect.width,
        height: mockRect.height,
        toJSON: () => ({}),
      }))

    try {
      const positionedSteps: DiagramWorkflowStep[] = [
        {
          title: 'Left step',
          detail: 'Start.',
          branches: [{ label: 'Go right', to: 2 }],
          position: { x: 80, y: 80 },
        },
        {
          title: 'Far right step',
          detail: 'Should stay visible after pane shrinks.',
          branches: [],
          position: { x: 760, y: 420 },
        },
      ]

      render(
        <WorkflowDiagram
          steps={positionedSteps}
          selected={1}
          onSelect={vi.fn()}
        />,
      )

      const stage = screen.getByTestId('workflow-diagram-stage')
      const beforeResize = stage.style.transform

      // Shrink container sharply (as when opening a side detail panel or rotating on mobile).
      mockRect = { width: 340, height: 280 }
      expect(resizeCallback).not.toBeNull()
      act(() => {
        resizeCallback?.([], {} as ResizeObserver)
      })

      // Wait for React state flush via synchronous micro-check by querying transform.
      const afterResize = screen.getByTestId('workflow-diagram-stage').style
        .transform
      expect(afterResize).not.toBe(beforeResize)

      const match = afterResize.match(
        /translate3d\(([-\d.]+)(?:px)?,\s*([-\d.]+)(?:px)?,\s*0(?:px)?\)\s*scale\(([-\d.]+)\)/,
      )
      expect(match).not.toBeNull()
      if (match) {
        const tx = Number(match[1])
        const ty = Number(match[2])
        const scale = Number(match[3])
        const nodeCenterX = (760 + 236 / 2) * scale + tx
        const nodeCenterY = (420 + 40) * scale + ty
        expect(nodeCenterX).toBeGreaterThan(20)
        expect(nodeCenterX).toBeLessThan(320)
        expect(nodeCenterY).toBeGreaterThan(40)
        expect(nodeCenterY).toBeLessThan(260)
      }
    } finally {
      rectSpy.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('supports pan, zoom, fit, keyboard navigation, and never submits an enclosing form', () => {
    const onSubmit = vi.fn((e: { preventDefault: () => void }) =>
      e.preventDefault(),
    )
    const onSelect = vi.fn()
    const onChange = vi.fn()

    render(
      <form onSubmit={onSubmit}>
        <WorkflowDiagram
          steps={sampleWorkflow}
          selected={0}
          onSelect={onSelect}
          onChange={onChange}
        />
      </form>,
    )

    const stage = screen.getByTestId('workflow-diagram-stage')
    const zoomReadout = screen.getByLabelText('Zoom level')
    const initialZoom = Number.parseInt(zoomReadout.textContent ?? '100', 10)

    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
    const zoomedIn = Number.parseInt(zoomReadout.textContent ?? '100', 10)
    expect(zoomedIn).toBeGreaterThan(initialZoom)

    fireEvent.click(screen.getByRole('button', { name: 'Zoom out' }))
    const zoomedOut = Number.parseInt(zoomReadout.textContent ?? '100', 10)
    expect(zoomedOut).toBeLessThan(zoomedIn)

    // Pan background canvas via pointer drag.
    const beforePan = stage.style.transform
    const frame = screen.getByRole('region', { name: 'Workflow diagram' })
    fireEvent.pointerDown(frame, {
      pointerId: 9,
      button: 0,
      clientX: 200,
      clientY: 200,
    })
    fireEvent.pointerMove(frame, { pointerId: 9, clientX: 260, clientY: 245 })
    fireEvent.pointerUp(frame, { pointerId: 9, clientX: 260, clientY: 245 })
    expect(stage.style.transform).not.toBe(beforePan)

    expect(initialZoom).toBe(100)
    fireEvent.click(screen.getByRole('button', { name: 'Fit diagram' }))
    expect(Number.parseInt(zoomReadout.textContent ?? '0', 10)).toBeLessThan(
      initialZoom,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Read current step' }))
    expect(zoomReadout).toHaveTextContent('100%')

    // Shift + Arrow key nudges step position in edit mode.
    const step1 = screen.getByRole('button', { name: /Step 1: Take survey/ })
    step1.focus()
    fireEvent.keyDown(step1, { key: 'ArrowRight', shiftKey: true })
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(
      (onChange.mock.calls[0][0] as DiagramWorkflowStep[])[0].position,
    ).toBeDefined()

    // Non-passive Ctrl+Wheel zooms without letting browser zoom hijack the page.
    const beforeWheelZoom = Number.parseInt(
      zoomReadout.textContent ?? '100',
      10,
    )
    const wheelEvent = new WheelEvent('wheel', {
      deltaY: -120,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    })
    act(() => {
      frame.dispatchEvent(wheelEvent)
    })
    expect(wheelEvent.defaultPrevented).toBe(true)
    expect(Number.parseInt(zoomReadout.textContent ?? '0', 10)).toBeGreaterThan(
      beforeWheelZoom,
    )

    // No button inside the diagram accidentally submitted the parent form.
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('maintains >= 44 CSS px touch hit area on connection ports and reconnect handles at all zoom levels and supports keyboard/click branch creation', () => {
    const onSelect = vi.fn()
    const onChange = vi.fn()
    const withTerminal: DiagramWorkflowStep[] = sampleWorkflow.map((s, idx) =>
      idx === 3 ? { ...s, terminal: true } : s,
    )

    const { container } = render(
      <WorkflowDiagram
        steps={withTerminal}
        selected={3}
        onSelect={onSelect}
        onChange={onChange}
      />,
    )

    const zoomOutBtn = screen.getByRole('button', { name: 'Zoom out' })
    const zoomInBtn = screen.getByRole('button', { name: 'Zoom in' })
    const zoomReadout = screen.getByLabelText('Zoom level')

    const assertHitTargetsAtCurrentZoom = () => {
      const stage = screen.getByTestId('workflow-diagram-stage')
      const match = stage.style.transform.match(/scale\(([-\d.]+)\)/)
      expect(match).not.toBeNull()
      const scale = Number(match?.[1] ?? 1)
      const port = screen.getByRole('button', {
        name: 'Connect branch from step 4',
      })
      const portW = Number.parseFloat(port.style.width)
      const portH = Number.parseFloat(port.style.height)
      expect(portW * scale).toBeGreaterThanOrEqual(44)
      expect(portH * scale).toBeGreaterThanOrEqual(44)

      const hit = container.querySelector(
        '[data-reconnect-from]',
      ) as SVGCircleElement
      expect(hit).not.toBeNull()
      const diameter = Number(hit.getAttribute('r')) * 2
      expect(diameter * scale).toBeGreaterThanOrEqual(44)
    }

    // Check at initial zoom, heavily zoomed out (minimum zoom 25%), and zoomed in (>120%).
    assertHitTargetsAtCurrentZoom()
    for (let i = 0; i < 8; i++) fireEvent.click(zoomOutBtn)
    expect(Number.parseInt(zoomReadout.textContent ?? '100', 10)).toBe(25)
    assertHitTargetsAtCurrentZoom()
    for (let i = 0; i < 11; i++) fireEvent.click(zoomInBtn)
    expect(Number.parseInt(zoomReadout.textContent ?? '0', 10)).toBeGreaterThan(
      120,
    )
    assertHitTargetsAtCurrentZoom()

    // Clicking / pressing Enter on the connect port opens the accessible Add branch picker.
    const port = screen.getByRole('button', {
      name: 'Connect branch from step 4',
    })
    fireEvent.click(port)
    const targetSelect = screen.getByLabelText('Connect to step')
    fireEvent.change(targetSelect, { target: { value: '2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add branch' }))

    expect(onChange).toHaveBeenCalledTimes(1)
    const nextSteps = onChange.mock.calls[0][0] as DiagramWorkflowStep[]
    expect(nextSteps[3].branches).toEqual([{ label: 'Return', to: 2 }])
    expect('terminal' in nextSteps[3]).toBe(false)
  })

  it('supports pinch starting with finger 1 on a step card in edit mode, 2-to-1 pan handoff, and preserves zoom while editing step titles and adding steps', () => {
    const onChange = vi.fn()
    const { rerender } = render(
      <WorkflowDiagram
        steps={sampleWorkflow}
        selected={0}
        onSelect={vi.fn()}
        onChange={onChange}
      />,
    )

    const frame = screen.getByRole('region', { name: 'Workflow diagram' })
    const stage = screen.getByTestId('workflow-diagram-stage')
    const zoomReadout = screen.getByLabelText('Zoom level')
    const step1 = screen.getByRole('button', { name: /Step 1: Take survey/ })

    // Finger 1 starts directly on a step card in edit mode; finger 2 starts pinch zoom.
    const beforePinch = Number.parseInt(zoomReadout.textContent ?? '100', 10)
    fireEvent.pointerDown(step1, {
      pointerId: 41,
      pointerType: 'touch',
      button: 0,
      clientX: 120,
      clientY: 140,
    })
    fireEvent.pointerDown(frame, {
      pointerId: 42,
      pointerType: 'touch',
      button: 0,
      clientX: 220,
      clientY: 140,
    })
    fireEvent.pointerMove(frame, {
      pointerId: 42,
      pointerType: 'touch',
      clientX: 300,
      clientY: 140,
    })
    // Lift finger 2 only -> commits zoom and hands off smoothly to 1-finger pan on finger 1.
    fireEvent.pointerUp(frame, {
      pointerId: 42,
      pointerType: 'touch',
      clientX: 300,
      clientY: 140,
    })
    const afterPinchZoom = Number.parseInt(zoomReadout.textContent ?? '0', 10)
    expect(afterPinchZoom).toBeGreaterThan(beforePinch)

    const transformAfterPinch = stage.style.transform
    fireEvent.pointerMove(frame, {
      pointerId: 41,
      pointerType: 'touch',
      clientX: 170,
      clientY: 190,
    })
    fireEvent.pointerUp(frame, {
      pointerId: 41,
      pointerType: 'touch',
      clientX: 170,
      clientY: 190,
    })
    expect(stage.style.transform).not.toBe(transformAfterPinch)
    expect(onChange).not.toHaveBeenCalled()

    // Editing step 1 title + adding a new step must NOT reset user zoom back to fit.
    const editedSteps: DiagramWorkflowStep[] = [
      { ...sampleWorkflow[0], title: 'Renamed first step' },
      ...sampleWorkflow.slice(1),
      { title: 'Brand new step', detail: 'Added mid-edit.', branches: [] },
    ]
    rerender(
      <WorkflowDiagram
        steps={editedSteps}
        selected={0}
        onSelect={vi.fn()}
        onChange={onChange}
      />,
    )
    expect(Number.parseInt(zoomReadout.textContent ?? '0', 10)).toBe(
      afterPinchZoom,
    )
  })

  it('renders an uncluttered empty state when there are no steps', () => {
    render(<WorkflowDiagram steps={[]} selected={null} onSelect={vi.fn()} />)
    expect(screen.getByText(/Add a step to preview/i)).toBeInTheDocument()
  })
})
