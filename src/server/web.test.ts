import { describe, expect, it } from 'vitest'
import { appManifest, metaForPath, walletManifest } from './web.js'

const SERVER_KEY = '02'.padEnd(66, '1')

describe('PaperTrade web manifest', () => {
  it('serves Wallet Toolbox permissions from the canonical manifest shape', () => {
    const manifest = appManifest(SERVER_KEY) as any

    expect(manifest.name).toBe('PaperTrade')
    expect(manifest.start_url).toBe('/')
    expect(manifest.metanet.schemaVersion).toBe(1)
    expect(manifest.metanet.serverIdentityKey).toBe(SERVER_KEY)
    expect(manifest.metanet.groupPermissions.protocolPermissions.length).toBeGreaterThan(0)
    expect(manifest.metanet.groupPermissions.protocolPermissions).toEqual([
      expect.objectContaining({ protocolID: [2, 'server hmac'], counterparty: 'self' }),
      expect.objectContaining({ protocolID: [1, 'identity key retrieval'] }),
      expect.objectContaining({ protocolID: [2, 'papertrade reader access'], counterparty: SERVER_KEY }),
      expect.objectContaining({ protocolID: [2, 'auth message signature'], counterparty: SERVER_KEY }),
      expect.objectContaining({ protocolID: [2, '3241645161d8'], counterparty: SERVER_KEY })
    ])
    expect(manifest.metanet.groupPermissions.spendingAuthorization).toBeUndefined()
    expect(manifest.metanet.groupPermissions.basketAccess).toEqual([])
    expect(manifest.metanet.groupPermissions.certificateAccess).toEqual([])
    expect(manifest.metanet.groupPermissions.certificateFieldAccess).toBeUndefined()
    expect(manifest.metanet.counterpartyPermissions).toBeUndefined()
    expect(manifest.babbage.groupPermissions).toEqual(manifest.metanet.groupPermissions)
    expect(manifest.babbage.counterpartyPermissions).toEqual(manifest.metanet.counterpartyPermissions)
  })

  it('keeps the static and pre-configuration defaults free of payments and unpinned peers', () => {
    const dynamic = appManifest() as any
    const invalid = appManifest('anyone') as any
    expect(invalid.metanet).toEqual(dynamic.metanet)
    expect(dynamic.metanet.serverIdentityKey).toBeUndefined()
    expect(dynamic.metanet.groupPermissions.protocolPermissions).toEqual([
      expect.objectContaining({ protocolID: [2, 'server hmac'], counterparty: 'self' }),
      expect.objectContaining({ protocolID: [1, 'identity key retrieval'] })
    ])
  })

  it('keeps compatibility aliases equivalent to /manifest.json', () => {
    const canonical = appManifest(SERVER_KEY) as any
    const alias = walletManifest(SERVER_KEY) as any

    expect(alias.metanet).toEqual(canonical.metanet)
    expect(alias.babbage).toEqual(canonical.babbage)
    expect(alias.originator).toBe('papertrade.metanet.app')
  })

  it('keeps reader-facing defaults focused on reading before wallet mechanics', () => {
    const manifest = appManifest(SERVER_KEY) as any
    const homeMeta = metaForPath('/', undefined, {
      tagline: 'Read page 1 free. Pay per page after that with a BRC100 wallet.',
      metaDescription: 'PaperTrade is a BSV newsstand where readers preview page 1 free and pay per page for independent writing with a BRC100 wallet.'
    })
    const readerMeta = metaForPath('/read/example/2')
    const helpMeta = metaForPath('/help')

    expect(manifest.description).toContain('free first-page previews')
    expect((manifest.shortcuts as any[]).some(shortcut => shortcut.url === '/help')).toBe(true)
    expect(homeMeta.description).toContain('free first-page previews')
    expect(homeMeta.description).not.toContain('BRC100 wallet')
    expect(readerMeta.description).toBe('Read page 1 free, then continue page by page with a compatible wallet.')
    expect(helpMeta.title).toBe('Help | PaperTrade')
    expect(helpMeta.description).toContain('sats')
  })
})
