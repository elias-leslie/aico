'use client'

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  fetchInvoice,
  fetchProjectInvoices,
  issueInvoice,
  previewInvoice,
} from '@/lib/api/invoices'
import {
  createTimeEntry,
  deleteTimeEntry,
  fetchProjectTime,
  fetchTodayTime,
  updateTimeEntry,
} from '@/lib/api/time-entries'
import {
  createProjectExpense,
  deleteProjectExpense,
  fetchProjectExpenses,
  updateProjectExpense,
} from '@/lib/api/time-expenses'
import type {
  CreateProjectExpenseInput,
  CreateTimeEntryInput,
  ExpenseStatus,
  InvoiceRequestInput,
  UpdateProjectExpensePatch,
  UpdateTimeEntryPatch,
} from '@/lib/api/time-types'

export function useProjectTime(
  projectId: string,
  options: {
    from: string
    to: string
    person?: string
    enabled?: boolean
    cycle?: number
  },
) {
  return useQuery({
    queryKey: [
      'time',
      'project',
      projectId,
      options.from,
      options.to,
      options.person ?? '',
      options.cycle,
    ],
    queryFn: () =>
      fetchProjectTime(projectId, {
        from: options.from,
        to: options.to,
        person: options.person,
        cycle: options.cycle,
      }),
    enabled: options.enabled !== false && Boolean(projectId),
    refetchInterval: (q) =>
      q.state.data?.cycle && options.cycle === 0 ? 60_000 : false,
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

export function useProjectExpenses(
  projectId: string,
  options: {
    from?: string
    to?: string
    person?: string
    status?: ExpenseStatus
    enabled?: boolean
  } = {},
) {
  return useQuery({
    queryKey: [
      'time',
      'expenses',
      projectId,
      options.from ?? '',
      options.to ?? '',
      options.person ?? '',
      options.status ?? '',
    ],
    queryFn: () =>
      fetchProjectExpenses(projectId, {
        from: options.from,
        to: options.to,
        person: options.person,
        status: options.status,
      }),
    enabled: options.enabled !== false && Boolean(projectId),
    retry: 1,
  })
}

export function useCreateProjectExpense(projectId: string) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (input: CreateProjectExpenseInput) =>
      createProjectExpense(projectId, input),
    onSuccess: () => {
      void client.invalidateQueries({
        queryKey: ['time', 'project', projectId],
      })
      void client.invalidateQueries({
        queryKey: ['time', 'expenses', projectId],
      })
    },
  })
}

export function useUpdateProjectExpense(projectId: string) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: ({
      expenseId,
      patch,
    }: {
      expenseId: string
      patch: UpdateProjectExpensePatch
    }) => updateProjectExpense(expenseId, patch),
    onSuccess: () => {
      void client.invalidateQueries({
        queryKey: ['time', 'project', projectId],
      })
      void client.invalidateQueries({
        queryKey: ['time', 'expenses', projectId],
      })
    },
  })
}

export function useDeleteProjectExpense(projectId: string) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (expenseId: string) => deleteProjectExpense(expenseId),
    onSuccess: () => {
      void client.invalidateQueries({
        queryKey: ['time', 'project', projectId],
      })
      void client.invalidateQueries({
        queryKey: ['time', 'expenses', projectId],
      })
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
          queryKey: ['time', 'expenses', projectId],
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
