import { readFile } from 'node:fs/promises'
import { availableParallelism, loadavg } from 'node:os'
import { hostAdmissionPath, readHostAdmission } from '@aico/shared/host-admission'
import {
  admissionLimitsFromEnv,
  parseMemAvailable,
  parseMemoryPressure,
} from '@aico/shared/host-pressure'

/** A read-only hint for the session picker. Never reserve, count sessions,
 * probe an agent, or replace admission when the user actually starts one. */
export async function sessionCapacity() {
  const cpu = availableParallelism() - loadavg()[0]
  if (cpu <= 0) return 'busy'
  const verdict = await readHostAdmission(hostAdmissionPath())
  if (verdict && !verdict.admit && verdict.state !== 'amber') return 'busy'
  try {
    const memory = parseMemAvailable(await readFile('/proc/meminfo', 'utf8'))
    // As at launch, a fresh green verdict supersedes local thresholds.
    if (!verdict?.admit) {
      const limits = admissionLimitsFromEnv()
      if (memory < limits.minAvailableBytes) return 'busy'
      const psi = parseMemoryPressure(await readFile('/proc/pressure/memory', 'utf8'))
      if (
        psi.fullAvg10 >= limits.maxFullAvg10 ||
        psi.fullAvg60 >= limits.maxFullAvg60 ||
        psi.someAvg60 >= limits.maxSomeAvg60
      )
        return 'busy'
    }
    return { cpu, memory }
  } catch {
    return null
  }
}
