import { once } from 'node:events'
import { runInNewContext } from 'node:vm'
import { createAuthMiddleware } from '@bsv/auth-express-middleware'
import { PrivateKey, ProtoWallet, type WalletInterface } from '@bsv/sdk'
import express from 'express'
import { describe, expect, it, vi } from 'vitest'
import { clearReaderSession, readerAccessSession, readerCheckout, ReaderPaymentDeclinedError, readerWallet } from './readerCheckout'
import { checkReaderNetwork, readerWalletIsSwitchingProfiles } from './readerNetwork'

const requestedPayment = {
  description: 'Unlock the page',
  outputs: [{ satoshis: 25, lockingScript: '51', outputDescription: 'Page payment' }]
}

describe('Reader checkout', () => {
  it('recognizes a temporary profile transition without classifying unrelated wallet failures', () => {
    expect(readerWalletIsSwitchingProfiles(new Error('Wallet profile is changing. Wait for it to finish before trying again.'))).toBe(true)
    expect(readerWalletIsSwitchingProfiles(new Error('Wallet profile changed before this call started.'))).toBe(true)
    expect(readerWalletIsSwitchingProfiles('Wallet authentication: Your wallet changed. Check access again.')).toBe(true)
    expect(readerWalletIsSwitchingProfiles(new Error('Wallet authentication is unavailable.'))).toBe(false)
    expect(readerWalletIsSwitchingProfiles(new Error('Payment response lost.'))).toBe(false)
  })

  it('retries only a wallet-startup network rejection and respects cancellation', async () => {
    vi.useFakeTimers()
    try {
      const transitioning = new Error('Wallet profile is changing. Wait for it to finish before trying again.')
      const getNetwork = vi.fn().mockRejectedValueOnce(transitioning).mockResolvedValue({ network: 'mainnet' })
      const wallet = { getNetwork, getHeaderForHeight: vi.fn() }
      const connected = checkReaderNetwork('main', wallet, new AbortController().signal)
      await vi.advanceTimersByTimeAsync(750)
      await expect(connected).resolves.toBeUndefined()
      expect(getNetwork).toHaveBeenCalledTimes(2)

      getNetwork.mockReset().mockRejectedValue(transitioning)
      const controller = new AbortController()
      const cancelled = expect(checkReaderNetwork('main', wallet, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
      await vi.advanceTimersByTimeAsync(1)
      controller.abort()
      await cancelled
      await vi.advanceTimersByTimeAsync(750)
      expect(getNetwork).toHaveBeenCalledOnce()

      getNetwork.mockReset().mockRejectedValue(new Error('Wallet connection timed out.'))
      await expect(checkReaderNetwork('main', wallet, new AbortController().signal)).rejects.toThrow('timed out')
      expect(getNetwork).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('uses one genuine authenticated handshake for successive access checks on the same reader profile', async () => {
    const merchant = new ProtoWallet(PrivateKey.fromRandom()) as unknown as WalletInterface
    const wallet = new ProtoWallet(PrivateKey.fromRandom()) as unknown as WalletInterface
    const patient = vi.fn()
    wallet.createAction = patient
    const app = express()
    const handshake = vi.fn()
    app.use(express.json())
    app.use('/.well-known/auth', (_req, _res, next) => {
      handshake()
      next()
    })
    app.use(createAuthMiddleware({ wallet: merchant }))
    app.get('/page', (_req, res) => res.json({ access: 'owned' }))
    const server = app.listen(0, '127.0.0.1')
    try {
      await once(server, 'listening')
      const address = server.address()
      if (address == null || typeof address === 'string') throw new Error('Expected a bound HTTP port.')
      const origin = `http://127.0.0.1:${address.port}`
      const { publicKey: profile } = await wallet.getPublicKey({ identityKey: true })
      const { publicKey: peerIdentity } = await merchant.getPublicKey({ identityKey: true })
      const scope = { chain: 'ttn' as const, profile, origin, peerIdentity, originator: 'localhost' }
      const first = readerAccessSession(wallet, scope)
      const firstResult = await first.fetch(origin + '/page?purchase=check')
      expect(firstResult.headers.get('x-bsv-auth-identity-key')).toBe(peerIdentity)
      await expect(firstResult.json()).resolves.toEqual({ access: 'owned' })
      const next = readerAccessSession(wallet, scope)
      expect(next).toBe(first)
      await expect((await next.fetch(origin + '/page?purchase=check')).json()).resolves.toEqual({ access: 'owned' })
      expect(handshake).toHaveBeenCalledOnce()
      expect(patient).not.toHaveBeenCalled()
      expect(readerAccessSession(wallet, { ...scope, profile: peerIdentity })).not.toBe(first)
      const afterChange = readerAccessSession(wallet, scope)
      expect(afterChange).not.toBe(first)
      expect(readerAccessSession(wallet, { ...scope, peerIdentity: undefined })).not.toBe(afterChange)
    } finally {
      clearReaderSession()
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => {
        server.close(error => error == null ? resolve() : reject(error))
      })
    }
  })

  it('lets an access check authenticate but never create a payment', async () => {
    const createAction = vi.fn()
    const getNetwork = vi.fn().mockResolvedValue({ network: 'testnet' })
    const wallet = readerWallet({ createAction, getNetwork } as unknown as WalletInterface)
    await expect(wallet.getNetwork({})).resolves.toEqual({ network: 'testnet' })
    await expect(wallet.createAction(requestedPayment)).rejects.toThrow('Checking access does not allow a payment.')
    expect(createAction).not.toHaveBeenCalled()
  })

  it('authorizes the quoted amount once even if checkout creates a new client', async () => {
    const create = vi.fn().mockResolvedValue({ txid: 'receipt' })
    const started = vi.fn()
    const authorized = readerCheckout(25, 2, new AbortController().signal, started, vi.fn())
    const changedQuote = { ...requestedPayment, outputs: [{ ...requestedPayment.outputs[0], satoshis: 26 }] }
    await expect(authorized(create)(changedQuote)).rejects.toThrow('price changed')
    expect(create).not.toHaveBeenCalled()
    const original = {
      ...requestedPayment,
      description: 'HTTP request payment',
      options: { acceptDelayedBroadcast: false, randomizeOutputs: false },
      labels: ['papertrade']
    }
    await expect(authorized(create)(original, 'papertrade.example')).resolves.toEqual({ txid: 'receipt' })
    await expect(authorized(create)(requestedPayment)).rejects.toThrow('already has a payment request')
    expect(create).toHaveBeenCalledTimes(1)
    expect(create).toHaveBeenCalledWith({
      ...original,
      description: 'Unlock PaperTrade page 2',
      outputs: [{ ...original.outputs[0], outputDescription: 'PaperTrade page 2 purchase' }]
    }, 'papertrade.example')
    expect(started).toHaveBeenCalledTimes(1)
  })

  it('rejects an identity switch before authorizing or reconciling the original payment', async () => {
    const createAction = vi.fn()
    const getPublicKey = vi.fn().mockResolvedValueOnce({ publicKey: 'original' }).mockResolvedValueOnce({ publicKey: 'different' })
    const wallet = readerWallet({ createAction, getPublicKey } as unknown as WalletInterface, undefined, 'original')
    await expect(wallet.getPublicKey({ identityKey: true })).resolves.toEqual({ publicKey: 'original' })
    await expect(wallet.getPublicKey({ identityKey: true })).rejects.toThrow('Your wallet changed.')
    expect(createAction).not.toHaveBeenCalled()
  })

  it('reports approved payment only after active checkout receives signed bytes', async () => {
    const approved = vi.fn()
    const authorize = (signal: AbortSignal): ReturnType<typeof readerCheckout> =>
      readerCheckout(25, 2, signal, vi.fn(), vi.fn(), approved)
    const controller = new AbortController()
    const unsigned = { signableTransaction: { reference: 'draft', tx: [1] } }
    const signed = { txid: 'receipt', tx: [1] }
    await expect(authorize(controller.signal)(vi.fn().mockResolvedValue(unsigned))(requestedPayment)).resolves.toBe(unsigned)
    expect(approved).not.toHaveBeenCalled()
    const interrupted = new AbortController()
    await expect(authorize(interrupted.signal)(async () => {
      interrupted.abort()
      return signed
    })(requestedPayment)).resolves.toBe(signed)
    expect(approved).not.toHaveBeenCalled()
    await expect(authorize(controller.signal)(async () => {
      expect(approved).not.toHaveBeenCalled()
      return signed
    })(requestedPayment)).resolves.toBe(signed)
    expect(approved).toHaveBeenCalledOnce()
  })

  it.each([{ code: 'ERR_PERMISSION_DENIED' }, { code: 1, permissionDenied: true }])(
    'clears the attempt only after the wallet declined before signing (%j)', async (fields) => {
      const denied = Object.assign(new Error('Permission denied.'), fields)
      const create = vi.fn().mockRejectedValue(denied)
      const clear = vi.fn()
      const authorize = readerCheckout(25, 2, new AbortController().signal, vi.fn(), clear)
      await expect(authorize(create)(requestedPayment)).rejects.toBeInstanceOf(ReaderPaymentDeclinedError)
      expect(clear).toHaveBeenCalledOnce()
      await expect(authorize(create)(requestedPayment)).rejects.toThrow('already has a payment request')
      expect(create).toHaveBeenCalledOnce()
    }
  )

  it.each([{}, { code: 1 }, { code: 1, permissionDenied: false }, { code: 1, permissionDenied: 'true' }])(
    'keeps the original attempt when failure could have happened after sending (%j)', async (fields) => {
      const unknown = Object.assign(new Error('Permission denied.'), fields)
      const create = vi.fn().mockRejectedValue(unknown)
      const clear = vi.fn()
      const authorize = readerCheckout(25, 2, new AbortController().signal, vi.fn(), clear)
      await expect(authorize(create)(requestedPayment)).rejects.toBe(unknown)
      expect(clear).not.toHaveBeenCalled()
    }
  )

  it('accepts an explicit wallet denial created in another JavaScript realm', async () => {
    const denied: unknown = runInNewContext("Object.assign(new Error('Permission denied.'), { code: 1, permissionDenied: true })")
    expect(denied).not.toBeInstanceOf(Error)
    const create = vi.fn().mockRejectedValue(denied)
    const clear = vi.fn()
    const authorize = readerCheckout(25, 2, new AbortController().signal, vi.fn(), clear)
    await expect(authorize(create)(requestedPayment)).rejects.toBeInstanceOf(ReaderPaymentDeclinedError)
    expect(clear).toHaveBeenCalledOnce()
  })

  it('does not infer a denial from an inherited flag or invoke an accessor', async () => {
    const unknown = Object.assign(Object.create({ permissionDenied: true }), { message: 'Permission denied.' })
    const readCode = vi.fn().mockReturnValue('ERR_PERMISSION_DENIED')
    Object.defineProperty(unknown, 'code', { get: readCode })
    const create = vi.fn().mockRejectedValue(unknown)
    const clear = vi.fn()
    const authorize = readerCheckout(25, 2, new AbortController().signal, vi.fn(), clear)
    await expect(authorize(create)(requestedPayment)).rejects.toBe(unknown)
    expect(readCode).not.toHaveBeenCalled()
    expect(clear).not.toHaveBeenCalled()
  })
})
