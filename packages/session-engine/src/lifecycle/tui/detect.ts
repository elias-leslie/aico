import type { TuiSpec } from './spec'

export interface ProcessRow {
  pid: number
  ppid: number
  comm: string
}

export function parseProcessTable(output: string): ProcessRow[] {
  const rows: ProcessRow[] = []
  for (const line of output.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)/.exec(line)
    if (!m) continue
    rows.push({ pid: Number(m[1]), ppid: Number(m[2]), comm: m[3] })
  }
  return rows
}

/** Each branch belongs to its outermost agent. A tool launched by that agent
 * cannot become the pane's own tool. Leave the recorded tool alone if several
 * independent agents are visible. */
export function detectTuiFromProcessTree(
  tuis: TuiSpec[],
  rows: ProcessRow[],
  rootPid: number,
): TuiSpec | undefined {
  const byParent = new Map<number, ProcessRow[]>()
  const byPid = new Map<number, ProcessRow>()
  for (const row of rows) {
    byPid.set(row.pid, row)
    const children = byParent.get(row.ppid) ?? []
    children.push(row)
    byParent.set(row.ppid, children)
  }

  const tools = tuis.filter((tui) => tui.processName).sort((a, b) => a.order - b.order)
  let main: TuiSpec | undefined
  const seen = new Set<number>()
  const stack = [rootPid]
  while (stack.length) {
    const pid = stack.pop() as number
    if (seen.has(pid)) continue
    seen.add(pid)
    const row = byPid.get(pid)
    const agent = row && tools.find((tui) => tui.processName === row.comm)
    if (agent) {
      if (main && main.slug !== agent.slug) return undefined
      main = agent
      continue
    }
    for (const child of byParent.get(pid) ?? []) stack.push(child.pid)
  }
  return main
}
