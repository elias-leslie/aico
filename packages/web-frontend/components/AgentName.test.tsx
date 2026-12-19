import { agentName, agentNameCount } from '@aico/shared/agent-name'
import { render, screen } from '@testing-library/react'
import { expect, it } from 'vitest'
import { AgentPrefix, agentNameColor } from './AgentName'
import { MessageText } from './collab/TeamConversation'
import { SessionTitle } from './SessionTitle'

it('assigns every bank name a distinct stable tint independent of casing', () => {
  const colors = new Set()
  for (let i = 0; i < agentNameCount; i++) {
    const name = agentName(i.toString(16).padStart(8, '0'))!
    const color = agentNameColor(name)
    expect(color).toBeTruthy()
    expect(agentNameColor(name.toLowerCase())).toBe(color)
    colors.add(color)
  }
  expect(colors.size).toBe(agentNameCount)
  expect(agentNameColor('not-an-agent')).toBeUndefined()
})

it('keeps the chosen color on the name and leaves the separator and task separate', () => {
  const { container } = render(
    <>
      <AgentPrefix name="Rey" />
      <SessionTitle name="Fix search" agentName="Rey" project="Aico" />
    </>,
  )
  for (const el of screen.getAllByText('Rey')) {
    expect(el).toHaveStyle({ color: '#85dbff' })
    expect(el.textContent).toBe('Rey')
  }
  expect(container).toHaveTextContent('Rey · Rey · AicoFix search')
  expect(screen.getByTitle('Rey · Aico')).toHaveTextContent('Rey · Aico')
})

it('colors standalone Team mentions and leaves code, email addresses and URLs intact', () => {
  const { container } = render(
    <MessageText
      text={
        '@seal, @nova. @NobodyHere person@Rey @Draco.dev https://example.org/@Rey `@Mochi`'
      }
    />,
  )
  expect(screen.getByText('@seal')).toHaveStyle({ color: '#f6a2c9' })
  expect(screen.getByText('@nova')).toBeVisible()
  expect(screen.getByText('@Mochi').tagName).toBe('CODE')
  expect(screen.getByRole('link')).toHaveTextContent('https://example.org/@Rey')
  expect(container.querySelectorAll('span[style]')).toHaveLength(2)
})
