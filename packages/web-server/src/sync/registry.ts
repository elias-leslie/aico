// What syncs: the view state in web.db and the notification list in notify.db
// (notes.db's sync table registry lives in `@aico/notes/db`). Adding a table here
// (with the sync columns in its migration) is all a new synced table takes. A
// synced table has no foreign keys; the app keeps the links.

import type { SyncTable } from './engine'

// web.db tables already have an `updated_at` (project_settings, as text), so
// their clock is `sync_at`.
export const WEB_SYNC_TABLES: readonly SyncTable[] = [
  { name: 'panes', keys: ['id'], clock: 'sync_at' },
  { name: 'session_links', keys: ['session_id'], clock: 'sync_at' },
  { name: 'project_settings', keys: ['project_id'], clock: 'sync_at' },
  { name: 'session_seen', keys: ['session_id'], merge: { max: 'seen_at' } },
  { name: 'monitors', keys: ['id'], clock: 'sync_at' },
  { name: 'monitor_hours', keys: ['id'], clock: 'sync_at' },
  { name: 'notice_choices', keys: ['choice'], clock: 'sync_at' },
  { name: 'session_host_orders', keys: ['account'], clock: 'sync_at' },
  { name: 'session_owners', keys: ['session_id'], clock: 'sync_at' },
  { name: 'user_session_seen', keys: ['user_email', 'session_id'], merge: { max: 'seen_at' } },
  { name: 'previews', keys: ['id'], clock: 'sync_at' },
  { name: 'change_reviews', keys: ['change_key'], clock: 'sync_at' },
  { name: 'owner_billing', keys: ['id'], clock: 'sync_at' },
  { name: 'invoice_reviews', keys: ['id'], clock: 'sync_at' },
  { name: 'time_entries', keys: ['id'], clock: 'sync_at', invoiceLock: true },
  { name: 'project_expenses', keys: ['id'], clock: 'sync_at', invoiceLock: true },
  { name: 'invoices', keys: ['id'], clock: 'sync_at', immutable: true },
]

// notify.db: the one notification list on every full Aico. Each machine's outbox stays its own;
// notice_sends says what has already gone out, whoever sent it.
export const NOTIFY_SYNC_TABLES: readonly SyncTable[] = [
  {
    name: 'notices',
    keys: ['id'],
    clock: 'sync_at',
    // An ask lives in this machine's Tether.
    localOnly: ['ask_id', 'answer', 'answered_at', 'outcome'],
  },
  { name: 'notice_reads', keys: ['notice_id'], merge: { max: 'read_at' } },
  { name: 'marks', keys: ['name'], merge: { max: 'at' } },
  // A phone that got it stays got, whichever Aico's failure came later.
  {
    name: 'notice_sends',
    keys: ['notice_id'],
    merge: { max: 'at', rank: { column: 'state', order: ['failed', 'unsure', 'sent'] } },
  },
]
