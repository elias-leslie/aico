import { agentNameIndex } from '@aico/shared/agent-name'

// Keep the chosen swatches. Space the rest around the hue wheel at a
// consistent lightness, independent of session order and machine.
const swatches = new Map([
  ['rey', '#85dbff'],
  ['seal', '#f6a2c9'],
  ['mochi', '#c9df80'],
  ['draco', '#c5afff'],
])

export function agentNameColor(name: string) {
  const index = agentNameIndex(name)
  if (index === undefined) return undefined
  return (
    swatches.get(name.toLowerCase()) ??
    `oklch(84% 0.115 ${(index * 137.508) % 360})`
  )
}

export function AgentName({
  name,
  mention,
}: {
  name: string
  mention?: boolean
}) {
  return (
    <span style={{ color: agentNameColor(name), fontWeight: 600 }}>
      {mention && '@'}
      {name}
    </span>
  )
}

export function AgentPrefix({ name }: { name?: string | null }) {
  return name ? (
    <span className="agent-name">
      <AgentName name={name} />
      {' · '}
    </span>
  ) : null
}
