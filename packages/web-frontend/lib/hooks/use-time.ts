'use client'

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  type CreateTimeEntryInput,
  createTimeEntry,
  deleteTimeEntry,
  fetchInvoice,
  fetchProjectInvoices,
  fetchProjectTime,
  fetchTodayTime,
  type InvoiceRequestInput,
  issueInvoice,
  previewInvoice,
  type UpdateTimeEntryPatch,
  updateTimeEntry,
} from '@/lib/api/time'

export function useProjectTime(
  projectId: string,
  options: { from: string; to: string; person?: string; enabled?: boolean },
) {
  return useQuery({
    queryKey: [
      'time',
      'project',
      projectId,
      options.from,
      options.to,
      options.person ?? '',
    ],
    queryFn: () =>
      fetchProjectTime(projectId, {
        from: options.from,
        to: options.to,
        person: options.person,
      }),
    enabled: options.enabled !== false && Boolean(projectId),
    retry: 1,
  })
}

export function useCreateTimeEntry(projectId: string) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (input: CreateTimeEntryInput) =>
      createTimeEntry(projectId, input),
    onSuccess: () => {
      void client.invalidateQueries({
        queryKey: ['time', 'project', projectId],
      })
      void client.invalidateQueries({ queryKey: ['time', 'today'] })
    },
  })
}

export function useUpdateTimeEntry(projectId: string) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: ({
      entryId,
      patch,
    }: {
      entryId: string
      patch: UpdateTimeEntryPatch
    }) => updateTimeEntry(entryId, patch),
    onSuccess: () => {
      void client.invalidateQueries({
        queryKey: ['time', 'project', projectId],
      })
      void client.invalidateQueries({ queryKey: ['time', 'today'] })
    },
  })
}

export function useDeleteTimeEntry(projectId: string) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (entryId: string) => deleteTimeEntry(entryId),
    onSuccess: () => {
      void client.invalidateQueries({
        queryKey: ['time', 'project', projectId],
      })
      void client.invalidateQueries({ queryKey: ['time', 'today'] })
    },
  })
}

export function useProjectInvoices(projectId: string, enabled = true) {
  return useQuery({
    queryKey: ['time', 'invoices', projectId],
    queryFn: () => fetchProjectInvoices(projectId),
    enabled: enabled && Boolean(projectId),
    retry: 1,
  })
}

export function useInvoice(invoiceId: string | null) {
  return useQuery({
    queryKey: ['time', 'invoice', invoiceId ?? ''],
    queryFn: () => fetchInvoice(invoiceId as string),
    enabled: Boolean(invoiceId),
    retry: 1,
  })
}

export function usePreviewInvoice(projectId: string) {
  return useMutation({
    mutationFn: (input: InvoiceRequestInput) =>
      previewInvoice(projectId, input),
  })
}

export function useIssueInvoice(projectId: string) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (input: InvoiceRequestInput) => issueInvoice(projectId, input),
    onSuccess: (res) => {
      if (res.ok) {
        void client.invalidateQueries({
          queryKey: ['time', 'project', projectId],
        })
        void client.invalidateQueries({
          queryKey: ['time', 'invoices', projectId],
        })
        void client.invalidateQueries({ queryKey: ['time', 'today'] })
      }
    },
  })
}

export function useTodayTime() {
  return useQuery({
    queryKey: ['time', 'today'],
    queryFn: fetchTodayTime,
    staleTime: 30_000,
    retry: false,
  })
}
