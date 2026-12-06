// Role labels for Status and Machines. Session surfaces show hostnames.

/** The machine that is this workstation (Status's `machine`), once Status has said. */
let workstation: string | null = null

export const WORKSTATION_LABEL = 'Workstation'

/** Names that differ from the machine's own (Status reports it as davion-gem). */
export const MACHINE_LABEL: Record<string, string> = {
  'davion-sidarli': WORKSTATION_LABEL,
  'davion-gem': 'Proxmox host',
  aico: 'Standby',
}

export function rememberWorkstation(key: string | null | undefined) {
  if (key) workstation = key
}

export function machineLabel(key: string): string {
  if (MACHINE_LABEL[key]) return MACHINE_LABEL[key]
  return workstation !== null && key === workstation ? WORKSTATION_LABEL : key
}

/** The hostname serving this page, once Status has reported it. */
export const thisMachineHostname = (): string | null => workstation
