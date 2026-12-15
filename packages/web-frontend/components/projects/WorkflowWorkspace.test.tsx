import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { WorkflowSizeButton, WorkflowWorkspace } from './WorkflowWorkspace'

it('keeps the in-progress editor and walkthrough mounted when expanding and returning', () => {
  render(
    <WorkflowWorkspace name="Church finder">
      <WorkflowSizeButton />
      <input aria-label="Step title" />
    </WorkflowWorkspace>,
  )
  const panel = screen.getByRole('dialog') as HTMLDialogElement
  panel.showModal = vi.fn()
  panel.show = vi.fn()
  panel.close = vi.fn()
  const field = screen.getByLabelText('Step title')
  fireEvent.change(field, { target: { value: 'Ask for an introduction' } })
  fireEvent.click(screen.getByRole('button', { name: 'Expand' }))
  expect(panel.showModal).toHaveBeenCalledOnce()
  expect(
    screen.getByRole('button', { name: 'Return to project' }),
  ).toBeVisible()
  fireEvent(panel, new Event('cancel', { cancelable: true }))
  expect(panel.show).toHaveBeenCalledOnce()
  expect(screen.getByLabelText('Step title')).toBe(field)
  expect(field).toHaveValue('Ask for an introduction')
  expect(screen.getByRole('button', { name: 'Expand' })).toBeVisible()
})
