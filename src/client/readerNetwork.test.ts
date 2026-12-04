import { describe, expect, it, vi } from 'vitest'
import { assertPaperTradeWalletNetwork } from './readerNetwork'

const terraHeader = '00000020a453e000e21dd52569609a4cc10d2a4f2a8a2e00b8678b471d17186a00000000586dc28762b76c261e0f8304019f53e4fc4c5ed95d77e13185a86af656b2da055d93c46affff001d00a87231'

describe('PaperTrade wallet chain', () => {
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
