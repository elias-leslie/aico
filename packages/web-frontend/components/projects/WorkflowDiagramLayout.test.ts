// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  computeFitTransform,
  computeWorkflowLayout,
  type DiagramWorkflowStep,
  extractExcerpt,
  type Rect,
  truncateLabel,
} from './WorkflowDiagramLayout'

const churchPartnersSteps: DiagramWorkflowStep[] = [
  {
    title: 'Invite a church',
    detail:
      'Welcome requests from any community, including areas where search has not opened yet. Explain that joining starts a review.',
    branches: [
      { label: 'New campus', to: 2 },
      { label: 'Update existing campus', to: 3 },
    ],
  },
  {
    title: 'Describe this campus',
    detail:
      'A pastor or staff member drafts the ten answers below. Each pairs with a visitor question.',
    branches: [],
  },
  {
    title: 'Confirm who can approve',
    detail:
      'Our church coordinator confirms authority using an independently listed church phone number or office email.',
    branches: [
      { label: 'Authorized', to: 4 },
      { label: 'No authorization', to: 10 },
    ],
  },
  {
    title: 'Choose what we may use',
    detail:
      'Record the signer, date and form version. Ask separately about gathering facts from named public pages.',
    branches: [
      { label: 'Approved web pages', to: 5 },
      { label: 'Manual entry', to: 6 },
      { label: 'No permission to publish', to: 10 },
    ],
  },
  {
    title: 'Collect approved details',
    detail:
      'Use only the public pages and fields the church selected. Save the source and last check.',
    branches: [{ label: 'Check details', to: 6 }],
  },
  {
    title: 'Confirm the visitor information',
    detail:
      'Church staff provide or correct service times, directions, parking, public contact information and family programs.',
    branches: [],
  },
  {
    title: 'Review a private preview',
    detail:
      'Show the church exactly what visitors would see and how its services match searches.',
    branches: [
      { label: 'Approved', to: 8 },
      { label: 'Needs corrections', to: 6 },
      { label: 'Permission withdrawn', to: 10 },
    ],
  },
  {
    title: 'Publish the approved listing',
    detail:
      'Publish only the approved version. Show when it was checked and how to report an error.',
    branches: [
      { label: 'Change or recheck', to: 9 },
      { label: 'Withdraw', to: 10 },
    ],
  },
  {
    title: 'Keep details current',
    detail:
      'Our coordinator checks only the approved sources on the agreed schedule. Route corrections back for approval.',
    branches: [
      { label: 'Details changed', to: 6 },
      { label: 'Scope changed', to: 4 },
      { label: 'Still accurate', to: 8 },
      { label: 'Withdraw', to: 10 },
      { label: 'New contact', to: 3 },
    ],
  },
  {
    title: 'Pause or withdraw',
    detail:
      'Our coordinator stops affected collection or sharing and removes withdrawn fields from search.',
    branches: [{ label: 'Start again', to: 3 }],
  },
]

const churchFinderSteps: DiagramWorkflowStep[] = [
  {
    title: 'Start a search',
    detail:
      'Members can invite friends after hearing about the project at church, in bulletins or newsletters.',
    branches: [],
  },
  {
    title: 'Tell us what matters',
    detail:
      'Start with a ZIP code or an area on the map. Offer the ten questions below and explain how each helps.',
    branches: [],
  },
  {
    title: 'Show matching churches immediately',
    detail:
      'Show service times, directions, accessibility, programs and what to expect.',
    branches: [
      { label: 'Matches', to: 4 },
      { label: 'No suitable result', to: 5 },
    ],
  },
  {
    title: 'Choose up to five',
    detail: 'A shortlist is private. Saving it never alerts the churches.',
    branches: [
      { label: 'Visit quietly', to: 6 },
      { label: 'Ask the team', to: 7 },
      { label: 'Request a host', to: 8 },
      { label: 'Try other options', to: 5 },
    ],
  },
  {
    title: 'Refine the search',
    detail:
      'Offer a wider search or different preferences without changing a required need automatically.',
    branches: [
      { label: 'Try again', to: 2 },
      { label: 'Ask for help', to: 7 },
    ],
  },
  {
    title: 'Plan a quiet visit',
    detail:
      'Show directions, parking, the service time and a public church contact.',
    branches: [
      { label: 'Report a visit', to: 10 },
      { label: 'New search', to: 2 },
      { label: 'Found a church home', to: 11 },
    ],
  },
  {
    title: 'Talk to SeeYouSunday',
    detail:
      'Ask permission for our team to reply by the visitor’s chosen channel.',
    branches: [
      { label: 'Compare options', to: 3 },
      { label: 'Visit quietly', to: 6 },
      { label: 'Ask for a host', to: 8 },
    ],
  },
  {
    title: 'Ask before each introduction',
    detail:
      'For each introduction, name the church, hosts, welcome request and exact contact details to share.',
    branches: [
      { label: 'Permission and host confirmed', to: 9 },
      { label: 'No permission', to: 6 },
      { label: 'Host unavailable', to: 7 },
      { label: 'Try another church', to: 4 },
      { label: 'Cancel introduction', to: 12 },
    ],
  },
  {
    title: 'Connect with a host',
    detail:
      'Our team’s coordinator tracks the introduction. The host confirms the welcome and meeting point.',
    branches: [
      { label: 'Visit or check-in', to: 10 },
      { label: 'No host available', to: 6 },
      { label: 'Cancel contact', to: 12 },
    ],
  },
  {
    title: 'Check in only by choice',
    detail:
      'Visitors can report a visit themselves. If invited, our team follows up after a few Sundays.',
    branches: [
      { label: 'Found a church home', to: 11 },
      { label: 'Still looking', to: 5 },
      { label: 'Stop contact', to: 12 },
    ],
  },
  {
    title: 'Record a church home',
    detail:
      'Record the visitor’s own confirmation separately from a visit, referral or host report. End follow-up.',
    branches: [],
  },
  {
    title: 'Stop follow-up',
    detail:
      'At any point the visitor can cancel. Our coordinator stops queued messages and referrals.',
    branches: [{ label: 'Browse again', to: 2 }],
  },
]

function overlaps(a: Rect, b: Rect, pad = 0): boolean {
  return (
    a.x - pad < b.x + b.width &&
    a.x + a.width + pad > b.x &&
    a.y - pad < b.y + b.height &&
    a.y + a.height + pad > b.y
  )
}

function assertCleanGeometry(steps: DiagramWorkflowStep[]) {
  const layout = computeWorkflowLayout(steps)

  // Every node must have finite coordinates and zero pairwise overlap.
  for (let i = 0; i < layout.nodes.length; i++) {
    const a = layout.nodes[i]
    expect(Number.isFinite(a.x)).toBe(true)
    expect(Number.isFinite(a.y)).toBe(true)
    expect(a.width).toBeGreaterThan(0)
    expect(a.height).toBeGreaterThan(0)
    for (let j = i + 1; j < layout.nodes.length; j++) {
      const b = layout.nodes[j]
      expect(
        overlaps(a, b, 2),
        `nodes ${a.number} (${a.title}) and ${b.number} (${b.title}) overlap`,
      ).toBe(false)
    }
  }

  // Every edge label must be readable and must not overlap any node or other label.
  const labels = layout.edges.filter(
    (e): e is typeof e & { labelRect: Rect } => e.labelRect !== null,
  )
  for (let i = 0; i < labels.length; i++) {
    const edge = labels[i]
    expect(edge.displayLabel.length).toBeGreaterThan(0)
    for (const node of layout.nodes) {
      expect(
        overlaps(edge.labelRect, node, 1),
        `label "${edge.displayLabel}" (${edge.from + 1}->${edge.to + 1}) overlaps node ${node.number} (${node.title})`,
      ).toBe(false)
    }
    for (let j = i + 1; j < labels.length; j++) {
      const other = labels[j]
      expect(
        overlaps(edge.labelRect, other.labelRect, 1),
        `labels "${edge.displayLabel}" (${edge.from + 1}->${edge.to + 1}) and "${other.displayLabel}" (${other.from + 1}->${other.to + 1}) overlap`,
      ).toBe(false)
    }
  }

  // Every edge must produce a valid non-empty SVG path with finite coordinates,
  // and no orthogonal segment should cut through the interior of an unrelated step card.
  for (const edge of layout.edges) {
    expect(edge.pathD.startsWith('M ')).toBe(true)
    expect(edge.pathD).not.toContain('NaN')
    expect(edge.pathD).not.toContain('Infinity')
    for (let k = 0; k < edge.points.length - 1; k++) {
      const a = edge.points[k]
      const b = edge.points[k + 1]
      const segRect: Rect = {
        x: Math.min(a.x, b.x),
        y: Math.min(a.y, b.y),
        width: Math.max(1, Math.abs(b.x - a.x)),
        height: Math.max(1, Math.abs(b.y - a.y)),
      }
      for (const node of layout.nodes) {
        if (node.index === edge.from || node.index === edge.to) continue
        expect(
          overlaps(segRect, node, -2),
          `edge ${edge.from + 1}->${edge.to + 1} ("${edge.label}") cuts through node ${node.number} (${node.title})`,
        ).toBe(false)
      }
    }
  }

  return layout
}

describe('WorkflowDiagramLayout', () => {
  it('lays out the realistic Church Finder workflow with loops, reconvergence, distinct outcome/exit, and zero overlapping labels', () => {
    const layout = assertCleanGeometry(churchFinderSteps)

    expect(layout.nodes).toHaveLength(12)
    expect(layout.nodes[0].role).toBe('start')
    expect(layout.nodes[10].role).toBe('outcome')
    expect(layout.nodes[11].role).toBe('exit')

    // Implicit progression connects steps 1->2 and 2->3,
    // but does NOT draw a bogus arrow from outcome step 11 to exit step 12.
    expect(
      layout.edges.some((e) => e.from === 0 && e.to === 1 && e.implicit),
    ).toBe(true)
    expect(
      layout.edges.some((e) => e.from === 1 && e.to === 2 && e.implicit),
    ).toBe(true)
    expect(layout.edges.some((e) => e.from === 10 && e.to === 11)).toBe(false)

    // Parallel choices from step 4 sit on the same horizontal rank (steps 6, 7, 8).
    expect(layout.nodes[5].rank).toBe(layout.nodes[6].rank)
    expect(layout.nodes[6].rank).toBe(layout.nodes[7].rank)

    // Outcome and exit sit at the bottom below check-in (step 10).
    expect(layout.nodes[10].y).toBeGreaterThan(layout.nodes[9].y)
    expect(layout.nodes[11].y).toBeGreaterThan(layout.nodes[9].y)

    // Return loops are classified as backward edges.
    const browseAgain = layout.edges.find((e) => e.from === 11 && e.to === 1)
    expect(browseAgain?.direction).toBe('backward')
    const tryAgain = layout.edges.find((e) => e.from === 4 && e.to === 1)
    expect(tryAgain?.direction).toBe('backward')
  })

  it('lays out the realistic Church Partners workflow with skips, reconvergence, loops, and readable labels', () => {
    const layout = assertCleanGeometry(churchPartnersSteps)

    expect(layout.nodes).toHaveLength(10)
    expect(layout.nodes[0].role).toBe('start')
    // Step 9 ("Keep details current") is a 5-way maintenance decision hub, not an exit.
    expect(layout.nodes[8].role).toBe('decision')
    // Step 10 ("Pause or withdraw") sits at the very bottom below steps 7, 8, and 9.
    expect(layout.nodes[9].role).toBe('exit')
    expect(layout.nodes[9].y).toBeGreaterThan(layout.nodes[6].y)
    expect(layout.nodes[9].y).toBeGreaterThan(layout.nodes[7].y)
    expect(layout.nodes[9].y).toBeGreaterThan(layout.nodes[8].y)
    expect(
      layout.edges.find((e) => e.from === 6 && e.to === 9)?.direction,
    ).toBe('forward')
    expect(
      layout.edges.find((e) => e.from === 7 && e.to === 9)?.direction,
    ).toBe('forward')
    expect(
      layout.edges.find((e) => e.from === 8 && e.to === 9)?.direction,
    ).toBe('forward')

    // Implicit progressions 2->3 and 6->7 are preserved.
    expect(
      layout.edges.some((e) => e.from === 1 && e.to === 2 && e.implicit),
    ).toBe(true)
    expect(
      layout.edges.some((e) => e.from === 5 && e.to === 6 && e.implicit),
    ).toBe(true)

    // Reconvergence puts step 3 below step 2 and step 6 below step 5.
    expect(layout.nodes[2].y).toBeGreaterThan(layout.nodes[1].y)
    expect(layout.nodes[5].y).toBeGreaterThan(layout.nodes[4].y)

    // Loop back from step 10 ("Start again") and step 7 ("Needs corrections") are backward.
    expect(
      layout.edges.find((e) => e.from === 9 && e.to === 2)?.direction,
    ).toBe('backward')
    expect(
      layout.edges.find((e) => e.from === 6 && e.to === 5)?.direction,
    ).toBe('backward')
  })

  it('handles multi-source entry convergence and parallel terminal outcomes without false edges', () => {
    const steps: DiagramWorkflowStep[] = [
      {
        title: 'Member invites',
        detail: 'Partner churches',
        branches: [{ label: 'Visit', to: 3 }],
      },
      {
        title: 'Google Ads',
        detail: 'Search ads',
        branches: [{ label: 'Visit', to: 3 }],
      },
      {
        title: 'Arrives on site',
        detail: 'Decide path',
        branches: [
          { label: 'Found home', to: 4 },
          { label: 'Need help', to: 5 },
        ],
      },
      { title: 'Church home found', detail: 'Done.', branches: [] },
      { title: 'Speak with team', detail: 'Follow up.', branches: [] },
    ]
    const layout = assertCleanGeometry(steps)

    // Both sources sit on rank 0 above the convergence step.
    expect(layout.nodes[0].rank).toBe(0)
    expect(layout.nodes[1].rank).toBe(0)
    expect(layout.nodes[2].rank).toBe(1)

    // Parallel outcomes 4 and 5 do not connect to each other.
    expect(layout.edges.some((e) => e.from === 3 && e.to === 4)).toBe(false)
    expect(layout.nodes[3].role).toBe('outcome')
    expect(layout.nodes[4].role).toBe('outcome')
  })

  it('respects explicit terminal steps by omitting implicit progression to the next step', () => {
    const steps: DiagramWorkflowStep[] = [
      { title: 'Start', detail: 'Begin.', branches: [] },
      {
        title: 'Stop here',
        detail: 'Explicit terminal step.',
        branches: [],
        terminal: true,
      },
      {
        title: 'Separate flow',
        detail: 'Not connected from step 2.',
        branches: [],
      },
    ]
    const layout = assertCleanGeometry(steps)

    expect(
      layout.edges.some((e) => e.from === 0 && e.to === 1 && e.implicit),
    ).toBe(true)
    expect(layout.edges.some((e) => e.from === 1 && e.to === 2)).toBe(false)
    expect(layout.nodes[1].role).toBe('outcome')
  })

  it('classifies a multi-branch loop hub as decision rather than exit', () => {
    const steps: DiagramWorkflowStep[] = [
      { title: 'Start', detail: 'Begin.', branches: [] },
      { title: 'Middle', detail: 'Work.', branches: [] },
      {
        title: 'Review hub',
        detail: 'Route back to either earlier step.',
        branches: [
          { label: 'Redo start', to: 1 },
          { label: 'Redo middle', to: 2 },
        ],
      },
    ]
    const layout = assertCleanGeometry(steps)
    expect(layout.nodes[2].role).toBe('decision')
  })

  it('handles self-loops, pure cycles, bidirectional edges, and duplicate parallel branches cleanly', () => {
    const steps: DiagramWorkflowStep[] = [
      {
        title: 'Draft',
        detail: 'Write initial copy.',
        branches: [
          { label: 'Revise self', to: 1 },
          { label: 'Send email', to: 2 },
          { label: 'Call office', to: 2 },
        ],
      },
      {
        title: 'Review',
        detail: 'Check clarity.',
        branches: [
          { label: 'Approve', to: 3 },
          { label: 'Back to draft', to: 1 },
        ],
      },
      {
        title: 'Publish',
        detail: 'Go live.',
        branches: [{ label: 'Recheck', to: 1 }],
      },
    ]
    const layout = assertCleanGeometry(steps)

    const selfEdge = layout.edges.find((e) => e.from === 0 && e.to === 0)
    expect(selfEdge?.direction).toBe('self')
    expect(selfEdge?.labelRect).not.toBeNull()

    // Both parallel branches 1->2 stay distinct and non-overlapping.
    const parallel = layout.edges.filter((e) => e.from === 0 && e.to === 1)
    expect(parallel).toHaveLength(2)
    expect(parallel[0].id).not.toBe(parallel[1].id)
  })

  it('respects finite custom positions, avoids collisions for partial custom layouts, and ignores invalid positions', () => {
    const steps: DiagramWorkflowStep[] = [
      {
        title: 'First',
        detail: 'Manual anchor.',
        branches: [{ label: 'Next', to: 2 }],
        position: { x: 400, y: 120 },
      },
      {
        title: 'Second',
        detail: 'Auto placed.',
        branches: [{ label: 'Finish', to: 3 }],
      },
      {
        title: 'Third',
        detail: 'Invalid position falls back.',
        branches: [],
        position: { x: Number.NaN, y: Number.POSITIVE_INFINITY },
      },
    ]
    const layout = computeWorkflowLayout(steps)

    expect(layout.hasCustomPositions).toBe(true)
    expect(layout.nodes[0]).toMatchObject({
      x: 400,
      y: 120,
      customPosition: true,
    })
    expect(layout.nodes[1].customPosition).toBe(false)
    expect(layout.nodes[2].customPosition).toBe(false)
    expect(Number.isFinite(layout.nodes[2].x)).toBe(true)
    expect(Number.isFinite(layout.nodes[2].y)).toBe(true)

    // Auto-placed nodes must not collide with the manually anchored node.
    expect(overlaps(layout.nodes[0], layout.nodes[1])).toBe(false)
    expect(overlaps(layout.nodes[0], layout.nodes[2])).toBe(false)
  })

  it('handles empty, single-step, and out-of-range branch targets safely', () => {
    const empty = computeWorkflowLayout([])
    expect(empty.nodes).toEqual([])
    expect(empty.edges).toEqual([])

    const single = computeWorkflowLayout([
      {
        title: 'Only step',
        detail: '',
        branches: [
          { label: 'Zero', to: 0 },
          { label: 'Missing', to: 99 },
        ],
      },
    ])
    expect(single.nodes).toHaveLength(1)
    expect(single.edges).toHaveLength(0)
  })

  it('produces concise readable excerpts, truncated labels, and bounded fit transforms', () => {
    expect(
      extractExcerpt(
        'Start with a ZIP code or an area on the map. Offer the ten questions below and explain how each helps.',
      ),
    ).toBe('Start with a ZIP code or an area on the map.')

    const truncated = truncateLabel(
      'Permission and host confirmed for Sunday morning visit',
      24,
    )
    expect(truncated.length).toBeLessThanOrEqual(24)
    expect(truncated.endsWith('…')).toBe(true)

    const fitSmall = computeFitTransform(
      { x: 0, y: 0, width: 300, height: 200 },
      1000,
      700,
    )
    expect(fitSmall.scale).toBe(1)

    const fitMobile = computeFitTransform(
      { x: 0, y: 0, width: 1200, height: 1400 },
      360,
      480,
    )
    expect(fitMobile.scale).toBeGreaterThanOrEqual(0.25)
    expect(fitMobile.scale).toBeLessThan(0.5)
    const tall = computeFitTransform(
      { x: 0, y: 0, width: 1200, height: 6400 },
      360,
      480,
    )
    expect(tall.y + 6400 * tall.scale).toBeLessThanOrEqual(480)
    expect(tall.y).toBeGreaterThanOrEqual(0)
  })
})
