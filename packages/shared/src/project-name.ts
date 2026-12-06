export const MAX_PROJECT_NAME = 80

/** Registry ids double as directory names in the new project picker. */
export function projectIdForName(name: string): string {
  return name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/\p{Mark}/gu, '')
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, MAX_PROJECT_NAME)
    .replace(/^-|-$/g, '')
}
