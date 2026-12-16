const MAX_TEAM_FILES = 8

const IMAGE_EXTENSIONS: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/tiff': 'tiff',
  'image/heic': 'heic',
}

const GENERIC_CLIPBOARD_NAME =
  /^(image|blob|clipboard|pasted)(\.[a-z0-9]{1,8})?$/i

export function isPreviewableImageType(type: string): boolean {
  return /^image\/(png|gif|webp|jpeg)$/i.test(type)
}

export function formatFileSize(size: number): string {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${Math.ceil(size / 1024)} KB`
  return `${(size / (1024 * 1024)).toFixed(1)} MB`
}

function formatTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '-',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('')
}

function normalizePastedFile(
  file: File,
  index: number,
  total: number,
  now: Date,
): File {
  const trimmed = file.name.trim()
  const suffix = total > 1 ? `-${index + 1}` : ''
  const ext = IMAGE_EXTENSIONS[file.type.toLowerCase()]
  if (ext && (!trimmed || GENERIC_CLIPBOARD_NAME.test(trimmed))) {
    return new File(
      [file],
      `screenshot-${formatTimestamp(now)}${suffix}.${ext}`,
      {
        type: file.type,
        lastModified: file.lastModified || now.getTime(),
      },
    )
  }
  if (!trimmed) {
    return new File([file], `file-${formatTimestamp(now)}${suffix}`, {
      type: file.type,
      lastModified: file.lastModified || now.getTime(),
    })
  }
  return file
}

/**
 * Extract pasted files/screenshots from a clipboard event, preferring
 * `clipboardData.items` (where browsers expose pasted screenshots) and falling
 * back to `clipboardData.files` without duplicating entries.
 */
export function extractClipboardFiles(
  clipboardData: DataTransfer | null | undefined,
  now = new Date(),
): File[] {
  if (!clipboardData) return []
  const raw: File[] = []
  for (const item of Array.from(clipboardData.items ?? [])) {
    if (item.kind !== 'file') continue
    const file = item.getAsFile()
    if (file) raw.push(file)
  }
  if (!raw.length) {
    for (const file of Array.from(clipboardData.files ?? [])) raw.push(file)
  }
  return raw.map((file, index) =>
    normalizePastedFile(file, index, raw.length, now),
  )
}

export function validateIncomingFiles(
  existingCount: number,
  incoming: readonly File[] | FileList,
  maxFileBytes?: number,
): { ok: true; files: File[] } | { ok: false; error: string } {
  const list = Array.from(incoming)
  if (!list.length) return { ok: true, files: [] }
  if (existingCount + list.length > MAX_TEAM_FILES) {
    return {
      ok: false,
      error: `Choose up to ${MAX_TEAM_FILES} files per message.`,
    }
  }
  if (list.some((file) => file.size === 0)) {
    return { ok: false, error: 'Empty files can’t be attached.' }
  }
  if (maxFileBytes && list.some((file) => file.size > maxFileBytes)) {
    return {
      ok: false,
      error: `Choose files of ${formatFileSize(maxFileBytes)} or less.`,
    }
  }
  return { ok: true, files: list }
}
