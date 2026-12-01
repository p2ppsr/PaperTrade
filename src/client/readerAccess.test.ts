import { PrivateKey, ProtoWallet, type WalletInterface } from '@bsv/sdk'
import { afterEach, expect, it, vi } from 'vitest'
import { clearReaderVisit, currentReaderVisit, fetchReaderVisitPage, startReaderVisit, type ReaderVisitScope } from './readerAccess'
import { createReaderAccess } from '../server/readerAccess'
import { READER_ACCESS_HEADER, READER_ACCESS_PROTOCOL } from '../shared/readerAccess'

afterEach(() => {
  clearReaderVisit()
  vi.unstubAllGlobals()
})

it('uses one reader signature across owned pages and refuses a cleared credential', async () => {
  const merchantKey = PrivateKey.fromRandom()
  const merchant = new ProtoWallet(merchantKey)
  const reader = new ProtoWallet(PrivateKey.fromRandom())
  const { publicKey: peerIdentity } = await merchant.getPublicKey({ identityKey: true })
  const { publicKey: profile } = await reader.getPublicKey({ identityKey: true })
  const scope: ReaderVisitScope = { chain: 'ttn', peerIdentity, origin: 'https://papertrade.test', publication: 'one' }
  const auth = createReaderAccess({
    origin: scope.origin,
    chain: scope.chain,
    merchant: peerIdentity,
    wallet: merchant,
    secret: merchantKey.toHex(),
    consumeNonce: async () => true
  })
  const approve = vi.spyOn(reader, 'createSignature')
  const wallet = reader as unknown as WalletInterface
  const createAction = vi.fn()
  wallet.createAction = createAction
  const accessReads = vi.fn()
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === '/api/reader/challenge') {
      const body = JSON.parse(String(init.body)) as { profile: string, publication: string }
      expect(init.method).toBe('POST')
      return Response.json({ challenge: auth.challenge(body.profile, body.publication) })
    }
    if (url === '/api/reader/session') {
      const body = JSON.parse(String(init.body)) as { challenge: string, signature: number[] }
      return Response.json({ credential: await auth.authenticate(body.challenge, body.signature) })
    }
    expect(init.method).toBeUndefined()
    expect(init.cache).toBe('no-store')
    expect(url).toMatch(/\/api\/publications\/one\/pages\/[23]\?format=json&purchase=check$/)
    const authentication = new Headers(init.headers).get(READER_ACCESS_HEADER)
    expect(auth.readProfile(authentication, 'one')).toBe(profile)
    accessReads()
    return Response.json({ access: 'owned' })
  })
  const signal = new AbortController().signal
  const visit = await startReaderVisit(wallet, scope, profile, '/api', 'papertrade.test', signal)
  const sameVisit = currentReaderVisit(wallet, scope, profile)
  expect(sameVisit).toBe(visit)
  await expect((await fetchReaderVisitPage('/api/publications/one/pages/2?format=json', visit, signal)).json()).resolves.toEqual({ access: 'owned' })
  await expect((await fetchReaderVisitPage('/api/publications/one/pages/3?format=json', visit, signal)).json()).resolves.toEqual({ access: 'owned' })
  expect(approve).toHaveBeenCalledOnce()
  expect(approve).toHaveBeenCalledWith(expect.objectContaining({ protocolID: READER_ACCESS_PROTOCOL, counterparty: peerIdentity }), 'papertrade.test')
  expect(accessReads).toHaveBeenCalledTimes(2)
  expect(createAction).not.toHaveBeenCalled()

  clearReaderVisit()
  await expect(fetchReaderVisitPage('/api/publications/one/pages/2?format=json', visit, signal)).rejects.toThrow('Your wallet changed')
  expect(accessReads).toHaveBeenCalledTimes(2)
})

it('does not prompt for a challenge addressed to another publication', async () => {
  const merchantKey = PrivateKey.fromRandom()
  const merchant = new ProtoWallet(merchantKey)
  const reader = new ProtoWallet(PrivateKey.fromRandom())
  const { publicKey: peerIdentity } = await merchant.getPublicKey({ identityKey: true })
  const { publicKey: profile } = await reader.getPublicKey({ identityKey: true })
  const scope: ReaderVisitScope = { chain: 'ttn', peerIdentity, origin: 'https://papertrade.test', publication: 'one' }
  const auth = createReaderAccess({
    origin: scope.origin,
    chain: scope.chain,
    merchant: peerIdentity,
    wallet: merchant,
    secret: merchantKey.toHex(),
    consumeNonce: async () => true
  })
  vi.stubGlobal('fetch', async () => Response.json({ challenge: auth.challenge(profile, 'different') }))
  const approve = vi.spyOn(reader, 'createSignature')
  await expect(startReaderVisit(reader as unknown as WalletInterface, scope, profile,
    '/api', 'papertrade.test', new AbortController().signal)).rejects.toThrow('could not verify')
  expect(approve).not.toHaveBeenCalled()
})
