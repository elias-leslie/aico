'use client'

import { useSessionMachines } from '@/lib/hooks/use-session-machines'
import { SessionHostOrder } from './SessionHostOrder'

export function MyMachines({
  open,
  onClose,
}: {
  open: boolean
  onClose: () => void
}) {
  const roster = useSessionMachines(open)
  if (!open) return null
  return <SessionHostOrder roster={roster} onClose={onClose} />
}
