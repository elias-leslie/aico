'use client'

import { Monitor } from 'lucide-react'
import { lazy, Suspense, useRef, useState } from 'react'
import { useAuthSession } from '@/lib/hooks/use-auth-session'
import styles from './ProjectsSection.module.css'

const MyMachines = lazy(() =>
  import('../MyMachines').then((mod) => ({ default: mod.MyMachines })),
)

export function MyMachinesButton({ rail = false }: { rail?: boolean }) {
  const auth = useAuthSession()
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  if (
    auth.status !== 'ready' ||
    (auth.isCollaborator &&
      !auth.permissions?.interactiveTerminals &&
      !auth.workProjects?.length)
  )
    return null

  const close = () => {
    setOpen(false)
    queueMicrotask(() => trigger.current?.focus())
  }
  return (
    <>
      <button
        ref={trigger}
        type="button"
        aria-label="My machines"
        title={rail ? 'My machines' : undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        className={rail ? 'lantern-icon-btn compact' : styles.machines}
        onClick={() => setOpen(true)}
      >
        <Monitor size={rail ? 18 : 15} strokeWidth={1.7} aria-hidden="true" />
        {!rail && 'My machines'}
      </button>
      {open && (
        <Suspense fallback={null}>
          <MyMachines open onClose={close} />
        </Suspense>
      )}
    </>
  )
}
