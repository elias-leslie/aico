import { Store } from '@aico/session-engine/store'
import { describe, expect, it, vi } from 'vitest'
import { CoordinationDocs } from './docs'
import { SessionMail } from './mail'

const from = 'd0000001'
const to = 'd0000002'
const id = 'aabbcc'
const project = 'sample'
const message = {
  action: 'send',
  id,
  from,
  to,
  project,
  text: 'Check the uploaded brief.',
  fyi: false,
}

function side(widget: string) {
  const docs = new CoordinationDocs(new Store(':memory:').db)
  const notify = vi.fn()
  const withdraw = vi.fn()
  const exchange = vi.fn<(host: string, body: Record<string, unknown>) => Promise<unknown>>()
  const projectOf = vi.fn(async (id: string) => (id === widget ? project : undefined))
  const mail = new SessionMail({ docs, notify, withdraw, exchange, projectOf })
  const rows = () => docs.get('_coord').doc.messages as Record<string, unknown>[]
  function replace(...messages: Record<string, unknown>[]) {
    docs.put(
      '_coord',
      { messages, identities: { private: 'kept local' } },
      docs.get('_coord').version,
    )
  }
  return { mail, docs, notify, withdraw, exchange, projectOf, rows, replace }
}

const outbound = {
  id,
  project,
  from: 'cc:123456',
  to: to + '@guest',
  from_window: from,
  to_window: to,
  host: 'guest',
  outgoing: true,
  text: message.text,
  state: 'open',
  created: new Date().toISOString(),
  source_key: 'local test key',
}

describe('session mail', () => {
  it('preserves the owner ledger and supports a remote ack, a return message and confirmation', async () => {
    const a = side(from),
      b = side(to)
    a.replace(outbound)
    a.exchange.mockImplementation(async (_, p) => b.mail.receive('home', p))
    b.exchange.mockImplementation(async (_, p) => a.mail.receive('guest', p))
    await a.mail.forward({ action: 'send', id, from, text: 'forged override', host: 'other' })
    expect(a.exchange).toHaveBeenCalledWith('guest', message)
    expect(b.rows()).toMatchObject([
      { id, from: from + '@home', to, state: 'open', text: message.text },
    ])
    expect(b.notify).toHaveBeenCalledWith(to, id, false)
    b.replace({
      ...b.rows()[0],
      to: 'codex:333333',
      state: 'acked',
      intent: 'yes',
      note: 'review complete',
      eta_min: null,
    })
    await b.mail.forward({ action: 'ack', id, from: to })
    await b.mail.forward({ action: 'ack', id, from: to })
    expect(a.notify).toHaveBeenCalledTimes(1)
    expect(a.rows()).toMatchObject([
      { state: 'acked', intent: 'yes', acked_by: to + '@guest', note: 'review complete' },
    ])
    expect(a.docs.get('_coord').doc.identities).toEqual({ private: 'kept local' })
    a.replace({ ...a.rows()[0], state: 'closed' })
    await a.mail.forward({ action: 'close', id, from })
    expect(b.rows()[0]?.state).toBe('closed')
    expect(b.withdraw).toHaveBeenCalledWith(to, id)
    b.replace(...b.rows(), {
      ...outbound,
      id: '033005',
      host: 'home',
      from_window: to,
      to_window: from,
    })
    await b.mail.forward({ action: 'send', id: '033005', from: to })
    expect(a.rows()[1]).toMatchObject({ from: to + '@guest', to: from, state: 'open' })
  })
  it('reuses the request after a lost response, without a duplicate notification, even after adoption', async () => {
    const a = side(from),
      b = side(to)
    a.replace(outbound)
    a.exchange
      .mockImplementationOnce(async (_, p) => {
        await b.mail.receive('home', p)
        throw new Error('lost')
      })
      .mockImplementation(async (_, p) => b.mail.receive('home', p))
    await expect(a.mail.forward({ action: 'send', id, from })).rejects.toThrow('lost')
    b.replace({ ...b.rows()[0], to: 'cc:123456' })
    await a.mail.forward({ action: 'send', id, from })
    expect(b.notify).toHaveBeenCalledTimes(1)
    expect(b.rows()).toHaveLength(1)
    await expect(b.mail.receive('home', { ...message, text: 'different' })).rejects.toMatchObject({
      status: 409,
    })
    await b.mail.receive('home', { ...message, action: 'close', withdraw: true })
    expect(b.rows()[0]).toMatchObject({ state: 'closed', withdrawn: true })
    await expect(
      b.mail.receive('home', { ...message, action: 'close', withdraw: false }),
    ).rejects.toMatchObject({ status: 409 })
  })
  it('checks a return message as a new request and renews an expired ETA', async () => {
    const a = side(from)
    const eta = {
      ...message,
      action: 'ack',
      from: to,
      to: from,
      intent: 'eta',
      eta: 10,
      note: null,
    }
    a.replace({
      ...outbound,
      state: 'acked',
      intent: 'eta',
      eta_min: 10,
      note: null,
      acked_at: new Date(Date.now() - 11 * 60_000).toISOString(),
    })
    await a.mail.receive('guest', eta)
    expect(a.notify).toHaveBeenCalledOnce()
    await a.mail.receive('guest', eta)
    expect(a.notify).toHaveBeenCalledOnce()
    await expect(
      a.mail.receive('guest', { ...eta, action: 'reply', parent: id }),
    ).rejects.toMatchObject({ status: 403 })
  })
  it('silently stores FYIs and does not let them stand in for approvals', async () => {
    const b = side(to)
    await b.mail.receive('home', { ...message, fyi: true })
    expect(b.rows()[0]?.state).toBe('fyi')
    expect(b.notify).not.toHaveBeenCalled()
    await expect(
      b.mail.receive('home', { ...message, action: 'ack', intent: 'yes' }),
    ).rejects.toMatchObject({ status: 403 })
  })
  it('rejects a missing session, cross-project or forged answers, and unrelated reply targets', async () => {
    const a = side(from)
    a.replace(outbound)
    const reply = { ...message, from: to, to: from, action: 'ack', intent: 'yes', note: 'done' }
    for (const bad of [
      { from: 'aaa11111' },
      { to: 'ffffdddd' },
      { project: 'private' },
      { id: 'abc456' },
      { action: 'reply', parent: 'abcdab' },
      { action: 'close' },
      { action: 'approval' },
    ]) {
      await expect(a.mail.receive('guest', { ...reply, ...bad })).rejects.toMatchObject({
        status: 403,
      })
    }
    await expect(a.mail.receive('imposter', reply)).rejects.toMatchObject({ status: 403 })
    await expect(a.mail.forward({ action: 'ack', id, from })).rejects.toMatchObject({ status: 403 })
    expect(a.rows()).toEqual([outbound])
    expect(a.notify).not.toHaveBeenCalled()
    expect(a.exchange).not.toHaveBeenCalled()
  })
})
