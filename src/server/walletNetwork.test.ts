import { describe, expect, it } from 'vitest'
import { resolveServerWalletNetwork, verifyServerWalletStorage } from './walletNetwork.js'

describe('PaperTrade server wallet network', () => {
  it('preserves Mainnet and legacy Testnet defaults', () => {
    expect(resolveServerWalletNetwork({})).toEqual({ chain: 'main', storageUrl: 'https://storage.babbage.systems' })
    expect(resolveServerWalletNetwork({ BSV_NETWORK: 'testnet', WALLET_STORAGE_URL: 'https://legacy.example.org' }))
      .toEqual({ chain: 'test', storageUrl: 'https://legacy.example.org' })
  })

  it('uses dedicated Terra Testnet wallet storage and verifies its chain', () => {
    const network = resolveServerWalletNetwork({ BSV_NETWORK: 'teratestnet' })
    expect(network).toEqual({ chain: 'ttn', storageUrl: 'https://staging-storage.babbage.systems' })
    expect(verifyServerWalletStorage(network, 'ttn')).toBeUndefined()
    expect(() => verifyServerWalletStorage(network, 'test')).toThrow('different chain')
    expect(() => verifyServerWalletStorage(network, 'main')).toThrow('different chain')
  })

  it('refuses accidental Mainnet or cleartext storage and unknown network values', () => {
    expect(() => resolveServerWalletNetwork({ BSV_NETWORK: 'terra' })).toThrow('BSV_NETWORK')
    for (const storageUrl of ['https://storage.babbage.systems/api', 'http://stage.example.org', 'https://user:password@stage.example.org']) {
      expect(() => resolveServerWalletNetwork({ BSV_NETWORK: 'ttn', WALLET_STORAGE_URL: storageUrl })).toThrow('HTTPS test wallet storage')
    }
  })
})
