'use client'

import { useQuery } from '@tanstack/react-query'
import { apiFetch } from '../api-fetch'

// ============================================================================
// Types
// ============================================================================

export interface ProjectSetting {
  id: string
  name: string
  root_path: string | null
  enabled: boolean
  mode: string // Active mode (shell or agent tool slug)
  display_order: number
}

// ============================================================================
// API Functions
// ============================================================================

async function fetchProjects(): Promise<ProjectSetting[]> {
  return apiFetch('/api/projects', undefined, 'Failed to fetch projects')
}

/** Aico's projects (for New session and session names) and each project's
 * shell/agent mode. */
export function useProjectSettings() {
  // Query: fetch projects with settings
  const {
    data: projects = [],
    isLoading,
    isError,
    error,
    refetch,
  } = useQuery({
    queryKey: ['terminal-projects'],
    queryFn: fetchProjects,
    staleTime: 30000, // Consider fresh for 30s
  })
  // Derived: only enabled projects, sorted by display_order
  const enabledProjects = projects
    .filter((p) => p.enabled)
    .sort((a, b) => a.display_order - b.display_order)

  return {
    projects,
    enabledProjects,
    isLoading,
    isError,
    error,
    refetch,
  }
}
