'use client'

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { apiFetch } from '../api-fetch'
import type { ProjectSetting } from './use-project-settings'

export type NewProject = Pick<ProjectSetting, 'id' | 'name'> & {
  root_path: string
}

export function useProjectSetup(enabled: boolean) {
  const queryClient = useQueryClient()
  const { data } = useQuery({
    queryKey: ['project-setup'],
    queryFn: () => apiFetch<{ root: string | null }>('/api/project-setup'),
    enabled,
    retry: false,
  })
  return {
    root: data?.root ?? null,
    async create(name: string) {
      const project = await apiFetch<NewProject>(
        '/api/project-setup',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name }),
        },
        'Couldn’t create the project.',
      )
      void queryClient.invalidateQueries({ queryKey: ['terminal-projects'] })
      void queryClient.invalidateQueries({ queryKey: ['projects', 'overview'] })
      return project
    },
  }
}

export function newProjectFirstMessage(
  project: NewProject,
  ownerMessage: string,
): string {
  const setup = [
    `Aico created project ${JSON.stringify(project.id)} at ${JSON.stringify(project.root_path)} for this session.`,
    'Before starting on my request, verify the setup from inside this session.',
    'Check that your working directory and the Git top level both match the project folder.',
    'Use the Aico project registry to verify the active project ID and root. Check that README.md, ROADMAP.md and project.identity.json are present and that the identity has the expected project ID.',
    'If all checks pass, say “Project setup verified.” Fix small issues in the starter files when safe and report what you changed. If the directory or registration is wrong, or you cannot finish a check, report the specific problem and stop before changing other files.',
  ].join('\n')
  return ownerMessage
    ? `${setup}\n\nAfter verification, continue with my first message:\n\n${ownerMessage}`
    : `${setup}\nWait for my first request after the setup check.`
}
