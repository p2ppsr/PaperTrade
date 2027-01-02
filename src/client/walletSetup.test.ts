import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, it, expect } from 'vitest'
import { isDesktopMac, MacWalletSetup, WalletDownloads } from './WalletSetup'

function downloads (userAgent: string, maxTouchPoints: number): string {
  return renderToStaticMarkup(createElement(WalletDownloads, { device: { userAgent, maxTouchPoints } }))
}

describe('wallet setup', () => {
  it('offers both desktop wallets without claiming every BRC100 browser supports purchases', () => {
    const html = downloads('Mozilla/5.0 (Macintosh)', 0)
    expect(html).toContain('Peacock Wallet')
    expect(html).toContain('Metanet Client')
    expect(html).toContain('https://userwallet.getmetanet.com/')
    expect(html).toContain('https://getmetanet.com/downloads')
    expect(html).not.toMatch(/BSV Browser|purchase|payments|play.google.com|apps.apple.com/)
    expect(isDesktopMac({ userAgent: 'Macintosh', maxTouchPoints: 0 })).toBe(true)
  })

  it.each([
    ['Android', 'play.google.com', 'apps.apple.com'],
    ['iPhone', 'apps.apple.com', 'play.google.com'],
    ['Macintosh', 'apps.apple.com', 'play.google.com']
  ])('shows only the appropriate mobile store on a touch device identifying as %s', (userAgent, expected, other) => {
    const html = downloads(userAgent, 5)
    expect(html).toContain(expected)
    expect(html).not.toContain(other)
    expect(html).not.toMatch(/Peacock|Client|BSV Browser/)
    expect(isDesktopMac({ userAgent, maxTouchPoints: 5 })).toBe(false)
  })

  it.each([true, false])('names the exact Mac menu and the available next action for reader=%s', reader => {
    const html = renderToStaticMarkup(createElement(MacWalletSetup, { reader }))
    expect(html).toContain('Peacock Wallet or Metanet Client')
    expect(html).toContain('Connect browser apps securely…')
    expect(html).toContain(reader ? 'Check access' : 'Retry')
    expect(html).not.toContain(reader ? 'Retry' : 'Check access')
  })
})
