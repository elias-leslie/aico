'use client'

import * as Dialog from '@radix-ui/react-dialog'
import type { ServiceComponent, ServiceEntry } from '@/lib/api/services'
import styles from './ServicesDirectory.module.css'

export function ServiceActionDialog({
  row,
  tier,
  component,
  action,
  pending,
  onConfirm,
}: {
  row: ServiceEntry
  tier: string
  component: ServiceComponent
  action: 'stop' | 'restart'
  pending: boolean
  onConfirm: () => void
}) {
  const verb = action === 'stop' ? 'Stop' : 'Restart'
  const machine =
    component.machine === row.machine?.id
      ? row.machine?.label
      : component.machine
  const impact =
    component.kind === 'worker'
      ? 'Jobs in progress may be interrupted.'
      : component.kind === 'schedule'
        ? 'Scheduled runs may be missed.'
        : 'Requests to this service may fail.'
  return (
    <Dialog.Root>
      <Dialog.Trigger
        disabled={pending}
        className={action === 'stop' ? 'lantern-btn danger' : 'lantern-btn'}
      >
        {verb}
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className={styles.overlay} />
        <Dialog.Content
          className={styles.dialog}
          onEscapeKeyDown={(e) => e.stopPropagation()}
        >
          <Dialog.Title>
            {verb} {component.label}?
          </Dialog.Title>
          <dl>
            <dt>Project</dt>
            <dd>{row.projectName}</dd>
            <dt>Environment</dt>
            <dd>
              {[row.environmentName !== tier && row.environmentName, tier]
                .filter(Boolean)
                .join(' · ')}
            </dd>
            <dt>Component</dt>
            <dd>
              {component.label} · {component.unit} ({component.unitScope})
            </dd>
          </dl>
          <Dialog.Description>
            {impact} Only this service changes. {machine} stays on. Restarts
            stay on the current live release.
          </Dialog.Description>
          <div className={styles.actions}>
            <Dialog.Close className="lantern-btn">Cancel</Dialog.Close>
            <Dialog.Close
              className="lantern-btn danger"
              disabled={pending}
              onClick={onConfirm}
            >
              {verb} service
            </Dialog.Close>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
