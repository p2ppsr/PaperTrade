import { HTTPWalletJSON, HTTPWalletWire, PrivateKey, WalletWireTransceiver } from '@bsv/sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bindReaderPurchase, DesktopWalletUnavailable, ReaderWalletClient } from './readerWalletClient'
import { readerCheckFailure, readerCheckout } from './readerCheckout'

describe('PaperTrade desktop wallet transport', () => {
  const denial = { code: 'ERR_PERMISSION_DENIED', message: 'The user has denied the request for permission.' }

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it.each([denial.message, 'Permission session ended.'])('reports ungranted reading access without inferring a cancellation from %s', async message => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ...denial, message }, { status: 400 }))
    const bridge = new HTTPWalletJSON('papertrade.example', 'https://localhost:2121', request)
    const client = new ReaderWalletClient(bridge, 'papertrade.example')
    const error = await client.getPublicKey({ identityKey: true }).catch((error: unknown) => error)
    expect(error).toMatchObject({ code: denial.code })
    expect(readerCheckFailure(error, false)).toEqual({
      reason: 'access_not_granted', message: 'Reading access wasn’t granted. You can check again for free.'
    })
    expect(request.mock.calls.map(([url]) => url)).toEqual(['https://localhost:2121/getPublicKey'])
  })

  it('binds the SDK spend to the reviewed profile across the HTTP bridge', async () => {
    const identityKey = PrivateKey.fromRandom().toPublicKey().toString()
    const sessionToken = 'a'.repeat(64)
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({
        protocol: 'brc100-wallet-session-v1', identityKey, network: 'testnet', sessionToken, expiresAt: Date.now() + 30000
      }))
      .mockResolvedValueOnce(Response.json(denial, { status: 400 }))
    const client = new ReaderWalletClient(new HTTPWalletJSON('papertrade.example', 'https://localhost:2121', request), 'papertrade.example')
    const bound = await bindReaderPurchase(client, identityKey, 'testnet')
    await expect(bound.createAction({ description: 'Unlock PaperTrade page 2' })).rejects.toMatchObject({ code: 'ERR_PERMISSION_DENIED' })
    expect(request.mock.calls.map(([url]) => url)).toEqual(['https://localhost:2121/walletSession', 'https://localhost:2121/createAction'])
    expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toMatchObject({ identityKey, network: 'testnet' })
    expect(new Headers(request.mock.calls[1][1]?.headers).get('X-BSV-Wallet-Session')).toBe(sessionToken)
  })

  it('gives update guidance when a separate wallet runtime reports unsupported binding', async () => {
    const client = new ReaderWalletClient('auto', 'papertrade.example')
    const bind = vi.spyOn(client, 'bindSession').mockRejectedValue({ code: 'WALLET_SESSION_UNSUPPORTED' })
    const create = vi.spyOn(client, 'createAction')
    await expect(bindReaderPurchase(client, 'identity', 'testnet')).rejects.toThrow('Update your wallet')
    expect(bind).toHaveBeenCalledOnce()
    expect(create).not.toHaveBeenCalled()
  })

  it.each([404, 409, 503, 200])('never falls back to an unbound spend when binding fails with HTTP %i', async status => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({}, { status }))
      .mockResolvedValueOnce(Response.json({ network: 'mainnet' }))
    const client = new ReaderWalletClient(new HTTPWalletJSON('papertrade.example', 'https://localhost:2121', request), 'papertrade.example')
    const identityKey = PrivateKey.fromRandom().toPublicKey().toString()
    await expect(bindReaderPurchase(client, identityKey, 'mainnet')).rejects.toThrow(status === 404 ? 'Update your wallet' : 'Nothing was sent')
    expect(request).toHaveBeenCalledOnce()
    await expect(client.getNetwork({})).resolves.toEqual({ network: 'mainnet' })
    expect(request.mock.calls.map(([url]) => url)).toEqual(['https://localhost:2121/walletSession', 'https://localhost:2121/getNetwork'])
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

  it('explains a signed-out desktop wallet and checks again only when asked', async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({
        code: 'WALLET_NOT_AUTHENTICATED', walletReady: false, retryable: true
      }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ network: 'mainnet' }))
    const client = new ReaderWalletClient(new HTTPWalletJSON('papertrade.example', 'https://localhost:2121', request), 'papertrade.example')
    await expect(client.getNetwork({})).rejects.toThrow(/Sign in to your wallet.*check access.*free.*same profile/)
    expect(request).toHaveBeenCalledOnce()
    await expect(client.getNetwork({})).resolves.toEqual({ network: 'mainnet' })
    expect(request.mock.calls.map(([url]) => url)).toEqual(Array(2).fill('https://localhost:2121/getNetwork'))
  })

  it('keeps an unavailable permissions service distinct from being signed out', async () => {
    const request: typeof fetch = async () => Response.json({ code: 'NOT_READY' }, { status: 503 })
    const client = new ReaderWalletClient(new HTTPWalletJSON('papertrade.example', 'https://localhost:2121', request), 'papertrade.example')
    await expect(client.getNetwork({})).rejects.toThrow(/wait for your wallet.*check access/)
  })

  it('never interprets a failed payment response as a safe sign-in retry', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ code: 'WALLET_NOT_AUTHENTICATED' }, { status: 503 }))
    const bridge = new HTTPWalletJSON('papertrade.example', 'https://localhost:2121', request)
    const client = new ReaderWalletClient(bridge, 'papertrade.example')
    await expect(client.createAction({ description: 'Unlock PaperTrade page 2' })).rejects.not.toBeInstanceOf(DesktopWalletUnavailable)
    expect(request).toHaveBeenCalledOnce()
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

  it.each(['secure-json-api', 'json-api', 'Cicada'] as const)('checks the session-bound %s response before the SDK can discard mixed evidence', async route => {
    const identityKey = PrivateKey.fromRandom().toPublicKey().toString()
    const origin = route === 'secure-json-api' ? 'https://localhost:2121' : 'http://localhost:3321'
    const cases = [
      { ...denial, txid: 'b'.repeat(64) },
      { ...denial, message: 'blocked, seekPermission=false', retryable: true },
      { isError: true, code: 7, totalSatoshisNeeded: 30, moreSatoshisNeeded: 5, txid: 'b'.repeat(64) },
      denial
    ]
    for (const body of cases) {
      const request = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({
          protocol: 'brc100-wallet-session-v1', identityKey, network: 'testnet', sessionToken: 'a'.repeat(64), expiresAt: Date.now() + 30000
        }))
        .mockResolvedValueOnce(Response.json(body, { status: 400 }))
      const bridge = route === 'Cicada'
        ? new WalletWireTransceiver(new HTTPWalletWire('papertrade.example', 'http://localhost:3301', request))
        : new HTTPWalletJSON('papertrade.example', origin, request)
      const bound = await bindReaderPurchase(new ReaderWalletClient(bridge, 'papertrade.example'), identityKey, 'testnet')
      const cancel = vi.fn()
      const checkout = readerCheckout(25, 2, new AbortController().signal, () => 'saved-original', cancel)(bound.createAction.bind(bound))
      const action = { description: 'Unlock page 2', outputs: [{ satoshis: 25, lockingScript: '51', outputDescription: 'Page 2' }] }
      await expect(checkout(action)).rejects.toThrow(body === denial ? 'Purchase canceled' : 'Check access for the original payment')
      expect(cancel).toHaveBeenCalledTimes(body === denial ? 1 : 0)
      await expect(checkout(action)).rejects.toThrow('already has a payment request')
      expect(request.mock.calls.map(([url]) => url)).toEqual([origin + '/walletSession', origin + '/createAction'])
    }
  })

  it('retains the original purchase when an HTTP error is ambiguous', async () => {
    for (const body of [
      { ...denial, retryable: true },
      { ...denial, extra: 'x'.repeat(4096) },
      { ...denial, txid: 'b'.repeat(64) },
      { ...denial, tx: [1] },
      { ...denial, signableTransaction: {} },
      { isError: true, code: 7, totalSatoshisNeeded: 30, moreSatoshisNeeded: 5, txid: 'b'.repeat(64) }
    ]) {
      const request: typeof fetch = async () => Response.json(body, { status: 400 })
      const client = new ReaderWalletClient(new HTTPWalletJSON('papertrade.example', 'https://localhost:2121', request), 'papertrade.example')
      const cancel = vi.fn()
      const reserve = vi.fn().mockReturnValue('saved-original')
      const checkout = readerCheckout(25, 2, new AbortController().signal, reserve, cancel)(client.createAction.bind(client))
      await expect(checkout({ description: 'Unlock page 2', outputs: [{ satoshis: 25, lockingScript: '51', outputDescription: 'Page 2' }] }))
        .rejects.toThrow('Check access for the original payment')
      expect(reserve).toHaveBeenCalledOnce()
      expect(cancel).not.toHaveBeenCalled()
    }
  })
})
