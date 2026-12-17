'use client'

import { Switch } from '../settings/kit'
import kit from '../settings/kit.module.css'
import styles from './CollaboratorsPage.module.css'

export function SessionAccess({
  email,
  personalHub,
  locked,
  enabled,
  disabled,
  onChange,
}: {
  email: string
  personalHub?: string
  locked: boolean
  enabled: boolean
  disabled: boolean
  onChange: (on: boolean) => void
}) {
  const person = email.trim() || 'this person'
  return (
    <div
      className={styles.sectionBlock}
      role="group"
      aria-label={`Shell and agent sessions for ${person}`}
    >
      <div className={styles.blockLabel}>Shell and agent sessions</div>
      <Switch
        label="Allow new sessions until turned off"
        showLabel
        checked={!locked && enabled}
        disabled={locked || disabled}
        onChange={onChange}
      />
      {personalHub && (
        <p className={styles.blockHint}>
          {locked &&
            (enabled
              ? 'Selecting a collaboration VM will enable new sessions. '
              : 'Select a collaboration VM to allow new sessions. ')}
          {personalHub} stays watch-only by default. Use Allow Join in a
          session’s menu to let them type in that session.
        </p>
      )}
      <p className={`${styles.blockHint} ${kit.meta}`}>
        Shells and agents run with the shared VM account’s permissions.{' '}
        {email.trim() || 'This person'} can use files and signed-in tools beyond
        the selected projects.
      </p>
      <p className={styles.blockHint}>
        Turning this off disconnects them from open sessions. Existing jobs keep
        running.
      </p>
    </div>
  )
}
