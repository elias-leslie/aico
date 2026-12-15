import type {
  ProjectWorkflow,
  WorkflowList,
} from '@aico/shared/project-workflow'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { ProjectWorkflows } from './ProjectWorkflows'
import { WorkflowWorkspace } from './WorkflowWorkspace'

type DiagramProps = ComponentProps<
  typeof import('./WorkflowDiagram').WorkflowDiagram
>
const draw = vi.hoisted(() => vi.fn<(props: DiagramProps) => void>())
vi.mock('./WorkflowDiagram', async (importOriginal) => {
  const { WorkflowDiagram } =
    await importOriginal<typeof import('./WorkflowDiagram')>()
  return {
    WorkflowDiagram: (props: DiagramProps) => {
      draw(props)
      return <WorkflowDiagram {...props} />
    },
  }
})
const diagram = () => draw.mock.lastCall![0]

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
function show(owner = false, workflows = [workflow], desktop = false) {
  vi.stubGlobal('matchMedia', () => ({
    matches: desktop,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }))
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
  const client = new QueryClient()
  const view = (viewer: string | null) => (
    <QueryClientProvider client={client}>
      <WorkflowWorkspace name="App">
        <ProjectWorkflows project="app" viewer={viewer} />
      </WorkflowWorkspace>
    </QueryClientProvider>
  )
  const { rerender } = render(view(owner ? null : contact.email))
  return {
    post,
    list,
    switchViewer: (viewer: string) => rerender(view(viewer)),
    refresh: () => act(() => client.invalidateQueries()),
  }
}
afterEach(() => {
  cleanup()
  draw.mockReset()
  vi.unstubAllGlobals()
})
const button = (name: string | RegExp) => screen.getByRole('button', { name })
const click = (name: string | RegExp) => fireEvent.click(button(name))
const fill = (name: string, value: string) =>
  fireEvent.change(screen.getByLabelText(name), { target: { value } })

it('opens a branch, preserves its destination after reordering, and lets an editor save without choosing other editors', async () => {
  const { post, list } = show()
  await screen.findByText('New member')
  expect(button('Steps')).toHaveAttribute('aria-pressed', 'true')
  expect(draw).not.toHaveBeenCalled()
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
  expect(screen.getByRole('checkbox', { name: /Editor/ })).not.toBeChecked()
  fireEvent.click(screen.getByRole('checkbox', { name: /Editor/ }))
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
  expect(await screen.findByText('Local change')).toBeVisible()
  await waitFor(() => expect(button('Save workflow')).toBeEnabled())
  expect(post).toHaveBeenCalledTimes(1)
})

it('edits the selected step in place and saves diagram and list changes as one shared draft', async () => {
  const { post, list } = show(false, [workflow], true)
  const canvas = await screen.findByLabelText('Workflow diagram')
  expect(button('Diagram')).toHaveAttribute('aria-pressed', 'true')
  expect(diagram().onChange).toBeUndefined()
  const node = button(/Step 2: Send/)
  node.focus()
  fireEvent.click(node)
  expect(node).toHaveFocus()
  expect(
    screen.getByRole('region', { name: 'Step details' }),
  ).toHaveTextContent('Thank them.')
  click('Edit step')
  expect(screen.getByLabelText('Workflow diagram')).toBe(canvas)
  expect(screen.getByLabelText('Step 2 name')).toHaveFocus()
  expect(screen.queryByLabelText('Step 1 name')).toBeNull()
  fill('Step 2 name', 'Ask about updates')
  fill('Details', 'Updates are optional.')
  const position = { x: -12.25, y: 29 }
  act(() => {
    const [first, second] = diagram().steps
    diagram().onChange!([first, { ...second, position }])
  })
  click('Move step 2 up')
  expect(diagram().selected).toBe(0)
  expect(diagram().steps[1].branches[0].to).toBe(1)
  click('Steps')
  expect(screen.getByLabelText('Step 1 name')).toHaveValue('Ask about updates')
  fill('Choice', 'With permission')
  fill('Shared notes', 'Keep the original.')
  click('Diagram')
  await screen.findByLabelText('Workflow diagram')
  expect(diagram().selected).toBe(0)
  expect(diagram().steps[0].position).toEqual(position)
  const renders = draw.mock.calls.length
  fill('Shared notes', 'Keep the original. Check permission.')
  expect(draw).toHaveBeenCalledTimes(renders)
  click('Walk through')
  expect(diagram().onChange).toBeUndefined()
  expect(screen.getByRole('region', { name: 'Walkthrough' })).toHaveTextContent(
    'Updates are optional.',
  )
  click('End walkthrough')
  expect(diagram().onChange).toBeDefined()
  expect(post).not.toHaveBeenCalled()
  const saved = {
    ...workflow,
    notes: 'Keep the original. Check permission.',
    steps: [
      {
        title: 'Ask about updates',
        detail: 'Updates are optional.',
        position,
        branches: [],
      },
      { ...draft.steps[0], branches: [{ label: 'With permission', to: 1 }] },
    ],
  }
  post.mockImplementationOnce(() => {
    list.workflows = [{ ...saved, version: 'two' }]
    return Response.json({ workflow: list.workflows[0] })
  })
  click('Save workflow')
  expect(post).toHaveBeenCalledWith({ action: 'save', workflow: saved })
  await screen.findByText('Keep the original. Check permission.')
  expect(diagram().onChange).toBeUndefined()
  expect(diagram().steps).toEqual(saved.steps)
  expect(screen.getByText('Source · Example.pdf')).toBeVisible()
})

it('keeps the actual route through a loop, a merge and a terminal step across views', async () => {
  const { post } = show(false, [
    {
      ...workflow,
      steps: [
        { title: 'Start', detail: '', branches: [] },
        {
          title: 'Share details?',
          detail: 'Ask first.',
          branches: [
            { label: 'Yes', to: 3 },
            { label: 'Skip', to: 4 },
          ],
        },
        { title: 'Get permission', detail: '', branches: [] },
        {
          title: 'Review',
          detail: '',
          branches: [
            { label: 'Change answer', to: 2 },
            { label: 'Finish', to: 5 },
          ],
        },
        { title: 'Done', detail: 'No more updates.', branches: [] },
      ],
    },
  ])
  await screen.findByText('New member')
  click('Walk through')
  expect(button('Back')).toBeDisabled()
  click(/Next.*Share details/)
  click(/Yes.*Get permission/)
  click(/Next.*Review/)
  click(/Change answer.*Share details/)
  click(/Skip.*Review/)
  click('Diagram')
  await screen.findByLabelText('Workflow diagram')
  expect(diagram().path).toEqual([0, 1, 2, 3, 1, 3])
  expect(diagram().pathBranches).toEqual([null, 0, null, 0, 1])
  expect(diagram().selected).toBe(3)
  const panel = screen.getByRole('dialog') as HTMLDialogElement
  panel.close = vi.fn()
  panel.showModal = vi.fn()
  panel.show = vi.fn()
  const canvas = screen.getByLabelText('Workflow diagram')
  click('Expand')
  click('Return to project')
  expect(screen.getByLabelText('Workflow diagram')).toBe(canvas)
  expect(diagram().pathBranches).toEqual([null, 0, null, 0, 1])
  act(() => diagram().onSelect(0))
  click('Resume at step 4')
  click(/Choice Change answer to step 2/)
  expect(diagram().path).toEqual([0, 1, 2, 3, 1, 3, 1])
  expect(diagram().pathBranches?.at(-1)).toBe(0)
  click('Back')
  fireEvent.click(
    within(screen.getByRole('region', { name: 'Walkthrough' })).getByRole(
      'button',
      { name: /Finish.*Done/ },
    ),
  )
  expect(screen.getByText('End of path')).toBeVisible()
  expect(screen.getByRole('region', { name: 'Walkthrough' })).toHaveTextContent(
    'No more updates.',
  )
  click('Back')
  click('Back')
  expect(diagram().path).toEqual([0, 1, 2, 3, 1])
  click('Back')
  expect(diagram().selected).toBe(3)
  click('Back')
  expect(diagram().selected).toBe(2)
  click('Restart')
  expect(diagram().path).toEqual([0])
  click('End walkthrough')
  expect(diagram().path).toBeUndefined()
  expect(post).not.toHaveBeenCalled()
})

it('selects an incomplete step before saving, then cancels changes without mutating the original', async () => {
  const { post } = show(false, [workflow], true)
  await screen.findByLabelText('Workflow diagram')
  click('Edit workflow')
  click('Add step')
  expect(screen.getByLabelText('Step 3 name')).toHaveFocus()
  fill('Step 3 name', 'Withdraw')
  click('Add choice')
  click(/Step 1: Ask/)
  expect(screen.getByText('Step 1')).toHaveFocus()
  click('Save workflow')
  expect(screen.getByRole('alert')).toHaveTextContent('step 3')
  expect(screen.getByLabelText('Choice')).toHaveFocus()
  expect(diagram().selected).toBe(2)
  expect(post).not.toHaveBeenCalled()
  fill('Choice', 'Try again')
  expect(screen.queryByRole('alert')).toBeNull()
  click('Cancel')
  expect(diagram().steps).toEqual(workflow.steps)
  expect(diagram().selected).toBeNull()
  expect(diagram().onChange).toBeUndefined()
})

it('stops at separate outcomes and backs out of a self-loop without starting a new route', async () => {
  show(false, [
    {
      ...workflow,
      steps: [
        {
          title: 'Approve the listing?',
          detail: '',
          branches: [
            { label: 'Review again', to: 1 },
            { label: 'Approve', to: 2 },
            { label: 'Withdraw', to: 3 },
          ],
        },
        { title: 'Listed', detail: 'Visible to visitors.', branches: [] },
        { title: 'Withdrawn', detail: 'Removed from search.', branches: [] },
      ],
    },
  ])
  await screen.findByText('New member')
  click('Walk through')
  click(/Review again/)
  expect(button('Back')).toBeEnabled()
  click(/Approve.*Listed/)
  expect(screen.getByText('End of path')).toBeVisible()
  expect(screen.queryByText('Withdrawn')).toBeNull()
  click('Back')
  click('Back')
  expect(button('Back')).toBeDisabled()
  click(/Withdraw.*Withdrawn/)
  expect(screen.getByText('Removed from search.')).toBeVisible()
  expect(screen.getByText('End of path')).toBeVisible()
  expect(draw).not.toHaveBeenCalled()
})

it('keeps legacy exits separate when adding and moving steps, and supports an explicit continuation', async () => {
  const original = {
    ...workflow,
    steps: [
      {
        title: 'Approve?',
        detail: '',
        branches: [
          { label: 'Yes', to: 2 },
          { label: 'No', to: 3 },
        ],
      },
      { title: 'Listed', detail: '', branches: [] },
      { title: 'Withdrawn', detail: '', branches: [] },
    ],
  }
  const { list, post } = show(false, [original])
  await screen.findByText('New member')
  click('Edit workflow')
  click('Add step')
  fill('Step 4 name', 'Review')
  click('Move step 3 up')
  click('Walk through')
  click(/Yes.*Listed/)
  expect(screen.getByText('End of path')).toBeVisible()
  click('Back')
  click(/No.*Withdrawn/)
  expect(screen.getByText('End of path')).toBeVisible()
  click('End walkthrough')
  fireEvent.click(
    within(screen.getByRole('region', { name: 'Step 3' })).getByLabelText(
      'End path here',
    ),
  )
  click('Walk through')
  click(/Yes.*Listed/)
  click(/Next.*Review/)
  expect(screen.getByText('End of path')).toBeVisible()
  click('End walkthrough')
  const saved = {
    ...original,
    steps: [
      {
        ...original.steps[0],
        branches: [
          { label: 'Yes', to: 3 },
          { label: 'No', to: 2 },
        ],
      },
      { ...original.steps[2], terminal: true },
      { ...original.steps[1], terminal: false },
      { title: 'Review', detail: '', branches: [], terminal: false },
    ],
  }
  post.mockImplementationOnce(() => {
    list.workflows = [{ ...saved, version: 'two' }]
    return Response.json({ workflow: list.workflows[0] })
  })
  click('Save workflow')
  expect(post).toHaveBeenCalledWith({ action: 'save', workflow: saved })
  await screen.findByText('Review')
})

it('tracks the exact answer when two choices reach the same step and clears it on Back', async () => {
  show(
    false,
    [
      {
        ...workflow,
        steps: [
          {
            ...workflow.steps[0],
            branches: [
              { label: 'Email', to: 2 },
              { label: 'Phone', to: 2 },
            ],
          },
          workflow.steps[1],
        ],
      },
    ],
    true,
  )
  const canvas = await screen.findByLabelText('Workflow diagram')
  click('Walk through')
  const walk = within(screen.getByRole('region', { name: 'Walkthrough' }))
  fireEvent.click(walk.getByRole('button', { name: /Phone.*Send/ }))
  expect(diagram().pathBranches).toEqual([1])
  expect(walk.getByText(/Phone/)).toBeVisible()
  expect(canvas.querySelector('[data-edge-id="b-0-1"]')).toHaveAttribute(
    'data-emphasis',
    'path',
  )
  expect(canvas.querySelector('[data-edge-id="b-0-0"]')).not.toHaveAttribute(
    'data-emphasis',
    'path',
  )
  click('Back')
  expect(diagram().pathBranches).toEqual([])
  fireEvent.click(walk.getByRole('button', { name: /Email.*Send/ }))
  expect(diagram().pathBranches).toEqual([0])
  expect(canvas.querySelector('[data-edge-id="b-0-0"]')).toHaveAttribute(
    'data-emphasis',
    'path',
  )
})

it('discards both copies after access is removed, including after access returns', async () => {
  const { post, list, refresh } = show()
  await screen.findByText('New member')
  click('Edit workflow')
  fill('Shared notes', 'Private edits')
  post.mockImplementationOnce(() => {
    list.workflows = [
      { ...workflow, notes: 'Changed elsewhere', version: 'two' },
    ]
    return Response.json({ detail: 'Conflict' }, { status: 409 })
  })
  click('Save workflow')
  await screen.findByText('Edit latest copy')
  click('Edit latest copy')
  fireEvent.click(screen.getByText('Your earlier edits'))
  await screen.findByText('Private edits')
  list.workflows = []
  await refresh()
  await screen.findByText('No workflows have been shared with you yet.')
  expect(screen.queryByText('Private edits')).toBeNull()
  expect(screen.queryByDisplayValue('Changed elsewhere')).toBeNull()
  expect(screen.queryByText('Save workflow')).toBeNull()
  list.workflows = [workflow]
  await refresh()
  await screen.findByText('New member')
  click('Edit workflow')
  expect(screen.queryByText('Your earlier edits')).toBeNull()
  expect(screen.getByLabelText('Shared notes')).toHaveValue('Original note')
})

it('does not carry unsaved changes into a different viewer on the same project', async () => {
  const { switchViewer } = show()
  await screen.findByText('New member')
  click('Edit workflow')
  fill('Shared notes', 'Private edits')
  switchViewer('another@example.com')
  expect(screen.queryByDisplayValue('Private edits')).toBeNull()
  await screen.findByText('Original note')
  expect(screen.queryByText('Save workflow')).toBeNull()
})

it('compares earlier layout and sharing, then restores only positions by name onto the latest copy', async () => {
  const position = { x: 30, y: -60 }
  const { post, list } = show(
    true,
    [{ ...workflow, editors: [contact.email] }],
    true,
  )
  await screen.findByLabelText('Workflow diagram')
  click('Edit workflow')
  act(() =>
    diagram().onChange!([
      { ...workflow.steps[0], position },
      workflow.steps[1],
    ]),
  )
  const latest = {
    ...workflow,
    version: 'two',
    notes: 'Keep this.',
    editors: [],
    steps: [
      workflow.steps[1],
      {
        ...workflow.steps[0],
        detail: 'New detail',
        branches: [{ label: 'Now', to: 1 }],
      },
    ],
  }
  post.mockImplementationOnce(() => {
    list.workflows = [latest]
    return Response.json({ detail: 'Conflict' }, { status: 409 })
  })
  click('Save workflow')
  await screen.findByText('Edit latest copy')
  click('Edit latest copy')
  fireEvent.click(screen.getByText('Your earlier edits'))
  await screen.findByText('Earlier access · editor@example.com')
  expect(screen.getAllByLabelText('Workflow diagram')).toHaveLength(2)
  expect(screen.getAllByRole('button', { name: 'Reset layout' })).toHaveLength(
    1,
  )
  click('Use earlier layout')
  expect(screen.getByLabelText('Shared notes')).toHaveValue('Keep this.')
  expect(screen.getByRole('checkbox', { name: /Editor/ })).not.toBeChecked()
  const restored = {
    ...latest,
    steps: [latest.steps[0], { ...latest.steps[1], position }],
  }
  post.mockImplementationOnce(() => {
    list.workflows = [{ ...restored, version: 'three' }]
    return Response.json({ workflow: list.workflows[0] })
  })
  click('Save workflow')
  expect(post).toHaveBeenLastCalledWith({ action: 'save', workflow: restored })
  await screen.findByText('Keep this.')
})

it('keeps the unsaved form available when drawing fails', async () => {
  const { post } = show()
  await screen.findByText('New member')
  click('Edit workflow')
  fill('Step 2 name', 'Keep this edit')
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    draw.mockImplementation(() => {
      throw new Error('Diagram unavailable')
    })
    click('Diagram')
    await screen.findByText('Switch to Steps')
    click('Switch to Steps')
    expect(screen.getByLabelText('Step 2 name')).toHaveValue('Keep this edit')
    expect(post).not.toHaveBeenCalled()
  } finally {
    log.mockRestore()
  }
})

it('clears an unsaved draft after a forbidden save even when the refresh fails', async () => {
  const { post } = show()
  await screen.findByText('New member')
  click('Edit workflow')
  fill('Shared notes', 'Private changes')
  post.mockImplementationOnce(() => {
    vi.stubGlobal('fetch', async () =>
      Response.json({ detail: 'Offline' }, { status: 503 }),
    )
    return Response.json({ detail: 'Access removed' }, { status: 403 })
  })
  click('Save workflow')
  await screen.findByText('Access removed')
  expect(screen.queryByDisplayValue('Private changes')).toBeNull()
  expect(screen.queryByText('New member')).toBeNull()
})
