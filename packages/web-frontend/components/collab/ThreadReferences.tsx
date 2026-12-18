import type {
  TeamThread,
  ThreadReference,
  ThreadReferenceInput,
  ThreadSnapshot,
} from '@aico/shared/team-threads'
import { normalizeReferenceUrl } from '@aico/shared/team-threads'
import { useQuery } from '@tanstack/react-query'
import { FileText, Link2, Paperclip, Plus, X } from 'lucide-react'
import { useState } from 'react'
import type { Team } from '@/lib/api/project-team'
import { teamFileUrl, uploadTeamFile } from '@/lib/api/project-team'
import { projectDesigns } from '@/lib/api/team-threads'
import { ApiError } from '@/lib/api-fetch'
import { useAuthSession } from '@/lib/hooks/use-auth-session'
import { driveText } from './TeamDriveLinks'
import css from './TeamThreads.module.css'
import { formatFileSize, validateIncomingFiles } from './team-clipboard'

function useDesigns(project: string, enabled: boolean) {
  const auth = useAuthSession()
  return useQuery({
    queryKey: ['team-designs', project, auth.email, auth.role],
    queryFn: ({ signal }) => projectDesigns(project, signal),
    enabled,
    retry: false,
    gcTime: 0,
    select: (data) => data.items.filter((design) => design.project === project),
  })
}

function safeUrl(url?: string) {
  if (!url || !URL.canParse(url, window.location.origin)) return
  const parsed = new URL(url, window.location.origin)
  if (
    ['https:', 'http:'].includes(parsed.protocol) &&
    !parsed.username &&
    !parsed.password
  )
    return parsed.href
}

function revision(at: string) {
  return new Date(at).toLocaleString(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  })
}

export function discussionReferences(
  thread: TeamThread,
  snapshot: ThreadSnapshot,
) {
  const linked = snapshot.plans.filter((item) =>
    thread.planIds.includes(item.id),
  )
  return [
    ...new Map(
      [...thread.references, ...linked.flatMap((item) => item.references)].map(
        (ref) => [ref.id, ref],
      ),
    ).values(),
  ]
}

export function ThreadReferences({
  project,
  references,
  members,
}: {
  project: string
  references: ThreadReference[]
  members: ThreadSnapshot['members']
}) {
  const designs = useDesigns(
    project,
    references.some((ref) => ref.kind === 'design' && ref.available),
  )
  if (!references.length) return null
  return (
    <div className={css.references}>
      {references.map((ref) => {
        const file = ref.kind === 'file'
        const current = designs.data?.find(
          (item) =>
            item.id === ref.designId && (!ref.host || item.host === ref.host),
        )
        const available = ref.available && (ref.kind !== 'design' || !!current)
        const origin =
          !ref.available && ref.url?.startsWith('https://')
            ? safeUrl(ref.url)
            : undefined
        const url = !available
          ? origin
          : file && ref.fileId
            ? teamFileUrl(project, ref.fileId)
            : safeUrl(
                current?.viewUrl ?? (ref.url && driveText(ref.url, 'href')),
              )
        const newer =
          current &&
          ref.updatedAt &&
          Date.parse(current.updatedAt) > Date.parse(ref.updatedAt)
        const meta = [
          ref.type ||
            (file ? 'File' : ref.kind === 'design' ? 'Design' : 'Link'),
          ref.size ? formatFileSize(ref.size) : '',
          ref.updatedAt && revision(ref.updatedAt),
          members.find((m) => m.id === ref.author)?.name ?? ref.author,
          !available &&
            (origin
              ? 'Open on original hub'
              : designs.isFetching && ref.available
                ? 'Checking access…'
                : 'Needs access'),
          newer && 'Newer version available',
        ]
          .filter(Boolean)
          .join(' · ')
        const content = (
          <>
            {file ? (
              <FileText size={15} aria-hidden />
            ) : (
              <Link2 size={15} aria-hidden />
            )}
            <span>
              {driveText(ref.title, 'href')}
              <small>{meta}</small>
            </span>
          </>
        )
        return url ? (
          <a key={ref.id} href={url} rel="noopener noreferrer" target="_blank">
            {content}
          </a>
        ) : (
          <span key={ref.id}>{content}</span>
        )
      })}
    </div>
  )
}

export type Selection = { title: string; input: ThreadReferenceInput }

function identity(input: ThreadReferenceInput) {
  return input.kind === 'link'
    ? input.url
    : input.kind === 'design'
      ? [input.id, input.host, input.updatedAt].join(':')
      : input.id
}

export function ReferencePicker({
  project,
  team,
  selected,
  change,
  busy,
  pending,
  url,
  setUrl,
}: {
  url: string
  setUrl: (url: string) => void
  project: string
  team: Team
  pending: (waiting: boolean) => void
  selected: Selection[]
  change: (next: Selection[]) => void
  busy: boolean
}) {
  const designs = useDesigns(project, true)
  const [error, setError] = useState('')
  const [uploading, setUploading] = useState(false)
  const options = new Map<string, Selection>()
  for (const { id, title, updatedAt, host } of designs.data ?? []) {
    const input = { kind: 'design' as const, id, title, updatedAt, host }
    options.set(identity(input), {
      title: title + ' · ' + revision(updatedAt),
      input,
    })
  }
  for (const file of team.messages.flatMap((post) => post.attachments))
    options.set(file.id, {
      title: file.name,
      input: { kind: 'file', id: file.id },
    })
  const full = selected.length >= 8
  function add(item: Selection) {
    if (
      selected.some((entry) => identity(entry.input) === identity(item.input))
    )
      return
    change([...selected, item])
    setError('')
  }
  async function upload(file: File) {
    const validation = validateIncomingFiles(
      selected.length,
      [file],
      team.maxFileBytes,
    )
    if (!validation.ok) return setError(validation.error)
    pending(true)
    setUploading(true)
    try {
      const result = await uploadTeamFile(project, file, team.roomId)
      add({ title: result.name, input: { kind: 'file', id: result.id } })
    } catch (e) {
      setError(
        e instanceof ApiError
          ? e.message
          : 'Couldn’t upload the file. Try again.',
      )
    } finally {
      pending(false)
      setUploading(false)
    }
  }
  return (
    <fieldset disabled={busy || uploading} className={css.fields}>
      <legend>References</legend>
      {selected.map((item) => (
        <button
          key={identity(item.input)}
          type="button"
          onClick={() => change(selected.filter((entry) => entry !== item))}
        >
          <Paperclip size={14} aria-hidden /> {driveText(item.title, 'href')}{' '}
          <X size={16} aria-label="Remove" />
        </button>
      ))}
      {full ? (
        <small>Up to 8 references per message.</small>
      ) : (
        <>
          {!!options.size && (
            <label>
              Project designs and recent Team files
              <select
                disabled={!!url.trim()}
                value=""
                onChange={(e) => {
                  const option = options.get(e.target.value)
                  if (option) add(option)
                }}
              >
                <option value="">Choose a reference…</option>
                {Array.from(options, ([key, item]) => (
                  <option
                    key={key}
                    value={key}
                    disabled={selected.some((s) => identity(s.input) === key)}
                  >
                    {item.title}
                  </option>
                ))}
              </select>
            </label>
          )}
          {designs.isError && (
            <button type="button" onClick={() => void designs.refetch()}>
              Retry loading designs
            </button>
          )}
          <label>
            File from this device
            <input
              type="file"
              disabled={!!url.trim()}
              onChange={(e) => {
                const file = e.currentTarget.files?.[0]
                e.currentTarget.value = ''
                if (file) void upload(file)
              }}
            />
          </label>
          <small>
            Files and designs may only be available on this hub. Use a shared
            link for access elsewhere.
          </small>
          <div className={css.line}>
            <label>
              Web or Drive link
              <input
                type="url"
                value={url}
                placeholder="https://"
                onChange={(e) => {
                  setUrl(e.target.value)
                  setError('')
                }}
              />
            </label>
            <button
              type="button"
              disabled={!url.trim()}
              onClick={() => {
                const link = url.trim()
                const input = normalizeReferenceUrl(
                  link,
                  project,
                  designs.data ?? [],
                )
                if (!input)
                  return setError(
                    'Choose an accessible project design, a Drive share link or an HTTPS link without query parameters.',
                  )
                add({
                  title:
                    input.kind === 'design'
                      ? input.title
                      : input.kind === 'link'
                        ? input.url
                        : link,
                  input,
                })
                pending(false)
                setUrl('')
              }}
            >
              <Plus size={16} aria-hidden /> Add link
            </button>
          </div>
        </>
      )}
      {uploading && <small role="status">Uploading…</small>}
      {error && <p role="alert">{error}</p>}
    </fieldset>
  )
}
