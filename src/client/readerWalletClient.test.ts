import { HTTPWalletJSON } from '@bsv/sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ReaderWalletClient } from './readerWalletClient'

describe('PaperTrade desktop wallet transport', () => {
  const denial = { code: 'ERR_PERMISSION_DENIED', message: 'The user has denied the request for permission.' }

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('waits for browser consent on the read-only probe and keeps later calls independent', async () => {
    let allow: (() => void) | undefined
    const browserFetch = vi.fn<typeof fetch>()
      .mockImplementationOnce(async () => await new Promise(resolve => {
        allow = () => resolve(Response.json({ version: 'metanet-1.2.3' }))
      }))
      .mockResolvedValueOnce(Response.json({ network: 'testnet' }))
    vi.stubGlobal('fetch', browserFetch)
    const client = new ReaderWalletClient('auto', 'papertrade.example')
    const request = new AbortController()
    const connected = client.connectDesktopWallet(request.signal)
    const probe = browserFetch.mock.calls[0][0]
    expect(probe).toBeInstanceOf(Request)
    expect(probe).toMatchObject({ url: 'https://localhost:2121/getVersion', method: 'POST' })
    allow?.()
    await connected
    request.abort()
    await expect(client.getNetwork({})).resolves.toEqual({ network: 'testnet' })
    expect(browserFetch).toHaveBeenCalledTimes(2)
    const read = browserFetch.mock.calls[1][0]
    expect(read).toMatchObject({ url: 'https://localhost:2121/getNetwork', method: 'POST' })
    expect((read as Request).signal.aborted).toBe(false)
  })

  it('cancels discovery when the reader leaves', async () => {
    const browserFetch = vi.fn<typeof fetch>(async (input) => await new Promise((_resolve, reject) => {
      const { signal } = input as Request
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    }))
    vi.stubGlobal('fetch', browserFetch)
    const client = new ReaderWalletClient('auto', 'papertrade.example')
    const request = new AbortController()
    const connected = client.connectDesktopWallet(request.signal)
    request.abort()
    await expect(connected).rejects.toHaveProperty('name', 'AbortError')
    expect(browserFetch).toHaveBeenCalledTimes(1)
  })

  it.each([
    { status: 400, body: denial, explicit: true },
    { status: 400, body: { message: denial.message }, explicit: false },
    { status: 400, body: { ...denial, retryable: true }, explicit: false },
    { status: 400, body: { ...denial, extra: 'x'.repeat(4096) }, explicit: false },
    { status: 500, body: denial, explicit: false }
  ])('preserves only definite pre-signing denials on createAction ($status, $explicit)', async ({ status, body, explicit }) => {
    const request: typeof fetch = async () => Response.json(body, { status })
    const bridge = new HTTPWalletJSON('papertrade.example', 'https://localhost:2121', request)
    const client = new ReaderWalletClient(bridge, 'papertrade.example')
    const result = client.createAction({ description: 'Unlock PaperTrade page 5' })
    if (explicit) await expect(result).rejects.toMatchObject({ code: 'ERR_PERMISSION_DENIED' })
    else await expect(result).rejects.not.toMatchObject({ code: 'ERR_PERMISSION_DENIED' })
  })
})
