import { AgentName } from './AgentName'

/** Give the project and the task their own line so neither can push the other off screen. */
export function SessionTitle({
  name,
  agentName,
  project,
  task,
}: {
  name: string
  agentName?: string | null
  project?: string | null
  task?: string | null
}) {
  const legacy = task && name.endsWith(` — ${task}`)
  const label =
    project?.trim() || (legacy ? name.slice(0, -(task.length + 3)) : '')
  const prefix =
    label && [' — ', ' · ', ' - '].find((sep) => name.startsWith(label + sep))
  const title = prefix ? name.slice(label.length + prefix.length) : name
  const distinct = label && label.toLowerCase() !== title.toLowerCase()
  const context = [agentName, distinct && label].filter(Boolean).join(' · ')
  return (
    <>
      {context && (
        <span
          className="block truncate"
          style={{
            color: 'var(--lantern)',
            font: '650 12px/16px var(--font-ui)',
          }}
          title={context}
        >
          {agentName && <AgentName name={agentName} />}
          {agentName && distinct && (
            <span style={{ color: 'var(--mist)' }}> · </span>
          )}
          {distinct && label}
        </span>
      )}
      <span className="block truncate" title={name}>
        {title}
      </span>
    </>
  )
}
