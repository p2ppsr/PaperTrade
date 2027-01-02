import { once } from 'node:events'
import { runInNewContext } from 'node:vm'
import { createAuthMiddleware } from '@bsv/auth-express-middleware'
import { createPaymentMiddleware } from '@bsv/payment-express-middleware'
import { LockingScript, MerklePath, P2PKH, PrivateKey, ProtoWallet, PublicKey, Transaction, UnlockingScript, Utils, WalletWireProcessor, WalletWireTransceiver, createNonce, type WalletInterface } from '@bsv/sdk'
import express from 'express'
import { describe, expect, it, vi } from 'vitest'
import { clearReaderSession, dispatchReaderAction, findOriginalReaderPayment, readerAccessSession, readerAuthFetch, readerAccessWasDeclined, readerCheckFailure, readerCheckout, ReaderPaymentDeclinedError, readerWallet, restoreReaderPaymentHeader, retryReaderPayment, walletFailureReason } from './readerCheckout'
import { checkReaderNetwork, readerWalletIsSwitchingProfiles } from './readerNetwork'
import { matchingReaderPayment, readerPaymentHeader, requireQuotedPage } from './readerPaymentJournal'
import { loadMinedTerraPayment, recoverOriginalReaderPayment } from '../server/originalReaderPayment'

const requestedPayment = {
  description: 'Unlock the page',
  outputs: [{ satoshis: 25, lockingScript: '51', outputDescription: 'Page payment' }]
}

describe('Reader checkout', () => {
  it('keeps provider text out of diagnostics and distinguishes an interrupted original receipt lookup', async () => {
    const denial = { code: 'ERR_PERMISSION_DENIED', message: 'Private wallet detail' }
    expect(walletFailureReason(denial)).toBe('permission_not_granted')
    expect(walletFailureReason({ ...denial, txid: 'a'.repeat(64) })).toBe('action_unconfirmed')
    expect(walletFailureReason(new Error('Private wallet detail'))).toBe('request_failed')
    const abort = new DOMException('Private wallet detail', 'AbortError')
    const listActions = vi.fn().mockRejectedValue(abort)
    const error = await findOriginalReaderPayment({ listActions }, '6f2e4d28-51ac-49cf-bd1b-9b66d43a8518', 'papertrade.example')
      .catch((error: unknown) => error)
    expect(listActions).toHaveBeenCalledOnce()
    expect(walletFailureReason(error)).toBe('request_interrupted')
    expect(readerCheckFailure(error, true)).toEqual({
      reason: 'access_incomplete', message: 'We couldn’t confirm access yet. Don’t pay again.'
    })
  })

  it('uses neutral guidance when Wallet Wire masks the reason a free check ended', async () => {
    const denial = Object.assign(new Error('The user has denied the request for permission.'), { code: 'ERR_PERMISSION_DENIED' })
    for (const cause of [denial, new Error('Unrelated wallet error')]) {
      const wallet = { getPublicKey: vi.fn().mockRejectedValue(cause), createAction: vi.fn() }
      const bridge = new WalletWireTransceiver(new WalletWireProcessor(wallet as unknown as WalletInterface))
      const error = await bridge.getPublicKey({ identityKey: true }, 'papertrade.example').catch((error: unknown) => error)
      expect(wallet.getPublicKey).toHaveBeenCalledOnce()
      expect(wallet.createAction).not.toHaveBeenCalled()
      expect(error).toMatchObject({ code: 1, message: 'Wallet operation failed' })
      expect(readerAccessWasDeclined(error)).toBe(false)
      expect(readerCheckFailure(error, false)).toEqual({
        reason: 'access_incomplete', message: 'The access check didn’t finish. You can check again for free.'
      })
      const cancel = vi.fn()
      const approve = readerCheckout(25, 4, new AbortController().signal, vi.fn(), cancel)
      await expect(approve(vi.fn().mockRejectedValue(error))(requestedPayment)).rejects.toBe(error)
      expect(cancel).not.toHaveBeenCalled()
    }
  })

  it.each([
    [{ code: 'ERR_PERMISSION_DENIED' }, 'access_not_granted'],
    [new DOMException('Closed', 'AbortError'), 'access_incomplete'],
    [new Error('No wallet available over any communication substrate. Install a BSV wallet today!'), 'wallet_unavailable'],
    [new Error('React Native wallet response timed out.'), 'wallet_response_timeout'],
    [new Error('Wallet connection timed out.'), 'wallet_response_timeout'],
    [new Error('XDM wallet response timed out.'), 'wallet_response_timeout'],
    [new Error('Timed out waiting for authenticated response.'), 'wallet_response_timeout']
  ])('keeps free checks separate from an unresolved original (%s)', (error, reason) => {
    expect(readerCheckFailure(error, false)).toMatchObject({ reason, message: expect.stringContaining('free') })
    expect(readerCheckFailure(error, true)).toEqual({ reason, message: 'We couldn’t confirm access yet. Don’t pay again.' })
  })

  it('does not replace specific network and profile guidance or read foreign accessors', () => {
    expect(readerCheckFailure(new Error('Switch your wallet to Terra Testnet to unlock this page.'), false)).toBeUndefined()
    expect(readerCheckFailure(new Error('Your wallet changed. Check access again.'), false)).toBeUndefined()
    expect(readerCheckFailure({ get message () { throw new Error('Untrusted getter') } }, false)).toBeUndefined()
  })

  it('gives a declined read clear recovery even when the bridge loses the error code', async () => {
    const readError: unknown = runInNewContext("new Error('The user has denied the request for permission.')")
    expect(readerAccessWasDeclined(readError)).toBe(true)
    expect(readerAccessWasDeclined({ code: 'ERR_PERMISSION_DENIED' })).toBe(true)
    expect(readerAccessWasDeclined(new Error('The wallet timed out.'))).toBe(false)
    const cancel = vi.fn()
    const approve = readerCheckout(25, 2, new AbortController().signal, vi.fn(), cancel)
    await expect(approve(vi.fn().mockRejectedValue(readError))(requestedPayment)).rejects.toBe(readError)
    expect(cancel).not.toHaveBeenCalled()
  })

  it('recognizes a temporary profile transition without classifying unrelated wallet failures', () => {
    expect(readerWalletIsSwitchingProfiles(new Error('Wallet profile is changing. Wait for it to finish before trying again.'))).toBe(true)
    expect(readerWalletIsSwitchingProfiles(new Error('Wallet profile changed before this call started.'))).toBe(true)
    expect(readerWalletIsSwitchingProfiles('Wallet authentication: Your wallet changed. Check access again.')).toBe(true)
    expect(readerWalletIsSwitchingProfiles(new Error('Wallet authentication is unavailable.'))).toBe(false)
    expect(readerWalletIsSwitchingProfiles(new Error('Your wallet is opening or changing profiles. Wait for it to finish, then try again.'))).toBe(true)
    expect(readerWalletIsSwitchingProfiles(new Error('Wallet profile changed while this call completed. Check the original operation before retrying.'))).toBe(false)
    expect(readerWalletIsSwitchingProfiles(new Error('Payment response lost.'))).toBe(false)
  })

  it('retries only a wallet-startup network rejection and respects cancellation', async () => {
    vi.useFakeTimers()
    try {
      const transitioning = new Error('Your wallet is opening or changing profiles. Wait for it to finish, then try again.')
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

  it('waits beyond the standard authentication deadline for a slow desktop approval without paying', async () => {
    const wallet = new ProtoWallet(PrivateKey.fromRandom()) as unknown as WalletInterface
    const merchant = new ProtoWallet(PrivateKey.fromRandom()) as unknown as WalletInterface
    const createAction = vi.fn()
    wallet.createAction = createAction
    const app = express()
    app.use(express.json(), createAuthMiddleware({ wallet: merchant }))
    const setRealTimeout = globalThis.setTimeout
    app.get('/page', (_req, res) => { setRealTimeout(() => { res.json({ access: 'owned' }) }, 150) })
    const server = app.listen(0, '127.0.0.1')
    // Compress only the SDK response deadlines. The authenticated transport and
    // cryptographic checks still run against a real loopback merchant.
    const shortenDeadline = vi.spyOn(globalThis, 'setTimeout').mockImplementation((run, ms, ...args) =>
      setRealTimeout(run, ms === 30_000 ? 80 : ms === 120_000 ? 1000 : ms, ...args))
    try {
      await once(server, 'listening')
      const address = server.address()
      if (address == null || typeof address === 'string') throw new Error('Expected a bound HTTP port.')
      const origin = `http://127.0.0.1:${address.port}`
      const { publicKey: profile } = await wallet.getPublicKey({ identityKey: true })
      const { publicKey: peerIdentity } = await merchant.getPublicKey({ identityKey: true })
      const result = await readerAccessSession(wallet, { chain: 'ttn', profile, origin, peerIdentity, originator: 'localhost' })
        .fetch(origin + '/page?purchase=check')
      expect(result.headers.get('x-bsv-auth-identity-key')).toBe(peerIdentity)
      await expect(result.json()).resolves.toEqual({ access: 'owned' })
      expect(createAction).not.toHaveBeenCalled()
    } finally {
      shortenDeadline.mockRestore()
      clearReaderSession()
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => {
        server.close(error => error == null ? resolve() : reject(error))
      })
    }
  })

  it('protects the original payment scope and retains the signed bytes through an interrupted checkout', async () => {
    const scope = { chain: 'ttn' as const, peer: 'merchant', origin: 'https://papertrade.example' }
    const recipient = {
      ...requestedPayment.outputs[0],
      customInstructions: JSON.stringify({ payee: scope.peer, derivationPrefix: 'prefix', derivationSuffix: 'suffix' })
    }
    const controller = new AbortController()
    const persist = vi.fn()
    const approved = vi.fn()
    const create = vi.fn(async () => {
      controller.abort()
      return { tx: Uint8Array.of(1, 2, 3) }
    })
    const authorize = readerCheckout(25, 2, controller.signal, () => 'attempt', vi.fn(), approved, persist)
    await authorize(create)({ ...requestedPayment, outputs: [recipient] })
    expect(create.mock.calls[0]).toEqual([expect.objectContaining({ labels: ['papertrade purchase attempt'] }), undefined])
    expect(persist).toHaveBeenCalledWith(recipient, Uint8Array.of(1, 2, 3))
    expect(approved).not.toHaveBeenCalled()
    expect(readerPaymentHeader(recipient, [1, 2, 3], 'other peer')).toBeUndefined()
    const saved = { id: 'attempt', scope, header: readerPaymentHeader(recipient, [1, 2, 3], scope.peer) }
    expect(JSON.parse(matchingReaderPayment(saved, scope) ?? '')).toEqual({
      derivationPrefix: 'prefix', derivationSuffix: 'suffix', transaction: 'AQID'
    })
    expect(matchingReaderPayment(saved, { ...scope, chain: 'main' })).toBeUndefined()
    expect(matchingReaderPayment(saved, { ...scope, peer: 'other' })).toBeUndefined()
  })

  it('lets SDK 4 submit only its original prepared transaction once', async () => {
    const transaction = new Transaction()
    transaction.addOutput({ satoshis: 25, lockingScript: new P2PKH().lock(PrivateKey.fromRandom().toPublicKey().toAddress()) })
    const tx = transaction.toAtomicBEEF()
    const txid = transaction.id('hex')
    const create = vi.fn<WalletInterface['createAction']>()
      .mockResolvedValueOnce({ tx, txid })
      .mockResolvedValueOnce({ sendWithResults: [{ txid, status: 'unproven' }] })
    const reserve = vi.fn().mockReturnValue('original')
    const checkout = readerCheckout(25, 2, new AbortController().signal, reserve, vi.fn())(create)
    const send = { description: 'Submit prepared payment', options: { sendWith: [txid] } }
    await expect(checkout(send)).rejects.toThrow('original prepared payment')
    await checkout({ ...requestedPayment, options: { noSend: true } })
    await expect(checkout({ ...send, options: { sendWith: ['f'.repeat(64)] } })).rejects.toThrow('original prepared payment')
    await expect(checkout({ ...send, outputs: requestedPayment.outputs })).rejects.toThrow('original prepared payment')
    await expect(checkout(send)).resolves.toBeDefined()
    await expect(checkout(send)).rejects.toThrow('original prepared payment')
    expect(reserve).toHaveBeenCalledOnce()
    expect(create).toHaveBeenCalledTimes(2)
  })

  it('submits and redelivers one oversized payment with exact-byte authentication', async () => {
    const merchant = new ProtoWallet(PrivateKey.fromRandom()) as unknown as WalletInterface
    const wallet = new ProtoWallet(PrivateKey.fromRandom()) as unknown as WalletInterface
    const internalize = vi.fn().mockResolvedValue({ accepted: true })
    merchant.internalizeAction = internalize
    const ancestor = new Transaction()
    ancestor.addOutput({ satoshis: 100, lockingScript: new P2PKH().lock(PrivateKey.fromRandom().toPublicKey().toAddress()) })
    for (let i = 0; i < 440; i++) {
      ancestor.addOutput({ satoshis: 1, lockingScript: ancestor.outputs[0].lockingScript })
    }
    let txid = ''
    let original = ''
    let delivered = false
    wallet.abortAction = vi.fn()
    wallet.createAction = vi.fn<WalletInterface['createAction']>(async args => {
      if (args.options?.sendWith != null) {
        expect(args.options.sendWith).toEqual([txid])
        expect(args.outputs).toBeUndefined()
        return { sendWithResults: [{ txid, status: 'unproven' }] }
      }
      const recipient = args.outputs?.[0]
      if (recipient == null) throw new Error('Expected the approved recipient.')
      const tx = new Transaction()
      tx.addInput({ sourceTransaction: ancestor, sourceOutputIndex: 0, unlockingScript: new UnlockingScript() })
      tx.addOutput({ satoshis: 25, lockingScript: LockingScript.fromHex(recipient.lockingScript) })
      txid = tx.id('hex')
      const bytes = tx.toAtomicBEEF()
      expect(bytes.length).toBeGreaterThan(8192)
      return { txid, tx: bytes }
    })
    const app = express()
    app.use(createAuthMiddleware({ wallet: merchant, captureRawBody: true }))
    app.get('/page', (_req, res) => {
      res.status(delivered ? 200 : 409).json(delivered ? { access: 'owned' } : { code: 'PAGE_LOCKED' })
    })
    const payment = createPaymentMiddleware({ wallet: merchant, enableMultipart: true, calculateRequestPrice: () => 25 })
    let dropOriginalResponse = true
    app.post('/page', (req, res, next) => {
      if (req.get('content-type')?.startsWith('multipart/form-data;') === true && dropOriginalResponse) {
        dropOriginalResponse = false
        res.status(503).json({ access: 'unconfirmed' })
        return
      }
      next()
    }, payment, (_req, res) => {
      delivered = true
      res.json({ access: 'paid' })
    })
    const server = app.listen(0, '127.0.0.1')
    const signal = new AbortController().signal
    try {
      await once(server, 'listening')
      const address = server.address()
      if (address == null || typeof address === 'string') throw new Error('Expected a bound HTTP port.')
      const origin = `http://127.0.0.1:${address.port}`
      const url = origin + '/page'
      const { publicKey: profile } = await wallet.getPublicKey({ identityKey: true })
      const { publicKey: peerIdentity } = await merchant.getPublicKey({ identityKey: true })
      const scope = { chain: 'ttn' as const, profile, peerIdentity, origin, originator: 'localhost' }
      const checkout = readerCheckout(25, 2, signal, () => 'original', vi.fn(), undefined, async (recipient, bytes) => {
        original = readerPaymentHeader(recipient, bytes, peerIdentity) ?? ''
      })
      const client = readerAuthFetch(wallet, scope, checkout)
      const first = await client.fetch(url, { method: 'POST', signal, expectedIdentityKey: peerIdentity })
      expect(first.status).toBe(503)
      expect(original.length).toBeGreaterThan(8192)
      expect(internalize).not.toHaveBeenCalled()
      const recovered = await retryReaderPayment(url, wallet, scope, original, signal)
      await expect(recovered.json()).resolves.toEqual({ access: 'paid' })
      const reread = await retryReaderPayment(url, wallet, scope, original, signal)
      await expect(reread.json()).resolves.toEqual({ access: 'owned' })
      expect(internalize).toHaveBeenCalledOnce()
      expect(wallet.createAction).toHaveBeenCalledTimes(2)
      expect(wallet.abortAction).not.toHaveBeenCalled()
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => {
        server.close(error => error == null ? resolve() : reject(error))
      })
    }
  })

  it('checks access under merchant authentication and retries only the same saved payment', async () => {
    const merchant = new ProtoWallet(PrivateKey.fromRandom()) as unknown as WalletInterface
    const wallet = new ProtoWallet(PrivateKey.fromRandom()) as unknown as WalletInterface
    wallet.createAction = vi.fn()
    const app = express()
    const received = vi.fn()
    let owned = false
    app.use(express.json())
    app.use(createAuthMiddleware({ wallet: merchant }))
    app.get('/page', (req, res) => {
      expect(req.query.purchase).toBe('check')
      expect(req.get('x-bsv-payment')).toBeUndefined()
      res.status(owned ? 200 : 409).json(owned ? { access: 'owned' } : { code: 'PAGE_LOCKED' })
    })
    app.post('/page', (req, res) => {
      received(req.get('x-bsv-payment'))
      owned = true
      res.json({ access: 'paid' })
    })
    const server = app.listen(0, '127.0.0.1')
    try {
      await once(server, 'listening')
      const address = server.address()
      if (address == null || typeof address === 'string') throw new Error('Expected a bound HTTP port.')
      const origin = `http://127.0.0.1:${address.port}`
      const { publicKey: profile } = await wallet.getPublicKey({ identityKey: true })
      const { publicKey: peerIdentity } = await merchant.getPublicKey({ identityKey: true })
      const scope = { chain: 'ttn' as const, profile, origin, peerIdentity, originator: 'localhost' }
      const original = JSON.stringify({ derivationPrefix: 'prefix', derivationSuffix: 'suffix', transaction: 'AQID' })
      const signal = new AbortController().signal
      await expect(retryReaderPayment(origin + '/page', wallet, { ...scope, peerIdentity: profile }, original, signal))
        .rejects.toThrow('could not verify')
      expect(received).not.toHaveBeenCalled()
      const first = await retryReaderPayment(origin + '/page', wallet, scope, original, signal)
      await expect(first.json()).resolves.toEqual({ access: 'paid' })
      const reopened = await retryReaderPayment(origin + '/page', wallet, scope, original, signal)
      await expect(reopened.json()).resolves.toEqual({ access: 'owned' })
      expect(received).toHaveBeenCalledExactlyOnceWith(original)
      expect(wallet.createAction).not.toHaveBeenCalled()
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => {
        server.close(error => error == null ? resolve() : reject(error))
      })
    }
  })

  it('recovers the original amount and outpoint when the wallet commits but returns no signed bytes', async () => {
    const merchant = new ProtoWallet(PrivateKey.fromRandom()) as unknown as WalletInterface
    const wallet = new ProtoWallet(PrivateKey.fromRandom()) as unknown as WalletInterface
    const { publicKey: peerIdentity } = await merchant.getPublicKey({ identityKey: true })
    const { publicKey: profile } = await wallet.getPublicKey({ identityKey: true })
    const prefix = await createNonce(merchant)
    const suffix = Utils.toBase64(Array.from({ length: 48 }, () => 14))
    const { publicKey } = await merchant.getPublicKey({
      protocolID: [2, '3241645161d8'],
      keyID: `${prefix} ${suffix}`,
      counterparty: profile,
      forSelf: true
    })
    const tx = new Transaction(1, [], [{ satoshis: 25, lockingScript: new P2PKH().lock(PublicKey.fromString(publicKey).toAddress()) }])
    const txid = tx.id('hex')
    const path = new MerklePath(100, [[{ offset: 0, hash: txid, txid: true }, { offset: 1, duplicate: true }]])
    const tracker = {
      currentHeight: async () => 100,
      isValidRootForHeight: async (root: string, height: number) => root === path.computeRoot(txid) && height === 100
    }
    const archive = { txStatus: 'MINED', rawTx: tx.toHex(), merklePath: path.toHex() }
    const request = vi.fn(async () => Response.json(archive))
    const beef = await loadMinedTerraPayment(txid, tracker, request)
    await expect(loadMinedTerraPayment('1'.repeat(64), tracker, request)).rejects.toThrow('could not be verified')
    await expect(loadMinedTerraPayment(txid, tracker,
      async () => Response.json({ ...archive, txStatus: 'SEEN_ON_NETWORK' }))).rejects.toThrow('awaiting a verified proof')
    const intent = '1b541c4a-daca-4495-bc7f-5168da8f2c2d'
    const label = `papertrade purchase ${intent}`
    const saved = {
      txid,
      isOutgoing: true,
      status: 'completed',
      labels: [label, `brc105 ${Utils.toHex(Utils.toArray(prefix, 'base64'))} ${Utils.toHex(Utils.toArray(suffix, 'base64'))}`]
    }
    const getBeef = vi.fn(async (id: string) => {
      expect(id).toBe(txid)
      return beef
    })
    const restore = async (): Promise<string | undefined> => await recoverOriginalReaderPayment(merchant, getBeef, profile, 25,
      { txid, derivationPrefix: prefix, derivationSuffix: suffix })
    const listActions = vi.fn()
    const create = vi.fn(async () => {
      listActions.mockResolvedValue({ totalActions: 1, actions: [saved] })
      throw new Error('Native bridge closed after wallet commit')
    })
    wallet.listActions = listActions
    wallet.createAction = create
    const writePayment = vi.fn()
    const approve = readerCheckout(25, 3, new AbortController().signal, () => intent, vi.fn(), vi.fn(), writePayment)
    await expect(approve(create)(requestedPayment)).rejects.toThrow('Native bridge closed')
    expect(writePayment).not.toHaveBeenCalled()
    expect(await findOriginalReaderPayment(wallet, 'another-attempt', 'localhost')).toBeUndefined()
    expect(listActions).not.toHaveBeenCalled()
    expect(await findOriginalReaderPayment(wallet, '1b541c4a-daca-4495-bc7f-5168da8f2c2e', 'localhost')).toBeUndefined()
    const input = { txid, derivationPrefix: prefix, derivationSuffix: suffix }
    expect(await recoverOriginalReaderPayment(merchant, getBeef, profile, 25, { ...input, derivationPrefix: suffix })).toBeUndefined()
    expect(getBeef).not.toHaveBeenCalled()
    expect(await recoverOriginalReaderPayment(merchant, getBeef, peerIdentity, 25, input)).toBeUndefined()
    expect(await recoverOriginalReaderPayment(merchant, getBeef, profile, 26, input)).toBeUndefined()
    const app = express()
    let received: string | undefined
    app.use(express.json(), createAuthMiddleware({ wallet: merchant }))
    app.post('/page/original-payment', (req, res, next) => {
      expect(req.body).toEqual(input)
      void restore().then(transaction => res.json({ transaction })).catch(next)
    })
    app.get('/page', (req, res) => {
      expect(req.query.purchase).toBe('check')
      expect(req.get('x-bsv-payment')).toBeUndefined()
      res.status(received == null ? 409 : 200).json(received == null ? { code: 'PAGE_LOCKED' } : {})
    })
    app.post('/page', (req, res) => {
      expect(received).toBeUndefined()
      received = req.get('x-bsv-payment')
      res.status(200).json({})
    })
    const server = app.listen(0, '127.0.0.1')
    try {
      await once(server, 'listening')
      const address = server.address()
      if (address == null || typeof address === 'string') throw new Error('Expected a bound HTTP port.')
      const origin = `http://127.0.0.1:${address.port}`
      const scope = { chain: 'ttn' as const, profile, origin, peerIdentity, originator: 'localhost' }
      const url = origin + '/page'
      const signal = new AbortController().signal
      const header = await restoreReaderPaymentHeader(url, wallet, scope, intent, signal)
      expect(JSON.parse(header)).toEqual({ derivationPrefix: prefix, derivationSuffix: suffix, transaction: await restore() })
      expect((await retryReaderPayment(url, wallet, scope, header, signal)).status).toBe(200)
      expect((await retryReaderPayment(url, wallet, scope, header, signal)).status).toBe(200)
      expect(received).toBe(header)
      expect(listActions).toHaveBeenLastCalledWith({ seekPermission: true, labels: [label], labelQueryMode: 'all', includeLabels: true, limit: 2 }, 'localhost')
      expect(create).toHaveBeenCalledOnce()
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => {
        server.close(error => error == null ? resolve() : reject(error))
      })
    }
  })

  it('refuses a stale quote before a purchase even when the wallet emits no change event', () => {
    const scope = { chain: 'ttn' as const, peer: 'merchant', origin: 'https://papertrade.test' }
    const quote = { key: 'book:2:first-profile', scope }
    expect(() => requireQuotedPage(quote, quote.key, scope)).not.toThrow()
    expect(() => requireQuotedPage(quote, 'book:2:other-profile', scope)).toThrow('Nothing was sent')
    expect(() => requireQuotedPage(quote, 'book:4:first-profile', scope)).toThrow('Nothing was sent')
    expect(() => requireQuotedPage(quote, quote.key, { ...scope, chain: 'main' })).toThrow('Nothing was sent')
    expect(() => requireQuotedPage(quote, quote.key, { ...scope, peer: 'other' })).toThrow('Nothing was sent')
    expect(() => requireQuotedPage(quote, quote.key, { ...scope, origin: 'https://other.test' })).toThrow('Nothing was sent')
    expect(() => requireQuotedPage(quote, quote.key)).toThrow('Nothing was sent')
  })

  it('clears only an unsubmitted purchase if the final network guard fails after reservation', async () => {
    const cancel = vi.fn()
    const reserve = vi.fn().mockReturnValue('original')
    const create = vi.fn()
    const signal = new AbortController().signal
    const authorize = readerCheckout(25, 2, signal, reserve, cancel)
    const check = vi.fn().mockRejectedValue(new Error('Wallet profile changed.'))
    const checkout = authorize(async args => await dispatchReaderAction(check, async () => create(args), signal))
    await expect(checkout(requestedPayment)).rejects.toThrow('Nothing was sent')
    expect(reserve).toHaveBeenCalledBefore(check)
    expect(create).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('releases the unused reservation when leaving the page during the last check', async () => {
    const controller = new AbortController()
    const cancel = vi.fn()
    const create = vi.fn()
    const authorize = readerCheckout(25, 2, controller.signal, () => 'original', cancel)
    const check = async (): Promise<void> => { controller.abort() }
    const checkout = authorize(async args => await dispatchReaderAction(check, async () => create(args), controller.signal))
    await expect(checkout(requestedPayment)).rejects.toThrow('Nothing was sent')
    expect(create).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('keeps an ambiguous attempt even when the wallet reports a profile change', async () => {
    const cancel = vi.fn()
    const signal = new AbortController().signal
    const authorize = readerCheckout(25, 2, signal, () => 'original', cancel)
    const error = Object.assign(new Error('Wallet profile changed.'), { code: 'WALLET_SESSION_CHANGED' })
    const create = vi.fn().mockRejectedValue(error)
    const checkout = authorize(async args => await dispatchReaderAction(async () => {}, async () => create(args), signal))
    await expect(checkout(requestedPayment)).rejects.toBe(error)
    expect(create).toHaveBeenCalledOnce()
    expect(cancel).not.toHaveBeenCalled()
  })

  it('retains the signed original when the submission guard fails', async () => {
    const transaction = new Transaction()
    transaction.addOutput({ satoshis: 25, lockingScript: new P2PKH().lock(PrivateKey.fromRandom().toPublicKey().toAddress()) })
    const tx = transaction.toAtomicBEEF()
    const txid = transaction.id('hex')
    const cancel = vi.fn()
    const save = vi.fn()
    const signal = new AbortController().signal
    const authorize = readerCheckout(25, 2, signal, () => 'original', cancel, vi.fn(), save)
    const check = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValue(new Error('Wallet profile changed.'))
    const create = vi.fn().mockResolvedValueOnce({ tx, txid })
    const checkout = authorize(async args => await dispatchReaderAction(check, async () => create(args), signal))
    await checkout({ ...requestedPayment, options: { noSend: true } })
    await expect(checkout({ description: 'Submit prepared payment', options: { sendWith: [txid] } })).rejects.toThrow('Wallet profile changed.')
    expect(save).toHaveBeenCalledOnce()
    expect(create).toHaveBeenCalledOnce()
    expect(cancel).not.toHaveBeenCalled()
  })

  it('explains a declined original receipt lookup without implying a declined payment', async () => {
    const listActions = vi.fn().mockRejectedValue({ code: 'ERR_PERMISSION_DENIED' })
    await expect(findOriginalReaderPayment({ listActions }, '5d0c3c44-0b3f-4b1a-94b4-000000000001', 'reader'))
      .rejects.toThrow('The receipt check was declined. Don’t pay again.')
    expect(listActions).toHaveBeenCalledOnce()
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
      description: 'Unlock PaperTrade page 2 for up to 30 days',
      outputs: [{ ...original.outputs[0], outputDescription: 'PaperTrade page 2 for up to 30 days' }]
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

  it.each([
    {}, { code: 1 }, { code: 1, permissionDenied: false }, { code: 1, permissionDenied: 'true' },
    { code: 'ERR_PERMISSION_DENIED', txid: 'f'.repeat(64) },
    { permissionDenied: true, tx: [1] },
    { code: 'ERR_PERMISSION_DENIED', sendWithResults: [] },
    { code: 'ERR_PERMISSION_DENIED', retryable: true }
  ])(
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
