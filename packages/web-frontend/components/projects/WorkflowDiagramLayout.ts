import {
  implicitWorkflowSteps,
  type WorkflowStep,
} from '@aico/shared/project-workflow'

interface DiagramPosition {
  x: number
  y: number
}

export type DiagramWorkflowStep = WorkflowStep

export type NodeRole = 'start' | 'main' | 'decision' | 'outcome' | 'exit'

export type EdgeDirection = 'forward' | 'lateral' | 'backward' | 'self'

export interface Point {
  x: number
  y: number
}

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

export interface DiagramNodeLayout {
  index: number
  number: number
  title: string
  excerpt: string
  role: NodeRole
  rank: number
  x: number
  y: number
  width: number
  height: number
  customPosition: boolean
  branchCount: number
  incomingCount: number
}

export interface DiagramEdgeLayout {
  id: string
  from: number
  to: number
  branchIndex: number | null
  label: string
  displayLabel: string
  implicit: boolean
  direction: EdgeDirection
  points: Point[]
  pathD: string
  startPoint: Point
  endPoint: Point
  reconnectHandle: Point
  labelRect: Rect | null
}

export interface WorkflowDiagramLayout {
  nodes: DiagramNodeLayout[]
  edges: DiagramEdgeLayout[]
  bounds: Rect
  hasCustomPositions: boolean
}

const NODE_WIDTH = 236
const COL_GAP = 104
const ROW_GAP = 86
const AUTO_ORIGIN_X = 220
const AUTO_ORIGIN_Y = 72
const CANVAS_PAD = 72
const LANE_STEP = 26
const CORNER_RADIUS = 10
const LABEL_HEIGHT = 22
const LABEL_MAX_CHARS = 24
const LABEL_MAX_WIDTH = 178

interface RawEdge {
  id: string
  from: number
  to: number
  branchIndex: number | null
  label: string
  implicit: boolean
}

type Side = 'top' | 'bottom' | 'left' | 'right'

interface PortBinding {
  edgeIndex: number
  isSource: boolean
  side: Side
  sortKey: number
}

function isFinitePosition(value: unknown): value is DiagramPosition {
  if (!value || typeof value !== 'object') return false
  const pos = value as { x?: unknown; y?: unknown }
  return (
    typeof pos.x === 'number' &&
    typeof pos.y === 'number' &&
    Number.isFinite(pos.x) &&
    Number.isFinite(pos.y)
  )
}

export function extractExcerpt(detail: string): string {
  const cleaned = detail.replace(/\s+/g, ' ').trim()
  if (!cleaned) return ''
  const sentenceMatch = cleaned.match(/^(.{12,84}?[.!?])(?:\s|$)/)
  if (sentenceMatch) return sentenceMatch[1]
  if (cleaned.length <= 78) return cleaned
  const cut = cleaned.slice(0, 75)
  const space = cut.lastIndexOf(' ')
  return `${(space > 40 ? cut.slice(0, space) : cut).trimEnd()}…`
}

export function truncateLabel(
  label: string,
  maxChars = LABEL_MAX_CHARS,
): string {
  const cleaned = label.replace(/\s+/g, ' ').trim()
  if (cleaned.length <= maxChars) return cleaned
  const cut = cleaned.slice(0, maxChars - 1)
  const space = cut.lastIndexOf(' ')
  return `${(space > maxChars * 0.45 ? cut.slice(0, space) : cut).trimEnd()}…`
}

function estimateLines(
  text: string,
  charsPerLine: number,
  maxLines: number,
): number {
  if (!text) return 0
  return Math.min(maxLines, Math.max(1, Math.ceil(text.length / charsPerLine)))
}

function measureNodeHeight(title: string, excerpt: string): number {
  const titleLines = estimateLines(title.trim() || 'Untitled step', 22, 2)
  const excerptLines = estimateLines(excerpt, 31, 2)
  if (excerptLines === 0) return titleLines === 1 ? 58 : 74
  if (titleLines === 1 && excerptLines === 1) return 76
  if (titleLines + excerptLines === 3) return 92
  return 108
}

function extractRawEdges(steps: readonly DiagramWorkflowStep[]): RawEdge[] {
  const count = steps.length
  const edges: RawEdge[] = []

  for (let from = 0; from < count; from++) {
    const branches = steps[from].branches ?? []
    for (let j = 0; j < branches.length; j++) {
      const branch = branches[j]
      if (!Number.isInteger(branch.to) || branch.to < 1 || branch.to > count)
        continue
      const to = branch.to - 1
      edges.push({
        id: `b-${from}-${j}`,
        from,
        to,
        branchIndex: j,
        label: branch.label.trim(),
        implicit: false,
      })
    }
  }

  // Delegate ordinary progression vs independent terminal exits to the shared
  // domain helper so diagram layout and walk-through always agree.
  const implicitFlags = implicitWorkflowSteps(steps)
  for (let i = 0; i < count - 1; i++) {
    if (implicitFlags[i]) {
      edges.push({
        id: `i-${i}-${i + 1}`,
        from: i,
        to: i + 1,
        branchIndex: null,
        label: '',
        implicit: true,
      })
    }
  }

  return edges
}

function assignRanks(count: number, edges: readonly RawEdge[]): number[] {
  if (count === 0) return []
  const adj: number[][] = Array.from({ length: count }, () => [])
  const inDegree = new Array<number>(count).fill(0)

  for (const edge of edges) {
    if (edge.from === edge.to) continue
    adj[edge.from].push(edge.to)
    inDegree[edge.to]++
  }

  // Pass 1: BFS shortest-path depth from natural roots (0-indegree nodes, or step 0).
  const dist = new Array<number>(count).fill(Number.POSITIVE_INFINITY)
  const queue: number[] = []

  const enqueue = (node: number, d: number) => {
    if (dist[node] <= d) return
    dist[node] = d
    queue.push(node)
  }

  for (let i = 0; i < count; i++) {
    if (inDegree[i] === 0) enqueue(i, 0)
  }
  if (queue.length === 0) enqueue(0, 0)

  const drainBfs = () => {
    let head = 0
    while (head < queue.length) {
      const current = queue[head++]
      for (const next of adj[current]) {
        if (dist[next] > dist[current] + 1) {
          dist[next] = dist[current] + 1
          queue.push(next)
        }
      }
    }
  }

  drainBfs()

  // Handle disconnected components gracefully.
  for (let i = 0; i < count; i++) {
    if (!Number.isFinite(dist[i])) {
      enqueue(i, 0)
      drainBfs()
    }
  }

  // Forward-parent sets in the previous BFS layer (used to detect true sibling splits).
  const prevLayerParents: Set<number>[] = Array.from(
    { length: count },
    () => new Set(),
  )

  for (const edge of edges) {
    if (edge.from === edge.to) continue
    if (dist[edge.to] === dist[edge.from] + 1) {
      prevLayerParents[edge.to].add(edge.from)
    }
  }

  const shareCommonParent = (a: number, b: number) => {
    for (const p of prevLayerParents[a]) {
      if (prevLayerParents[b].has(p)) return true
    }
    return false
  }

  // Nodes with no outgoing edge to a later step (outcomes or loop-only exit sinks
  // such as "Pause or withdraw" / "Stop follow-up") belong below every forward step
  // that can branch into them, even when an early step also has a shortcut to them.
  const isExitOrTerminal = new Array<boolean>(count).fill(true)
  for (const edge of edges) {
    if (edge.to > edge.from) isExitOrTerminal[edge.from] = false
  }

  // Pass 2: Enforce hierarchical progression & reconvergence on the acyclic ordering.
  const rank = dist.slice()
  const enforcedEdges: { from: number; to: number }[] = []

  for (const edge of edges) {
    if (edge.from === edge.to) continue
    if (isExitOrTerminal[edge.from]) continue
    if (isExitOrTerminal[edge.to] && edge.from < edge.to) {
      enforcedEdges.push({ from: edge.from, to: edge.to })
      continue
    }
    const du = dist[edge.from]
    const dv = dist[edge.to]
    if (dv < du) continue // Back-edge to an earlier BFS depth.
    if (dv > du) {
      enforcedEdges.push({ from: edge.from, to: edge.to })
      continue
    }
    // Same BFS depth: respect author order when pushing reconvergence / outcomes down,
    // while keeping true sibling branches side-by-side in the same rank.
    if (edge.from < edge.to) {
      const siblingPair =
        shareCommonParent(edge.from, edge.to) &&
        adj[edge.from].length >= 2 &&
        !isExitOrTerminal[edge.to]
      if (!siblingPair) {
        enforcedEdges.push({ from: edge.from, to: edge.to })
      }
    }
  }

  for (let pass = 0; pass < count; pass++) {
    let changed = false
    for (const edge of enforcedEdges) {
      if (rank[edge.to] <= rank[edge.from]) {
        rank[edge.to] = rank[edge.from] + 1
        changed = true
      }
    }
    if (!changed) break
  }

  // Compress any empty rank gaps while preserving strict order.
  const uniqueRanks = [...new Set(rank)].sort((a, b) => a - b)
  const rankMap = new Map(uniqueRanks.map((r, i) => [r, i]))
  return rank.map((r) => rankMap.get(r) ?? 0)
}

function classifyRole(
  index: number,
  steps: readonly DiagramWorkflowStep[],
  edges: readonly RawEdge[],
  ranks: readonly number[],
): NodeRole {
  const outgoing = edges.filter((e) => e.from === index)
  const incoming = edges.filter((e) => e.to === index && e.from !== index)
  const forwardIncoming = incoming.filter((e) => ranks[e.from] < ranks[index])
  const forwardOrLateralOutgoing = outgoing.filter(
    (e) => e.to !== index && ranks[e.to] >= ranks[index],
  )

  if (outgoing.length === 0 && (index > 0 || steps.length === 1)) {
    return steps.length === 1 ? 'start' : 'outcome'
  }
  if (index === 0 || (forwardIncoming.length === 0 && outgoing.length > 0)) {
    return 'start'
  }
  // Multi-branch hubs stay "decision" even when all branches return to earlier steps;
  // reserve "exit" for 0-1 branch pause/withdraw/reset nodes.
  if ((steps[index].branches ?? []).length >= 2) {
    return 'decision'
  }
  if (forwardOrLateralOutgoing.length === 0) {
    return 'exit'
  }
  return 'main'
}

function orderRanks(
  count: number,
  ranks: readonly number[],
  edges: readonly RawEdge[],
  roles: readonly NodeRole[],
): number[][] {
  const maxRank = ranks.reduce((m, r) => Math.max(m, r), 0)
  const layers: number[][] = Array.from({ length: maxRank + 1 }, () => [])
  for (let i = 0; i < count; i++) {
    layers[ranks[i]].push(i)
  }

  const parents: number[][] = Array.from({ length: count }, () => [])
  const children: number[][] = Array.from({ length: count }, () => [])
  const backTargets: number[][] = Array.from({ length: count }, () => [])

  for (const edge of edges) {
    if (edge.from === edge.to) continue
    if (ranks[edge.to] > ranks[edge.from]) {
      parents[edge.to].push(edge.from)
      children[edge.from].push(edge.to)
    } else if (ranks[edge.to] < ranks[edge.from]) {
      backTargets[edge.from].push(edge.to)
    }
  }

  const positionOf = () => {
    const pos = new Array<number>(count).fill(0)
    for (const layer of layers) {
      const mid = (layer.length - 1) / 2
      layer.forEach((node, idx) => {
        pos[node] = idx - mid
      })
    }
    return pos
  }

  const sortLayer = (layerIdx: number, neighbors: readonly number[][]) => {
    const layer = layers[layerIdx]
    if (layer.length <= 1) return
    const pos = positionOf()
    const score = (node: number) => {
      const list = neighbors[node]
      let base =
        list.length > 0
          ? list.reduce((s, n) => s + pos[n], 0) / list.length
          : pos[node]
      // Gently bias exit nodes right and loop-back refinement nodes left when scores are close.
      if (roles[node] === 'exit') base += 0.75
      else if (
        backTargets[node].length > 0 &&
        children[node].length <= 1 &&
        roles[node] !== 'start'
      ) {
        base -= 0.35
      }
      return base
    }
    layer.sort((a, b) => {
      const diff = score(a) - score(b)
      return Math.abs(diff) > 0.01 ? diff : a - b
    })
  }

  for (let sweep = 0; sweep < 4; sweep++) {
    for (let r = 1; r < layers.length; r++) sortLayer(r, parents)
    for (let r = layers.length - 2; r >= 0; r--) sortLayer(r, children)
  }

  // Final tidy pass: in any 2+ node layer, keep exit nodes on the rightmost edge
  // and nodes whose forward edges mostly feed the center/left balanced naturally.
  for (const layer of layers) {
    if (layer.length <= 1) continue
    const exits = layer.filter((n) => roles[n] === 'exit')
    if (exits.length > 0 && exits.length < layer.length) {
      const others = layer.filter((n) => roles[n] !== 'exit')
      layer.splice(0, layer.length, ...others, ...exits)
    }
  }

  return layers
}

function assignAutoCoordinates(
  count: number,
  layers: readonly number[][],
  heights: readonly number[],
  edges: readonly RawEdge[],
  ranks: readonly number[],
): DiagramPosition[] {
  const positions: DiagramPosition[] = Array.from({ length: count }, () => ({
    x: 0,
    y: 0,
  }))
  const pitchX = NODE_WIDTH + COL_GAP

  // Initial symmetric row placement centered around x = 0.
  let currentY = AUTO_ORIGIN_Y
  for (let r = 0; r < layers.length; r++) {
    const layer = layers[r]
    if (layer.length === 0) continue
    const rowWidth = layer.length * NODE_WIDTH + (layer.length - 1) * COL_GAP
    const startX = -rowWidth / 2
    let rowHeight = 0
    for (let c = 0; c < layer.length; c++) {
      const node = layer[c]
      positions[node] = {
        x: startX + c * pitchX,
        y: currentY,
      }
      rowHeight = Math.max(rowHeight, heights[node])
    }
    currentY += rowHeight + ROW_GAP
  }

  // Column-preserving alignment pass for single-node ranks:
  // - A step continuing directly from a single parent (e.g. a branch lane) stays
  //   aligned under that parent so sibling vertical corridors remain open.
  // - A reconvergence step with multiple forward parents centers between them.
  const forwardParents: number[][] = Array.from({ length: count }, () => [])
  for (const edge of edges) {
    if (ranks[edge.to] > ranks[edge.from]) {
      forwardParents[edge.to].push(edge.from)
    }
  }

  for (let r = 1; r < layers.length; r++) {
    const layer = layers[r]
    if (layer.length !== 1) continue
    const node = layer[0]
    const parents = forwardParents[node]
    if (parents.length === 1) {
      positions[node].x = positions[parents[0]].x
    } else if (parents.length > 1) {
      const avgX =
        parents.reduce((s, p) => s + positions[p].x, 0) / parents.length
      positions[node].x = Math.round(avgX)
    }
  }

  // Normalize so the leftmost auto node starts at AUTO_ORIGIN_X.
  const minX = positions.reduce(
    (m, p) => Math.min(m, p.x),
    Number.POSITIVE_INFINITY,
  )
  const shiftX = Number.isFinite(minX) ? AUTO_ORIGIN_X - minX : 0
  return positions.map((p) => ({
    x: Math.round(p.x + shiftX),
    y: Math.round(p.y),
  }))
}

function rectsOverlap(a: Rect, b: Rect, margin = 0): boolean {
  return (
    a.x - margin < b.x + b.width &&
    a.x + a.width + margin > b.x &&
    a.y - margin < b.y + b.height &&
    a.y + a.height + margin > b.y
  )
}

function overlapArea(a: Rect, b: Rect, margin = 0): number {
  const ox =
    Math.min(a.x + a.width + margin, b.x + b.width) -
    Math.max(a.x - margin, b.x)
  const oy =
    Math.min(a.y + a.height + margin, b.y + b.height) -
    Math.max(a.y - margin, b.y)
  return ox > 0 && oy > 0 ? ox * oy : 0
}

function resolvePartialCustomCollisions(nodes: DiagramNodeLayout[]): void {
  const fixed = nodes.filter((n) => n.customPosition)
  if (fixed.length === 0 || fixed.length === nodes.length) return

  const placed: Rect[] = fixed.map((n) => ({
    x: n.x,
    y: n.y,
    width: n.width,
    height: n.height,
  }))

  for (const node of nodes) {
    if (node.customPosition) continue
    let candidate: Rect = {
      x: node.x,
      y: node.y,
      width: node.width,
      height: node.height,
    }
    let guard = 0
    while (placed.some((p) => rectsOverlap(candidate, p, 20)) && guard < 40) {
      candidate = { ...candidate, y: candidate.y + node.height + 36 }
      guard++
    }
    node.x = Math.round(candidate.x)
    node.y = Math.round(candidate.y)
    placed.push(candidate)
  }
}

function segmentIntersectsRect(
  a: Point,
  b: Point,
  rect: Rect,
  pad = 10,
): boolean {
  const minX = rect.x - pad
  const maxX = rect.x + rect.width + pad
  const minY = rect.y - pad
  const maxY = rect.y + rect.height + pad

  if (Math.abs(a.x - b.x) < 0.5) {
    const x = a.x
    if (x < minX || x > maxX) return false
    const y0 = Math.min(a.y, b.y)
    const y1 = Math.max(a.y, b.y)
    return y1 > minY && y0 < maxY
  }
  if (Math.abs(a.y - b.y) < 0.5) {
    const y = a.y
    if (y < minY || y > maxY) return false
    const x0 = Math.min(a.x, b.x)
    const x1 = Math.max(a.x, b.x)
    return x1 > minX && x0 < maxX
  }
  // General bounding-box overlap check for diagonal fallback segments.
  const sx0 = Math.min(a.x, b.x)
  const sx1 = Math.max(a.x, b.x)
  const sy0 = Math.min(a.y, b.y)
  const sy1 = Math.max(a.y, b.y)
  return sx1 > minX && sx0 < maxX && sy1 > minY && sy0 < maxY
}

function polylineHitsAnyNode(
  points: readonly Point[],
  nodes: readonly DiagramNodeLayout[],
  excludeA: number,
  excludeB: number,
  pad = 10,
): boolean {
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i]
    const b = points[i + 1]
    for (const node of nodes) {
      if (node.index === excludeA || node.index === excludeB) continue
      if (segmentIntersectsRect(a, b, node, pad)) return true
    }
  }
  return false
}

function simplifyPoints(raw: readonly Point[]): Point[] {
  const deduped: Point[] = []
  for (const pt of raw) {
    const prev = deduped[deduped.length - 1]
    if (!prev || Math.hypot(pt.x - prev.x, pt.y - prev.y) > 0.5) {
      deduped.push({
        x: Math.round(pt.x * 10) / 10,
        y: Math.round(pt.y * 10) / 10,
      })
    }
  }
  if (deduped.length <= 2) return deduped
  const simplified: Point[] = [deduped[0]]
  for (let i = 1; i < deduped.length - 1; i++) {
    const a = simplified[simplified.length - 1]
    const b = deduped[i]
    const c = deduped[i + 1]
    const collinearX = Math.abs(a.x - b.x) < 0.5 && Math.abs(b.x - c.x) < 0.5
    const collinearY = Math.abs(a.y - b.y) < 0.5 && Math.abs(b.y - c.y) < 0.5
    if (!collinearX && !collinearY) simplified.push(b)
  }
  simplified.push(deduped[deduped.length - 1])
  return simplified
}

function pointsToRoundedPath(
  rawPoints: readonly Point[],
  radius = CORNER_RADIUS,
): string {
  const pts = simplifyPoints(rawPoints)
  if (pts.length === 0) return ''
  if (pts.length === 1) return `M ${pts[0].x} ${pts[0].y}`
  let d = `M ${pts[0].x} ${pts[0].y}`
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1]
    const curr = pts[i]
    const next = pts[i + 1]
    const dx1 = curr.x - prev.x
    const dy1 = curr.y - prev.y
    const len1 = Math.hypot(dx1, dy1)
    const dx2 = next.x - curr.x
    const dy2 = next.y - curr.y
    const len2 = Math.hypot(dx2, dy2)
    const r = Math.min(radius, len1 / 2, len2 / 2)
    if (r < 0.5) {
      d += ` L ${curr.x} ${curr.y}`
      continue
    }
    const p1x = curr.x - (dx1 / len1) * r
    const p1y = curr.y - (dy1 / len1) * r
    const p2x = curr.x + (dx2 / len2) * r
    const p2y = curr.y + (dy2 / len2) * r
    d += ` L ${Math.round(p1x * 10) / 10} ${Math.round(p1y * 10) / 10}`
    d += ` Q ${curr.x} ${curr.y} ${Math.round(p2x * 10) / 10} ${Math.round(p2y * 10) / 10}`
  }
  const last = pts[pts.length - 1]
  d += ` L ${last.x} ${last.y}`
  return d
}

function pointBackFromEnd(points: readonly Point[], distance: number): Point {
  if (points.length < 2) return points[0] ?? { x: 0, y: 0 }
  let remaining = distance
  for (let i = points.length - 1; i > 0; i--) {
    const b = points[i]
    const a = points[i - 1]
    const len = Math.hypot(b.x - a.x, b.y - a.y)
    if (len >= remaining && len > 0) {
      const ratio = remaining / len
      return {
        x: Math.round((b.x - (b.x - a.x) * ratio) * 10) / 10,
        y: Math.round((b.y - (b.y - a.y) * ratio) * 10) / 10,
      }
    }
    remaining -= len
  }
  return points[0]
}

function samplePointAtRatio(points: readonly Point[], ratio: number): Point {
  if (points.length === 0) return { x: 0, y: 0 }
  if (points.length === 1) return points[0]
  let total = 0
  const lengths: number[] = []
  for (let i = 0; i < points.length - 1; i++) {
    const len = Math.hypot(
      points[i + 1].x - points[i].x,
      points[i + 1].y - points[i].y,
    )
    lengths.push(len)
    total += len
  }
  if (total === 0) return points[0]
  let target = Math.max(0, Math.min(1, ratio)) * total
  for (let i = 0; i < lengths.length; i++) {
    if (target <= lengths[i] || i === lengths.length - 1) {
      const t = lengths[i] > 0 ? target / lengths[i] : 0
      return {
        x: points[i].x + (points[i + 1].x - points[i].x) * t,
        y: points[i].y + (points[i + 1].y - points[i].y) * t,
      }
    }
    target -= lengths[i]
  }
  return points[points.length - 1]
}

function estimateLabelWidth(displayLabel: string): number {
  return Math.min(
    LABEL_MAX_WIDTH,
    Math.max(42, Math.ceil(displayLabel.length * 6.5) + 18),
  )
}

function classifyDirection(
  from: DiagramNodeLayout,
  to: DiagramNodeLayout,
): EdgeDirection {
  if (from.index === to.index) return 'self'
  const fromCy = from.y + from.height / 2
  const toCy = to.y + to.height / 2
  if (Math.abs(toCy - fromCy) <= Math.max(from.height, to.height) * 0.45) {
    return 'lateral'
  }
  return toCy > fromCy ? 'forward' : 'backward'
}

interface RoutePlan {
  raw: RawEdge
  direction: EdgeDirection
  startSide: Side
  endSide: Side
  mode:
    | 'direct'
    | 'right-rail'
    | 'left-rail'
    | 'lateral-direct'
    | 'lateral-arch'
    | 'self'
  lane: number
  span: number
  exitViaGap: boolean
  enterViaGap: boolean
  directBendY?: number
}

function horizontalBlocked(
  fromX: number,
  toX: number,
  y: number,
  nodes: readonly DiagramNodeLayout[],
  excludeA: number,
  excludeB: number,
): boolean {
  return polylineHitsAnyNode(
    [
      { x: fromX, y },
      { x: toX, y },
    ],
    nodes,
    excludeA,
    excludeB,
    6,
  )
}

function routeEdges(
  nodes: readonly DiagramNodeLayout[],
  rawEdges: readonly RawEdge[],
): DiagramEdgeLayout[] {
  if (rawEdges.length === 0) return []

  const minNodeX = nodes.reduce(
    (m, n) => Math.min(m, n.x),
    Number.POSITIVE_INFINITY,
  )
  const maxNodeRight = nodes.reduce(
    (m, n) => Math.max(m, n.x + n.width),
    Number.NEGATIVE_INFINITY,
  )

  // Step 1: Decide routing mode and attachment sides for every edge.
  const plans: RoutePlan[] = rawEdges.map((raw) => {
    const from = nodes[raw.from]
    const to = nodes[raw.to]
    const direction = classifyDirection(from, to)
    const span = Math.abs(to.y - from.y) + Math.abs(to.x - from.x) * 0.25

    if (direction === 'self') {
      return {
        raw,
        direction,
        startSide: 'right',
        endSide: 'right',
        mode: 'self',
        lane: 0,
        span: 0,
        exitViaGap: false,
        enterViaGap: false,
      }
    }

    if (direction === 'backward') {
      const fromMidY = from.y + from.height / 2
      const toMidY = to.y + to.height / 2
      const leftExitBlocked = horizontalBlocked(
        from.x,
        minNodeX - 40,
        fromMidY,
        nodes,
        from.index,
        to.index,
      )
      const leftEnterBlocked = horizontalBlocked(
        minNodeX - 40,
        to.x,
        toMidY,
        nodes,
        from.index,
        to.index,
      )
      const rightExitBlocked = horizontalBlocked(
        from.x + from.width,
        maxNodeRight + 40,
        fromMidY,
        nodes,
        from.index,
        to.index,
      )
      const rightEnterBlocked = horizontalBlocked(
        maxNodeRight + 40,
        to.x + to.width,
        toMidY,
        nodes,
        from.index,
        to.index,
      )
      const leftCost = (leftExitBlocked ? 2 : 0) + (leftEnterBlocked ? 2 : 0)
      const rightCost = (rightExitBlocked ? 2 : 0) + (rightEnterBlocked ? 2 : 0)
      // Prefer left gutter for return loops (matching Nate's flowcharts), unless
      // the right gutter avoids crossing sibling cards cleanly.
      const useRight = rightCost < leftCost
      const exitViaGap = useRight ? rightExitBlocked : leftExitBlocked
      const enterViaGap = useRight ? rightEnterBlocked : leftEnterBlocked
      return {
        raw,
        direction,
        startSide: exitViaGap ? 'top' : useRight ? 'right' : 'left',
        endSide: enterViaGap ? 'bottom' : useRight ? 'right' : 'left',
        mode: useRight ? 'right-rail' : 'left-rail',
        lane: 0,
        span,
        exitViaGap,
        enterViaGap,
      }
    }

    if (direction === 'lateral') {
      const goRight = to.x > from.x
      const startX = goRight ? from.x + from.width : from.x
      const endX = goRight ? to.x : to.x + to.width
      const midY = (from.y + from.height / 2 + to.y + to.height / 2) / 2
      const blocked = polylineHitsAnyNode(
        [
          { x: startX, y: midY },
          { x: endX, y: midY },
        ],
        nodes,
        from.index,
        to.index,
        8,
      )
      if (!blocked) {
        return {
          raw,
          direction,
          startSide: goRight ? 'right' : 'left',
          endSide: goRight ? 'left' : 'right',
          mode: 'lateral-direct',
          lane: 0,
          span,
          exitViaGap: false,
          enterViaGap: false,
        }
      }
      return {
        raw,
        direction,
        startSide: 'bottom',
        endSide: 'bottom',
        mode: 'lateral-arch',
        lane: 0,
        span,
        exitViaGap: false,
        enterViaGap: false,
      }
    }

    // Forward edge: check whether a clean bottom->top Z-elbow avoids all intermediate cards
    // (trying centered bend first, then clear gap near target or source for 2-rank drops).
    const fromCx = from.x + from.width / 2
    const toCx = to.x + to.width / 2
    const startY = from.y + from.height
    const endY = to.y
    let directBendY: number | undefined
    if (endY - startY >= 24) {
      const bendCandidates = [
        (startY + endY) / 2,
        endY - 34,
        startY + 34,
      ].filter((y) => y > startY + 14 && y < endY - 14)
      for (const bendY of bendCandidates) {
        const clear = !polylineHitsAnyNode(
          [
            { x: fromCx, y: startY },
            { x: fromCx, y: bendY },
            { x: toCx, y: bendY },
            { x: toCx, y: endY },
          ],
          nodes,
          from.index,
          to.index,
          10,
        )
        if (clear) {
          directBendY = bendY
          break
        }
      }
    }

    if (directBendY !== undefined) {
      return {
        raw,
        direction,
        startSide: 'bottom',
        endSide: 'top',
        mode: 'direct',
        lane: 0,
        span,
        exitViaGap: false,
        enterViaGap: false,
        directBendY,
      }
    }

    // Forward skip / multi-rank exit rail: prefer right rail, switching to left
    // only if the left side avoids sibling card crossings cleanly.
    const fromMidY = from.y + from.height / 2
    const toMidY = to.y + to.height / 2
    const rightExitBlocked = horizontalBlocked(
      from.x + from.width,
      maxNodeRight + 40,
      fromMidY,
      nodes,
      from.index,
      to.index,
    )
    const rightEnterBlocked = horizontalBlocked(
      maxNodeRight + 40,
      to.x + to.width,
      toMidY,
      nodes,
      from.index,
      to.index,
    )
    const leftExitBlocked = horizontalBlocked(
      from.x,
      minNodeX - 40,
      fromMidY,
      nodes,
      from.index,
      to.index,
    )
    const leftEnterBlocked = horizontalBlocked(
      minNodeX - 40,
      to.x,
      toMidY,
      nodes,
      from.index,
      to.index,
    )
    const rightCost = (rightExitBlocked ? 2 : 0) + (rightEnterBlocked ? 2 : 0)
    const leftCost = (leftExitBlocked ? 2 : 0) + (leftEnterBlocked ? 2 : 0)
    const useLeft = leftCost < rightCost
    const exitViaGap = useLeft ? leftExitBlocked : rightExitBlocked
    const enterViaGap = useLeft ? leftEnterBlocked : rightEnterBlocked

    return {
      raw,
      direction,
      startSide: exitViaGap ? 'bottom' : useLeft ? 'left' : 'right',
      endSide: enterViaGap ? 'top' : useLeft ? 'left' : 'right',
      mode: useLeft ? 'left-rail' : 'right-rail',
      lane: 0,
      span,
      exitViaGap,
      enterViaGap,
    }
  })

  // Step 2: Assign non-overlapping lanes for left-rail, right-rail, and lateral-arch edges.
  // Shorter spans stay closer to the diagram; longer spans wrap cleanly outside.
  const assignLanes = (mode: RoutePlan['mode']) => {
    const group = plans
      .map((plan, index) => ({ plan, index }))
      .filter((item) => item.plan.mode === mode)
      .sort(
        (a, b) =>
          a.plan.span - b.plan.span || a.plan.raw.from - b.plan.raw.from,
      )

    // Interval packing on the vertical span so non-overlapping rails can share inner lanes!
    const laneIntervals: { min: number; max: number }[][] = []
    for (const { plan } of group) {
      const from = nodes[plan.raw.from]
      const to = nodes[plan.raw.to]
      const min =
        mode === 'lateral-arch'
          ? Math.min(from.x, to.x)
          : Math.min(from.y, to.y)
      const max =
        mode === 'lateral-arch'
          ? Math.max(from.x + from.width, to.x + to.width)
          : Math.max(from.y + from.height, to.y + to.height)

      let chosen = -1
      for (let l = 0; l < laneIntervals.length; l++) {
        const collides = laneIntervals[l].some(
          (iv) => min - 22 < iv.max && max + 22 > iv.min,
        )
        if (!collides) {
          chosen = l
          break
        }
      }
      if (chosen === -1) {
        chosen = laneIntervals.length
        laneIntervals.push([])
      }
      laneIntervals[chosen].push({ min, max })
      plan.lane = chosen
    }
  }

  assignLanes('left-rail')
  assignLanes('right-rail')
  assignLanes('lateral-arch')

  // Step 3: Distribute ports evenly on each side of each node to prevent overlapping stubs.
  const portBuckets = new Map<string, PortBinding[]>()
  const addPort = (nodeIdx: number, binding: PortBinding) => {
    const key = `${nodeIdx}:${binding.side}`
    const list = portBuckets.get(key)
    if (list) list.push(binding)
    else portBuckets.set(key, [binding])
  }

  plans.forEach((plan, edgeIndex) => {
    const from = nodes[plan.raw.from]
    const to = nodes[plan.raw.to]
    if (plan.mode === 'self') {
      addPort(from.index, {
        edgeIndex,
        isSource: true,
        side: 'right',
        sortKey: from.y + 1000,
      })
      addPort(to.index, {
        edgeIndex,
        isSource: false,
        side: 'right',
        sortKey: from.y - 1000,
      })
      return
    }
    const startSort =
      plan.startSide === 'top' || plan.startSide === 'bottom'
        ? to.x + to.width / 2
        : to.y + to.height / 2 + plan.lane * 0.01
    const endSort =
      plan.endSide === 'top' || plan.endSide === 'bottom'
        ? from.x + from.width / 2
        : from.y + from.height / 2 + plan.lane * 0.01
    addPort(from.index, {
      edgeIndex,
      isSource: true,
      side: plan.startSide,
      sortKey: startSort,
    })
    addPort(to.index, {
      edgeIndex,
      isSource: false,
      side: plan.endSide,
      sortKey: endSort,
    })
  })

  const startPoints: Point[] = new Array(plans.length)
  const endPoints: Point[] = new Array(plans.length)

  for (const [key, list] of portBuckets) {
    const [nodeStr, side] = key.split(':') as [string, Side]
    const node = nodes[Number(nodeStr)]
    list.sort((a, b) => a.sortKey - b.sortKey || a.edgeIndex - b.edgeIndex)
    const count = list.length
    list.forEach((binding, idx) => {
      const t = count === 1 ? 0.5 : 0.18 + (0.64 * idx) / (count - 1)
      let pt: Point
      if (side === 'top') pt = { x: node.x + node.width * t, y: node.y }
      else if (side === 'bottom')
        pt = { x: node.x + node.width * t, y: node.y + node.height }
      else if (side === 'left') pt = { x: node.x, y: node.y + node.height * t }
      else pt = { x: node.x + node.width, y: node.y + node.height * t }
      pt = { x: Math.round(pt.x * 10) / 10, y: Math.round(pt.y * 10) / 10 }
      if (binding.isSource) startPoints[binding.edgeIndex] = pt
      else endPoints[binding.edgeIndex] = pt
    })
  }

  // Step 4: Build clean orthogonal polylines for each edge.
  // Stagger horizontal bus offsets for direct forward edges sharing the same row band.
  const directBands = new Map<string, number[]>()
  plans.forEach((plan, idx) => {
    if (plan.mode !== 'direct') return
    const key = `${Math.round(startPoints[idx].y / 20)}:${Math.round(endPoints[idx].y / 20)}`
    const arr = directBands.get(key)
    if (arr) arr.push(idx)
    else directBands.set(key, [idx])
  })

  const directBusOffset = new Array<number>(plans.length).fill(0)
  for (const indices of directBands.values()) {
    if (indices.length <= 1) continue
    indices.sort((a, b) => {
      const spanA = Math.abs(endPoints[a].x - startPoints[a].x)
      const spanB = Math.abs(endPoints[b].x - startPoints[b].x)
      return spanA - spanB
    })
    const mid = (indices.length - 1) / 2
    indices.forEach((edgeIdx, order) => {
      directBusOffset[edgeIdx] = (order - mid) * 12
    })
  }

  const edges: DiagramEdgeLayout[] = plans.map((plan, idx) => {
    const start = startPoints[idx]
    const end = endPoints[idx]
    const from = nodes[plan.raw.from]
    const to = nodes[plan.raw.to]
    let points: Point[]

    if (plan.mode === 'self') {
      const loopX = from.x + from.width + 42
      const yTop = from.y + from.height * 0.28
      const yBot = from.y + from.height * 0.72
      points = [
        { x: from.x + from.width, y: yBot },
        { x: loopX, y: yBot },
        { x: loopX, y: yTop },
        { x: from.x + from.width, y: yTop },
      ]
    } else if (plan.mode === 'direct') {
      if (Math.abs(start.x - end.x) < 4) {
        points = [start, { x: start.x, y: end.y }]
      } else {
        const baseBendY = plan.directBendY ?? (start.y + end.y) / 2
        const rawMidY = baseBendY + directBusOffset[idx]
        const clampedMidY = Math.max(
          start.y + 18,
          Math.min(end.y - 18, rawMidY),
        )
        points = [
          start,
          { x: start.x, y: clampedMidY },
          { x: end.x, y: clampedMidY },
          end,
        ]
      }
    } else if (plan.mode === 'lateral-direct') {
      if (Math.abs(start.y - end.y) < 3) {
        points = [start, { x: end.x, y: start.y }]
      } else {
        const midX = (start.x + end.x) / 2
        points = [start, { x: midX, y: start.y }, { x: midX, y: end.y }, end]
      }
    } else if (plan.mode === 'lateral-arch') {
      const archY =
        Math.max(from.y + from.height, to.y + to.height) + 26 + plan.lane * 20
      points = [start, { x: start.x, y: archY }, { x: end.x, y: archY }, end]
    } else if (plan.mode === 'left-rail' || plan.mode === 'right-rail') {
      const railX =
        plan.mode === 'left-rail'
          ? minNodeX - 48 - plan.lane * LANE_STEP
          : maxNodeRight + 48 + plan.lane * LANE_STEP
      const gapOffset = 22 + (plan.lane % 3) * 10
      const exitY = plan.exitViaGap
        ? plan.startSide === 'top'
          ? start.y - gapOffset
          : start.y + gapOffset
        : start.y
      const enterY = plan.enterViaGap
        ? plan.endSide === 'bottom'
          ? end.y + gapOffset
          : end.y - gapOffset
        : end.y
      points = [start]
      if (plan.exitViaGap) points.push({ x: start.x, y: exitY })
      points.push({ x: railX, y: exitY })
      points.push({ x: railX, y: enterY })
      if (plan.enterViaGap) points.push({ x: end.x, y: enterY })
      points.push(end)
    } else {
      points = [start, end]
    }

    const clean = simplifyPoints(points)
    const displayLabel = plan.raw.label ? truncateLabel(plan.raw.label) : ''
    return {
      id: plan.raw.id,
      from: plan.raw.from,
      to: plan.raw.to,
      branchIndex: plan.raw.branchIndex,
      label: plan.raw.label,
      displayLabel,
      implicit: plan.raw.implicit,
      direction: plan.direction,
      points: clean,
      pathD: pointsToRoundedPath(clean, CORNER_RADIUS),
      startPoint: clean[0],
      endPoint: clean[clean.length - 1],
      reconnectHandle: pointBackFromEnd(clean, 14),
      labelRect: null,
    }
  })

  // Step 5: Place edge labels with 2D collision avoidance against nodes and other labels.
  placeEdgeLabels(nodes, edges)

  return edges
}

function placeEdgeLabels(
  nodes: readonly DiagramNodeLayout[],
  edges: DiagramEdgeLayout[],
): void {
  const nodeRects: Rect[] = nodes.map((n) => ({
    x: n.x,
    y: n.y,
    width: n.width,
    height: n.height,
  }))
  const placedLabels: Rect[] = []

  // Place short/tight direct & lateral edges first; long outer rail edges have more open space.
  const order = edges
    .map((edge, idx) => {
      let totalLen = 0
      for (let i = 0; i < edge.points.length - 1; i++) {
        totalLen += Math.hypot(
          edge.points[i + 1].x - edge.points[i].x,
          edge.points[i + 1].y - edge.points[i].y,
        )
      }
      const priority =
        edge.direction === 'lateral'
          ? 0
          : edge.direction === 'self'
            ? 1
            : edge.direction === 'forward'
              ? 2
              : 3
      return { idx, priority, totalLen }
    })
    .sort((a, b) => a.priority - b.priority || a.totalLen - b.totalLen)

  for (const { idx } of order) {
    const edge = edges[idx]
    if (!edge.displayLabel) continue

    const width = estimateLabelWidth(edge.displayLabel)
    const height = LABEL_HEIGHT
    const candidates: { rect: Rect; penalty: number }[] = []

    const pushCandidate = (cx: number, cy: number, penalty: number) => {
      candidates.push({
        rect: {
          x: Math.round(cx - width / 2),
          y: Math.round(cy - height / 2),
          width,
          height,
        },
        penalty,
      })
    }

    if (edge.direction === 'self') {
      const rightX = Math.max(...edge.points.map((p) => p.x))
      const midY =
        (edge.points[0].y + edge.points[edge.points.length - 1].y) / 2
      pushCandidate(rightX + width / 2 + 8, midY, 0)
      pushCandidate(rightX + width / 2 + 8, midY - 24, 15)
      pushCandidate(rightX + width / 2 + 8, midY + 24, 15)
    } else {
      // Sample generously directly along the edge polyline first so labels stay anchored
      // closely to their own wire before resorting to tight perpendicular nudges.
      const ratios =
        edge.direction === 'backward'
          ? [0.14, 0.22, 0.3, 0.38, 0.46, 0.54, 0.62, 0.72, 0.82, 0.08, 0.9]
          : edge.direction === 'lateral'
            ? [0.5, 0.38, 0.62, 0.28, 0.72]
            : [0.46, 0.34, 0.58, 0.24, 0.68, 0.16, 0.78, 0.86]

      for (let rIdx = 0; rIdx < ratios.length; rIdx++) {
        const pt = samplePointAtRatio(edge.points, ratios[rIdx])
        pushCandidate(pt.x, pt.y, rIdx * 3)
        // Tight perpendicular / longitudinal nudges so pills stay visually attached to their wire.
        for (const dy of [-18, 18, -32, 32]) {
          pushCandidate(pt.x, pt.y + dy, rIdx * 3 + Math.abs(dy) * 0.45)
        }
        for (const dx of [-24, 24, -44, 44]) {
          pushCandidate(pt.x + dx, pt.y, rIdx * 3 + Math.abs(dx) * 0.45)
        }
      }

      // For lateral edges whose label is wider than the horizontal gap between cards,
      // offer crisp row-gap anchors centered just above or below the connector.
      if (edge.direction === 'lateral') {
        const fromNode = nodes[edge.from]
        const toNode = nodes[edge.to]
        const midX = (edge.startPoint.x + edge.endPoint.x) / 2
        const aboveY = Math.min(fromNode.y, toNode.y) - height / 2 - 12
        const belowY =
          Math.max(fromNode.y + fromNode.height, toNode.y + toNode.height) +
          height / 2 +
          12
        for (const dx of [0, -24, 24, -44, 44]) {
          pushCandidate(midX + dx, aboveY, 6 + Math.abs(dx) * 0.3)
          pushCandidate(midX + dx, belowY, 8 + Math.abs(dx) * 0.3)
          pushCandidate(midX + dx, aboveY - 24, 20 + Math.abs(dx) * 0.3)
          pushCandidate(midX + dx, belowY + 24, 22 + Math.abs(dx) * 0.3)
        }
      }

      // For outer rail edges, offer immediate adjacent outside-the-rail slots (no detached drift)
      // when on-wire positions are occupied.
      if (edge.points.length >= 4) {
        let bestSegIdx = 1
        let bestSegLen = 0
        for (let i = 0; i < edge.points.length - 1; i++) {
          const a = edge.points[i]
          const b = edge.points[i + 1]
          if (Math.abs(a.x - b.x) < 0.5) {
            const len = Math.abs(b.y - a.y)
            if (len > bestSegLen) {
              bestSegLen = len
              bestSegIdx = i
            }
          }
        }
        const railX = edge.points[bestSegIdx].x
        const y0 = edge.points[bestSegIdx].y
        const y1 = edge.points[bestSegIdx + 1].y
        const isLeft = railX < nodes[edge.from].x
        const sideOffset = isLeft ? -(width / 2 + 8) : width / 2 + 8
        for (const t of [0.12, 0.24, 0.36, 0.48, 0.6, 0.72, 0.84, 0.92]) {
          const y = y0 + (y1 - y0) * t
          pushCandidate(railX + sideOffset, y, 22 + Math.abs(t - 0.25) * 16)
        }
      }
    }

    let bestRect = candidates[0].rect
    let bestScore = Number.POSITIVE_INFINITY

    for (const candidate of candidates) {
      let score = candidate.penalty
      for (const nr of nodeRects) {
        const area = overlapArea(candidate.rect, nr, 6)
        if (area > 0) score += 100_000 + area * 10
      }
      for (const lr of placedLabels) {
        const area = overlapArea(candidate.rect, lr, 4)
        if (area > 0) score += 50_000 + area * 10
      }
      if (score < bestScore) {
        bestScore = score
        bestRect = candidate.rect
        if (score < 3) break
      }
    }

    edge.labelRect = bestRect
    placedLabels.push(bestRect)
  }
}

export function computeWorkflowLayout(
  steps: readonly DiagramWorkflowStep[],
): WorkflowDiagramLayout {
  if (steps.length === 0) {
    return {
      nodes: [],
      edges: [],
      bounds: { x: 0, y: 0, width: 480, height: 320 },
      hasCustomPositions: false,
    }
  }

  const rawEdges = extractRawEdges(steps)
  const ranks = assignRanks(steps.length, rawEdges)
  const roles = steps.map((_, idx) => classifyRole(idx, steps, rawEdges, ranks))
  const excerpts = steps.map((step) => extractExcerpt(step.detail))
  const heights = steps.map((step, idx) =>
    measureNodeHeight(step.title, excerpts[idx]),
  )
  const layers = orderRanks(steps.length, ranks, rawEdges, roles)
  const autoPositions = assignAutoCoordinates(
    steps.length,
    layers,
    heights,
    rawEdges,
    ranks,
  )

  const incomingCounts = new Array<number>(steps.length).fill(0)
  for (const edge of rawEdges) {
    if (edge.from !== edge.to) incomingCounts[edge.to]++
  }

  let hasCustomPositions = false
  const nodes: DiagramNodeLayout[] = steps.map((step, index) => {
    const custom = isFinitePosition(step.position)
    if (custom) hasCustomPositions = true
    const pos = custom && step.position ? step.position : autoPositions[index]
    return {
      index,
      number: index + 1,
      title: step.title.trim() || `Step ${index + 1}`,
      excerpt: excerpts[index],
      role: roles[index],
      rank: ranks[index],
      x: Math.round(pos.x),
      y: Math.round(pos.y),
      width: NODE_WIDTH,
      height: heights[index],
      customPosition: custom,
      branchCount: (step.branches ?? []).length,
      incomingCount: incomingCounts[index],
    }
  })

  resolvePartialCustomCollisions(nodes)

  const edges = routeEdges(nodes, rawEdges)

  // Compute tight overall bounding box including nodes, edge rails, and label pills.
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY

  const includeRect = (r: Rect) => {
    minX = Math.min(minX, r.x)
    minY = Math.min(minY, r.y)
    maxX = Math.max(maxX, r.x + r.width)
    maxY = Math.max(maxY, r.y + r.height)
  }

  for (const node of nodes) includeRect(node)
  for (const edge of edges) {
    for (const pt of edge.points) {
      minX = Math.min(minX, pt.x - 16)
      minY = Math.min(minY, pt.y - 16)
      maxX = Math.max(maxX, pt.x + 16)
      maxY = Math.max(maxY, pt.y + 16)
    }
    if (edge.labelRect) includeRect(edge.labelRect)
  }

  const bounds: Rect = {
    x: Math.floor(minX - CANVAS_PAD),
    y: Math.floor(minY - CANVAS_PAD),
    width: Math.max(360, Math.ceil(maxX - minX + CANVAS_PAD * 2)),
    height: Math.max(260, Math.ceil(maxY - minY + CANVAS_PAD * 2)),
  }

  return { nodes, edges, bounds, hasCustomPositions }
}

const MIN_ZOOM = 0.25
const MAX_ZOOM = 2.2

export interface ViewportTransform {
  x: number
  y: number
  scale: number
}

export function clampZoom(scale: number, fitScale = MIN_ZOOM): number {
  if (!Number.isFinite(scale)) return 1
  return Math.min(MAX_ZOOM, Math.max(Math.min(fitScale, MIN_ZOOM), scale))
}

export function computeFitTransform(
  bounds: Rect,
  viewportWidth: number,
  viewportHeight: number,
): ViewportTransform {
  const vw = Math.max(240, viewportWidth)
  const vh = Math.max(220, viewportHeight)
  const padX = vw < 480 ? 16 : 28
  const padTop = 52
  const padBottom = 40
  const availW = Math.max(120, vw - padX * 2)
  const availH = Math.max(120, vh - padTop - padBottom)
  const bw = Math.max(1, bounds.width)
  const bh = Math.max(1, bounds.height)
  const scale = Math.min(1, availW / bw, availH / bh)
  const x = padX + (availW - bw * scale) / 2 - bounds.x * scale
  const y = padTop + (availH - bh * scale) / 2 - bounds.y * scale
  return {
    x: Math.round(x * 10) / 10,
    y: Math.round(y * 10) / 10,
    scale,
  }
}
