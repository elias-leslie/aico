import { lazy, Suspense, useCallback, useState } from 'react'
import { type ImageSet, openImageWindow } from '@/lib/chat-images'

const LazyImageGallery = lazy(() =>
  import('./ImageGallery').then((mod) => ({ default: mod.ImageGallery })),
)

/** History and the live chat can be on screen together. Each only resumes its own gallery. */
export function useImageViewer(owner: string, mobile = false) {
  const [gallery, setGallery] = useState<{
    set: ImageSet
    key: number
    owner: string
    hidden: boolean
  } | null>(null)
  const here = gallery?.owner === owner ? gallery : null
  const show = useCallback(
    (set: ImageSet) => {
      if (openImageWindow(set, mobile)) return
      setGallery((last) => ({
        set,
        key: (last?.key ?? 0) + 1,
        owner,
        hidden: false,
      }))
    },
    [mobile, owner],
  )
  return {
    show,
    resume: here?.hidden
      ? () => setGallery({ ...here, hidden: false })
      : undefined,
    viewer: here && (
      <Suspense fallback={null}>
        <LazyImageGallery
          key={here.key}
          set={here.set}
          hidden={here.hidden}
          onClose={() => setGallery({ ...here, hidden: true })}
        />
      </Suspense>
    ),
  }
}
