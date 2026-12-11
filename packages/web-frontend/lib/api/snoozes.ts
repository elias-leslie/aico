import { apiFetch } from '../api-fetch'

/** A local hub-only snooze for one open ask (never synced across hubs). */
export interface AskSnooze {
  askId: string
  until: number
  createdAt: number
}

export async function snoozeAsk(
  askId: string,
  until: number,
): Promise<AskSnooze> {
  const data = await apiFetch<{ snooze: AskSnooze }>(
    '/api/snoozes',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ askId, until }),
    },
    'Could not snooze this question. Try again.',
  )
  return data.snooze
}

export async function wakeSnoozedAsk(
  askId: string,
): Promise<{ deleted: boolean; askId: string }> {
  return apiFetch<{ deleted: boolean; askId: string }>(
    `/api/snoozes/${encodeURIComponent(askId)}`,
    { method: 'DELETE' },
    'Could not wake this question. Try again.',
  )
}
