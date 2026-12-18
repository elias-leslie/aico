'use client'

import * as Dialog from '@radix-ui/react-dialog'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import {
  type AicoReleaseAction,
  type AicoReleaseOp,
  type AicoReleaseStatus,
  normalizeAicoReleaseStatus,
} from '@/lib/api/aico-release'
import { apiFetch } from '@/lib/api-fetch'
import { ACTIVE_OP_POLL_MS } from '@/lib/hooks/use-aico-release'
import { useAuthSession } from '@/lib/hooks/use-auth-session'
import { SheetHandle, SheetTitleBar } from '../SheetChrome'
import { AicoReleaseView } from './AicoReleasePanel'
import styles from './UpdateConfirmSheet.module.css'

const endpoint = '/api/collab/my-releases'

// The bridge omits local diagnostics and private pin notes.
function guestDetail(release: Partial<AicoReleaseStatus>): string {
  if (release.source === 'unconfigured')
    return 'No signed Aico update source is configured on this VM.'
  if (!release.enabled) return 'The signed update channel is off on this VM.'
  if (release.state === 'Offline')
    return 'The VM couldn’t reach its update source. Check again to verify the latest release.'
  if (release.state === 'Fault')
    return 'Aico couldn’t verify the latest release. Check again before installing.'
  if (release.state === 'Ready to update' && !release.availableDigest)
    return 'Check for Aico updates to verify an installable release.'
  if (!release.source)
    return 'This VM checks its configured source. The installed version doesn’t report which source it uses.'
  return ''
}

/** The hub lists only this collaborator's own VMs. Never fall back to hub updates. */
export function GuestUpdates({
  onOpenChange,
}: {
  onOpenChange: (open: boolean) => void
}) {
  const auth = useAuthSession()
  const [selected, setSelected] = useState('')
  const machines = useQuery({
    queryKey: ['my-releases', auth.email],
    queryFn: ({ signal }) =>
      apiFetch<{ hosts: string[] }>(
        endpoint,
        { signal, cache: 'no-store' },
        'Couldn’t load your machines.',
      ),
    retry: false,
    gcTime: 0,
  })
  const hosts = machines.data?.hosts ?? []
  const host = hosts.includes(selected) ? selected : hosts[0]

  return (
    <Dialog.Root open onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className={styles.overlay} />
        <Dialog.Content
          aria-describedby={undefined}
          className={`lantern-sheet lantern-enter ${styles.sheet}`}
          onEscapeKeyDown={(event) => event.stopPropagation()}
        >
          <SheetHandle />
          <SheetTitleBar title="Aico updates" />
          <div className={styles.body}>
            {machines.isPending ? (
              <p className={styles.quiet} role="status">
                Loading your machines…
              </p>
            ) : machines.error || !host ? (
              <>
                <p className={styles.quiet} role="status">
                  {machines.error?.message ??
                    'No personal VM is linked to this account.'}
                </p>
                <button
                  type="button"
                  className="lantern-btn small"
                  onClick={() => void machines.refetch()}
                >
                  Refresh machines
                </button>
              </>
            ) : (
              <>
                {hosts.length > 1 && (
                  <div
                    className="flex flex-wrap gap-2"
                    role="group"
                    aria-label="Machine"
                  >
                    {hosts.map((name) => (
                      <button
                        key={name}
                        type="button"
                        className={`lantern-btn small ${name === host ? 'primary' : ''}`}
                        aria-pressed={name === host}
                        onClick={() => setSelected(name)}
                      >
                        {name}
                      </button>
                    ))}
                  </div>
                )}
                <GuestRelease key={host} host={host} account={auth.email} />
              </>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

function GuestRelease({
  host,
  account,
}: {
  host: string
  account: string | null
}) {
  const client = useQueryClient()
  const path = `${endpoint}/${encodeURIComponent(host)}`
  const queryKey = ['my-releases', account, host]
  const release = useQuery({
    queryKey,
    queryFn: async ({ signal }) => {
      const raw = await apiFetch<Partial<AicoReleaseStatus>>(
        path,
        { signal, cache: 'no-store' },
        'Couldn’t reach this machine.',
      )
      if (!raw?.state)
        throw new Error('This machine did not report an Aico version.')
      return normalizeAicoReleaseStatus({
        ...raw,
        installKind: 'collab-guest',
        detail: guestDetail(raw),
      })
    },
    retry: false,
    gcTime: 0,
    refetchInterval: ({ state }) =>
      !state.error && state.data?.activeOp?.status === 'running'
        ? ACTIVE_OP_POLL_MS
        : false,
  })
  const change = useMutation({
    retry: false,
    networkMode: 'always',
    mutationFn: async ({
      action,
      digest,
    }: {
      action: AicoReleaseAction
      digest?: string
    }) => {
      if (action === 'rollback' || (action !== 'check' && !digest))
        throw new Error('Choose a verified release first.')
      const { op } = await apiFetch<{ op: AicoReleaseOp }>(
        `${path}/${action}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ digest }),
        },
        'Couldn’t start this operation.',
      )
      return op
    },
    async onSuccess(op) {
      await client.cancelQueries({ queryKey })
      client.setQueryData<AicoReleaseStatus>(
        queryKey,
        (old) => old && { ...old, activeOp: op },
      )
      if (op.status !== 'running') await client.invalidateQueries({ queryKey })
    },
    onError: () => void client.invalidateQueries({ queryKey }),
  })
  return (
    <AicoReleaseView
      host={host}
      aico={{
        status: release.error ? null : (release.data ?? null),
        loadError: release.error?.message ?? null,
        actionError: change.error?.message ?? null,
        opBusy: change.isPending,
        reconnecting: false,
        refresh: async () => (await release.refetch()).data ?? null,
        triggerOp: (action, digest) =>
          change.mutateAsync({ action, digest }).catch(() => null),
      }}
    />
  )
}
