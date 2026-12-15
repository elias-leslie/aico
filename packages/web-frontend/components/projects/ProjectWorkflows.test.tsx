import type {
  ProjectWorkflow,
  WorkflowList,
} from '@aico/shared/project-workflow'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ProjectWorkflows } from './ProjectWorkflows'

const draft = {
  title: 'New member',
  summary: 'Send a reply.',
  questions: ['Where?\nOnline • In person'],
  steps: [
    {
      title: 'Ask',
      detail: 'Request permission.',
      branches: [{ label: 'Yes', to: 2 }],
    },
    { title: 'Send', detail: 'Thank them.', branches: [] },
  ],
}
const workflow: ProjectWorkflow = {
  ...draft,
  source: 'Example.pdf',
  notes: 'Original note',
  id: 'signup',
  version: 'one',
  updatedAt: 1,
  updatedBy: 'Owner',
}
const contact = { email: 'editor@example.com', name: 'Editor' }
function show(owner = false, workflows = [workflow]) {
  const list: WorkflowList = {
    workflows,
    availableEditors: owner ? [contact] : [],
    owner,
  }
  const post = vi.fn<(body: unknown) => Response>()
  vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
    expect(url).toBe('/api/projects/app/workflows')
    return options?.method === 'POST'
      ? post(JSON.parse(String(options.body)))
      : Response.json(list)
  })
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ProjectWorkflows project="app" viewer={owner ? null : contact.email} />
    </QueryClientProvider>,
  )
  return { post, list }
}
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
const button = (name: string | RegExp) => screen.getByRole('button', { name })
const click = (name: string | RegExp) => fireEvent.click(button(name))
const fill = (name: string, value: string) =>
  fireEvent.change(screen.getByLabelText(name), { target: { value } })

it('opens a branch, preserves its destination after reordering, and lets an editor save without choosing other editors', async () => {
  const { post, list } = show()
  await screen.findByText('New member')
  click(/Yes.*Send/)
  expect(document.activeElement).toHaveTextContent('Thank them.')
  expect(screen.queryByText('Generate with AI')).toBeNull()
  click('Edit workflow')
  expect(screen.queryByText('Who can edit?')).toBeNull()
  expect(button('Remove step 2')).toBeDisabled()
  click('Move step 2 up')
  expect(screen.getByLabelText('Step 1 name')).toHaveValue('Send')
  expect(screen.getByRole('combobox')).toHaveValue('1')
  click('Add step')
  fill('Step 3 name', 'Follow up')
  click('Remove step 3')
  expect(screen.getByLabelText('Question 1')).toHaveValue(draft.questions[0])
  fill('Shared notes', 'Please confirm.')
  const latest = {
    ...workflow,
    version: 'two',
    notes: 'Please confirm.',
    steps: [
      draft.steps[1],
      { ...draft.steps[0], branches: [{ label: 'Yes', to: 1 }] },
    ],
  }
  post.mockImplementationOnce(() => {
    list.workflows = [latest]
    return Response.json({ workflow: latest })
  })
  click('Save workflow')
  expect(post).toHaveBeenCalledWith({
    action: 'save',
    workflow: { ...latest, version: 'one' },
  })
  await screen.findByText('Please confirm.')
})

it('keeps generated workflows private and unsaved until the owner selects an editor and saves', async () => {
  const { post, list } = show(true, [])
  await screen.findByText('New workflow')
  click('Generate with AI')
  fill('Describe the workflow or paste your notes', 'Ask for consent.')
  post.mockReturnValueOnce(Response.json({ proposal: draft, model: 'demo' }))
  click('Generate draft')
  await screen.findByText('Review AI draft')
  expect(post).toHaveBeenCalledTimes(1)
  expect(post).toHaveBeenCalledWith({
    action: 'generate',
    brief: 'Ask for consent.',
  })
  expect(screen.getByRole('checkbox')).not.toBeChecked()
  fireEvent.click(screen.getByRole('checkbox'))
  fill('Workflow name', 'Edited workflow')
  post.mockImplementationOnce(() => {
    list.workflows = [{ ...workflow, title: 'Edited workflow' }]
    return Response.json({ workflow: list.workflows[0] })
  })
  click('Save workflow')
  expect(post).toHaveBeenLastCalledWith({
    action: 'save',
    workflow: {
      ...draft,
      title: 'Edited workflow',
      editors: [contact.email],
      notes: '',
      source: '',
    },
  })
  await screen.findByText('Edited workflow')
})

it('limits review to the selected version and only appends suggestions to a draft', async () => {
  const { post } = show(false, [
    workflow,
    { ...workflow, title: 'Second', version: 'v2', id: 'second' },
  ])
  await screen.findByRole('heading', { name: 'New member' })
  click('Second')
  post.mockReturnValueOnce(
    Response.json({ findings: ['Check the timing.'], model: 'demo' }),
  )
  click('Review with AI')
  await screen.findByText('Check the timing.')
  expect(post).toHaveBeenCalledWith({
    action: 'review',
    workflow: { id: 'second', version: 'v2' },
  })
  click('Add to notes and edit')
  expect(screen.getByLabelText('Shared notes')).toHaveValue(
    'Original note\n\nCheck the timing.',
  )
  click('Cancel')
  await screen.findByText('Original note')
  expect(post).toHaveBeenCalledTimes(1)
})

it('preserves unsaved edits when someone else saves and lets the author compare before saving again', async () => {
  const { post, list } = show()
  await screen.findByText('New member')
  click('Edit workflow')
  fill('Shared notes', 'Local change')
  post.mockImplementationOnce(() => {
    list.workflows = [{ ...workflow, notes: 'Latest change', version: 'two' }]
    return Response.json({ detail: 'Conflict' }, { status: 409 })
  })
  click('Save workflow')
  await screen.findByText('Edit latest copy')
  expect(button('Save workflow')).toBeDisabled()
  expect(screen.getByLabelText('Shared notes')).toHaveValue('Local change')
  click('Edit latest copy')
  expect(screen.getByLabelText('Shared notes')).toHaveValue('Latest change')
  fireEvent.click(screen.getByText('Your earlier edits'))
  expect(screen.getByText('Local change')).toBeVisible()
  await waitFor(() => expect(button('Save workflow')).toBeEnabled())
  expect(post).toHaveBeenCalledTimes(1)
})
