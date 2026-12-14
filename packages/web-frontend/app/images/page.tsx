'use client'

import { useEffect, useState } from 'react'
import { ImageGallery } from '@/components/files/ImageGallery'
import { type ImageSet, watchImageWindow } from '@/lib/chat-images'
import { useAuthSession } from '@/lib/hooks/use-auth-session'

export default function ImagesPage() {
  const { status, isCollaborator } = useAuthSession()
  const [view, setView] = useState<{ set: ImageSet; key: number } | null>(null)
  useEffect(
    () =>
      watchImageWindow((set) =>
        setView((prev) => ({ set, key: (prev?.key ?? 0) + 1 })),
      ),
    [],
  )
  if (status === 'checking') return null
  if (!view || isCollaborator || status !== 'ready')
    return (
      <p className="files-state">Open an image from a chat to view it here.</p>
    )
  return (
    <ImageGallery
      key={view.key}
      set={view.set}
      standalone
      onClose={() => window.close()}
    />
  )
}
