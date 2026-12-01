import type { WalletInterface } from '@bsv/sdk'
import { describe, expect, it, vi } from 'vitest'
import { readerCheckout, readerWallet, readerWalletIsSwitchingProfiles } from './readerCheckout'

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
    const authorized = readerCheckout(25, new AbortController().signal, started, vi.fn())
    const changedQuote = { ...requestedPayment, outputs: [{ ...requestedPayment.outputs[0], satoshis: 26 }] }
    await expect(authorized(create)(changedQuote)).rejects.toThrow('price changed')
    expect(create).not.toHaveBeenCalled()
    await expect(authorized(create)(requestedPayment)).resolves.toEqual({ txid: 'receipt' })
    await expect(authorized(create)(requestedPayment)).rejects.toThrow('already has a payment request')
    expect(create).toHaveBeenCalledTimes(1)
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

  it('keeps the original attempt on an unknown result and clears a definite denial', async () => {
    const denied = Object.assign(new Error('Permission denied.'), { code: 'ERR_PERMISSION_DENIED' })
    const deniedCreate = vi.fn().mockRejectedValue(denied)
    const lostCreate = vi.fn().mockRejectedValue(new Error('Response lost'))
    const clearDenied = vi.fn()
    const clearLost = vi.fn()
    const signal = new AbortController().signal
    await expect(readerCheckout(25, signal, vi.fn(), clearDenied)(deniedCreate)(requestedPayment)).rejects.toBe(denied)
    await expect(readerCheckout(25, signal, vi.fn(), clearLost)(lostCreate)(requestedPayment)).rejects.toThrow('Response lost')
    expect(clearDenied).toHaveBeenCalledOnce()
    expect(clearLost).not.toHaveBeenCalled()
  })
})
