import { dataDir } from '@aico/agent'
import { contextDbPath, getPrompt, openContext } from '@aico/context'
import { HttpError } from './tether'

export function billingPrompt(slug: string) {
  const db = openContext(contextDbPath(dataDir(process.env)))
  try {
    const content = getPrompt(db, slug)?.content
    if (!content) throw new HttpError(503, 'Missing review instructions: ' + slug)
    return content
  } finally {
    db.close()
  }
}
