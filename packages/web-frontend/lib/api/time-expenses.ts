// Client API calls for project expenses.

import { apiFetch } from '@/lib/api-fetch'
import type {
  CreateProjectExpenseInput,
  ExpenseStatus,
  ProjectExpensesResponse,
  ProjectExpenseView,
  UpdateProjectExpensePatch,
} from './time-types'

export function fetchProjectExpenses(
  projectId: string,
  options: {
    from?: string
    to?: string
    person?: string
    status?: ExpenseStatus
  } = {},
): Promise<ProjectExpensesResponse> {
  const params = new URLSearchParams({ refresh: '0' })
  if (options.from) params.set('from', options.from)
  if (options.to) params.set('to', options.to)
  if (options.person) params.set('person', options.person)
  if (options.status) params.set('status', options.status)
  const qs = params.toString()
  return apiFetch<ProjectExpensesResponse>(
    `/api/time/projects/${encodeURIComponent(projectId)}/expenses${qs ? `?${qs}` : ''}`,
    undefined,
    'Couldn’t load project expenses',
  )
}

export function createProjectExpense(
  projectId: string,
  input: CreateProjectExpenseInput,
): Promise<ProjectExpenseView> {
  return apiFetch<ProjectExpenseView>(
    `/api/time/projects/${encodeURIComponent(projectId)}/expenses`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    },
    'Couldn’t add expense',
  )
}

export function updateProjectExpense(
  expenseId: string,
  patch: UpdateProjectExpensePatch,
): Promise<ProjectExpenseView> {
  return apiFetch<ProjectExpenseView>(
    `/api/time/expenses/${encodeURIComponent(expenseId)}`,
    {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    },
    'Couldn’t update expense',
  )
}

export function deleteProjectExpense(
  expenseId: string,
): Promise<{ deleted: boolean; id: string }> {
  return apiFetch<{ deleted: boolean; id: string }>(
    `/api/time/expenses/${encodeURIComponent(expenseId)}`,
    { method: 'DELETE' },
    'Couldn’t delete expense',
  )
}
