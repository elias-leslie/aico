'use client'

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback } from 'react'
import { apiFetch } from '../api-fetch'
import type { TerminalPane } from './use-terminal-panes'

// ============================================================================
// Types
// ============================================================================

/**
 * One entry of Tether's merged agent-tool registry, as the web server serves it.
 * `argv` is authoritative; `command` is its plain-word rendering. An empty
 * argv is the bare shell. Aliases share the slug namespace (`claude` →
 * `claude-code`).
 */
export interface AgentTool {
  id: string
  name: string
  slug: string
  command: string
  argv: string[]
  process_name: string
  description: string | null
  color: string | null
  display_order: number
  is_default: boolean
  enabled: boolean
  /** Whether Tether found this launcher on the selected host. */
  launchable?: boolean | null
  aliases: string[]
  context_hook: string | null
  /** Tether can pass a prompt when this tool starts. */
  accepts_first_message?: boolean
  /** The tool draws its own status line (context fill, usage) under the session. */
  status_line: boolean
  created_at: string | null
  updated_at: string | null
}

/** The Tether slug of the bare-shell registry entry. */
const SHELL_TOOL_SLUG = 'shell'

function isAgentTool(tool: Pick<AgentTool, 'slug'>): boolean {
  return tool.slug !== SHELL_TOOL_SLUG
}

// ============================================================================
// API Functions
// ============================================================================

async function fetchAgentTools(): Promise<AgentTool[]> {
  return apiFetch('/api/agent-tools', undefined, 'Failed to fetch agent tools')
}

export function useSessionAgentTools(
  host: string | undefined,
  enabled: boolean,
) {
  const query = useQuery({
    queryKey: ['agent-tools', 'availability', host],
    queryFn: () => {
      const params = new URLSearchParams({
        availability: '1',
        enabled_only: 'true',
      })
      if (host) params.set('host', host)
      return apiFetch<AgentTool[]>(
        `/api/agent-tools?${params}`,
        undefined,
        'Couldn’t check agents',
      )
    },
    enabled,
    staleTime: 0,
    retry: false,
  })
  return {
    tools:
      query.data?.filter((tool) => tool.enabled && isAgentTool(tool)) ?? [],
    isLoading: query.isLoading,
    isError: query.isError,
    refetch: query.refetch,
  }
}

interface ToolChange {
  paneId: string
  slug: string
  /** Omit for a first start. The server refuses to replace anything else. */
  replace?: { id: string; mode: string; generation: string }
}

async function switchPaneAgentTool({
  paneId,
  slug,
  replace,
}: ToolChange): Promise<TerminalPane> {
  return apiFetch(
    `/api/panes/${paneId}/agent-tool`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_tool_slug: slug, replace }),
    },
    'Failed to switch agent tool',
  )
}

// ============================================================================
// Hook
// ============================================================================

export function useAgentTools() {
  const queryClient = useQueryClient()

  const {
    data: agentTools = [],
    isLoading,
    isError,
    error,
  } = useQuery({
    queryKey: ['agent-tools'],
    queryFn: fetchAgentTools,
    staleTime: 60000,
  })

  // The registry's `shell` tool is the web app's shell mode, not an agent choice.
  const enabledTools = agentTools.filter((t) => t.enabled && isAgentTool(t))
  const defaultTool = enabledTools.find((t) => t.is_default) ?? enabledTools[0]

  const switchToolMutation = useMutation({
    mutationFn: switchPaneAgentTool,
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['terminal-panes'] })
      queryClient.invalidateQueries({ queryKey: ['terminal-sessions'] })
    },
  })

  const switchTool = useCallback(
    (change: ToolChange) => switchToolMutation.mutateAsync(change),
    [switchToolMutation],
  )

  return {
    agentTools,
    enabledTools,
    defaultTool,
    switchTool,
    isLoading,
    isError,
    error,
    isMutating: switchToolMutation.isPending,
  }
}
