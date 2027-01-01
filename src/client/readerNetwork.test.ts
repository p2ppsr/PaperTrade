import { describe, expect, it, vi } from 'vitest'
import { assertPaperTradeWalletNetwork, checkReaderNetwork, readerWalletNeedsSignIn } from './readerNetwork'

const terraHeader = '00000020a453e000e21dd52569609a4cc10d2a4f2a8a2e00b8678b471d17186a00000000586dc28762b76c261e0f8304019f53e4fc4c5ed95d77e13185a86af656b2da055d93c46affff001d00a87231'

describe('PaperTrade wallet chain', () => {
  it('does not retry an explicitly signed-out wallet as a profile transition', async () => {
    vi.useFakeTimers()
    try {
      const signedOut = Object.assign(new Error('Your wallet is opening or changing profiles. Wait for it to finish, then try again.'), {
        errorCode: 'WALLET_NOT_AUTHENTICATED'
      })
      const wallet = { getNetwork: vi.fn().mockRejectedValue(signedOut), getHeaderForHeight: vi.fn() }
      const rejected = expect(checkReaderNetwork('ttn', wallet, new AbortController().signal)).rejects.toBe(signedOut)
      await vi.runAllTimersAsync()
      await rejected
      expect(wallet.getNetwork).toHaveBeenCalledOnce()
      expect(wallet.getHeaderForHeight).not.toHaveBeenCalled()
    } finally { vi.useRealTimers() }
  })

  it('recognizes the guest message through a cross-realm CWI rejection without guessing from generic errors', () => {
    expect(readerWalletNeedsSignIn({ message: 'Sign in to your wallet to continue.' })).toBe(true)
    expect(readerWalletNeedsSignIn('Sign in to your wallet to continue.')).toBe(true)
    expect(readerWalletNeedsSignIn({ code: 'WALLET_NOT_AUTHENTICATED' })).toBe(true)
    expect(readerWalletNeedsSignIn(new Error('Wallet operation failed'))).toBe(false)
    expect(readerWalletNeedsSignIn(new Error('Payment response lost.'))).toBe(false)
    expect(readerWalletNeedsSignIn(new Error('Wallet profile is changing.'))).toBe(false)
    expect(readerWalletNeedsSignIn({ get errorCode () { throw new Error('Do not call a foreign getter') } })).toBe(false)
  })

  it('preserves a signed-out result from the Terra checkpoint instead of reporting a wrong network', async () => {
    const signedOut = new Error('Sign in to your wallet to continue.')
    const wallet = { getNetwork: vi.fn().mockResolvedValue({ network: 'testnet' }), getHeaderForHeight: vi.fn().mockRejectedValue(signedOut) }
    await expect(assertPaperTradeWalletNetwork('ttn', wallet)).rejects.toBe(signedOut)
    expect(wallet.getHeaderForHeight).toHaveBeenCalledOnce()
  })

  it('waits for a cold wallet through repeated pre-dispatch transitions', async () => {
    vi.useFakeTimers()
    try {
      const wallet = {
        getNetwork: vi.fn().mockRejectedValueOnce(new Error('Wallet profile is changing.'))
          .mockRejectedValueOnce(new Error('Wallet profile is changing.'))
          .mockResolvedValue({ network: 'testnet' }),
        getHeaderForHeight: vi.fn().mockResolvedValue({ header: terraHeader })
      }
      const result = checkReaderNetwork('ttn', wallet, new AbortController().signal)
      await vi.advanceTimersByTimeAsync(2250)
      await result
      expect(wallet.getNetwork).toHaveBeenCalledTimes(3)
      expect(wallet.getHeaderForHeight).toHaveBeenCalledTimes(1)
    } finally { vi.useRealTimers() }
  })

  it('checks the published Terra block, not only the generic testnet name', async () => {
    const wallet = {
      getNetwork: vi.fn().mockResolvedValue({ network: 'testnet' }),
      getHeaderForHeight: vi.fn().mockResolvedValue({ header: terraHeader })
    }
    await expect(assertPaperTradeWalletNetwork('ttn', wallet)).resolves.toBeUndefined()
    expect(wallet.getHeaderForHeight).toHaveBeenCalledWith({ height: 35000 })
    wallet.getHeaderForHeight.mockResolvedValue({ header: '00'.repeat(80) })
    await expect(assertPaperTradeWalletNetwork('ttn', wallet)).rejects.toThrow('Switch your wallet to Terra Testnet')
  })

  it('stops the checkout before requesting a checkpoint from a Mainnet wallet', async () => {
    const wallet = {
      getNetwork: vi.fn().mockResolvedValue({ network: 'mainnet' }),
      getHeaderForHeight: vi.fn()
    }
    await expect(assertPaperTradeWalletNetwork('ttn', wallet)).rejects.toThrow('Switch your wallet to Terra Testnet')
    await expect(assertPaperTradeWalletNetwork('main', wallet)).resolves.toBeUndefined()
    expect(wallet.getHeaderForHeight).not.toHaveBeenCalled()
  })

  it('cannot unlock a Terra page when the checkpoint is unavailable', async () => {
    const wallet = {
      getNetwork: vi.fn().mockResolvedValue({ network: 'testnet' }),
      getHeaderForHeight: vi.fn().mockRejectedValue(new Error('Unavailable'))
    }
    await expect(assertPaperTradeWalletNetwork('ttn', wallet)).rejects.toThrow('could not verify Terra Testnet')
  })
})
