import { useState } from 'react'
import { type ImageSet, openImageWindow } from '@/lib/chat-images'
import { ImageGallery } from './ImageGallery'

/** History and the live chat can be on screen together. Each only resumes its own gallery. */
export function useImageViewer(owner: string, mobile = false) {
  const [gallery, setGallery] = useState<{
    set: ImageSet
    key: number
    owner: string
    hidden: boolean
  } | null>(null)
  const here = gallery?.owner === owner ? gallery : null
  function show(set: ImageSet) {
    if (
      (!mobile || window.matchMedia?.('(pointer: fine)').matches) &&
      openImageWindow(set)
    )
      return
    setGallery((last) => ({
      set,
      key: (last?.key ?? 0) + 1,
      owner,
      hidden: false,
    }))
  }
  return {
    show,
    resume: here?.hidden
      ? () => setGallery({ ...here, hidden: false })
      : undefined,
    viewer: here && (
      <ImageGallery
        key={here.key}
        set={here.set}
        hidden={here.hidden}
        onClose={() => setGallery({ ...here, hidden: true })}
      />
    ),
  }
}
