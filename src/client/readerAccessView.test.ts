import { createElement, type ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { describe, it, expect, vi } from 'vitest'
import { listedPagePrice, ReaderAccess, readerReceipt } from './ReaderAccessView'

function render (props: Partial<ComponentProps<typeof ReaderAccess>>): string {
  return renderToStaticMarkup(createElement(MemoryRouter, {}, createElement(ReaderAccess, {
    status: 'This page is locked.',
    loading: false,
    quote: { sats: 25, chain: 'ttn' },
    paymentUnconfirmed: false,
    canRetryPayment: false,
    checkAccess: vi.fn(),
    reviewPurchase: vi.fn(),
    retryOriginal: vi.fn(),
    ...props
  })))
}

describe('reader payment review', () => {
  it('keeps the free first page available during an access check without offering payment', () => {
    const html = render({ loading: true, freePageUrl: '/read/fixture/1', status: 'Checking access…' })
    expect(html).toContain('href="/read/fixture/1"')
    expect(html).toContain('Read page 1 free</a>')
    expect(html).toContain('disabled="">Check access</button>')
    expect(html).not.toContain('Review purchase')
  })

  it('keeps the free first page available while the original payment is unresolved', () => {
    const html = render({ freePageUrl: '/read/fixture/1', paymentUnconfirmed: true })
    expect(html).toContain('href="/read/fixture/1"')
    expect(html).toContain('Read page 1 free</a>')
    expect(html).not.toContain('Review purchase')
    expect(html).not.toContain('Retry original delivery')
  })

  it.each(['ttn', 'test', 'main'] as const)('announces the price and describes the review button on %s', chain => {
    const html = render({ quote: { sats: 25, chain, title: 'An <Essay> & Poems' } })
    const id = html.match(/<p id="([^"]+)" role="status"/)?.[1]
    expect(id).toBeTruthy()
    expect(html).toContain('aria-live="polite" aria-atomic="true"')
    expect(html).toContain('An &lt;Essay&gt; &amp; Poems')
    expect(html).toContain(`Page price 25 ${chain === 'main' ? 'sats' : 'test sats'}.`)
    expect(html).toContain('Review the total in your wallet before paying.')
    expect(html).toContain('Reread with this wallet profile for up to 30 days from purchase while the page stays published.')
    expect(html).toContain(`aria-describedby="${id ?? ''}">Review purchase</button>`)
    expect(html).toContain('Check access</button>')
    expect(html).not.toContain('Retry original delivery')
  })

  it('shows no guessed price when the newsstand price or network is unknown', () => {
    expect(listedPagePrice(null)).toBeNull()
    expect(listedPagePrice({ pricePerPageSats: 25 })).toBeNull()
    expect(listedPagePrice({ pricePerPageSats: 0, walletChain: 'ttn' })).toBeNull()
    expect(listedPagePrice({ pricePerPageSats: 1, walletChain: 'main' })).toBe('1 sat')
    expect(listedPagePrice({ pricePerPageSats: 25, walletChain: 'ttn' })).toBe('25 test sats')
  })

  it('keeps the term visible with an older server that omits the title', () => {
    const html = render({})
    expect(html).toContain('Page price 25 test sats.')
    expect(html).toContain('up to 30 days from purchase')
    expect(html).not.toContain('undefined')
  })

  it('distinguishes the first receipt from a reread without restarting the term', () => {
    const terms = 'Reread with this wallet profile for up to 30 days from purchase while the page stays published.'
    expect(readerReceipt('paid')).toBe('Payment received. ' + terms)
    expect(readerReceipt('owned')).toBe('No new charge. ' + terms)
    for (const mode of ['paid', 'owned'] as const) {
      const html = render({ receipt: readerReceipt(mode), paymentUnconfirmed: true, canRetryPayment: true })
      expect(html).toContain(`role="status" aria-live="polite" aria-atomic="true">${readerReceipt(mode)}</p>`)
      expect(html).not.toMatch(/<button|Retry original|Check access|Review purchase|Page price/)
    }
    expect(readerReceipt('free')).toBe('')
    expect(readerReceipt('unknown')).toBe('')
  })

  it('keeps a live status without a stale price or new purchase during checks and recovery', () => {
    for (const props of [{ quote: null }, { loading: true }, { paymentUnconfirmed: true }, { canRetryPayment: true }]) {
      const html = render({ ...props, status: 'Checking access…' })
      expect(html).toContain('role="status" aria-live="polite" aria-atomic="true">Checking access…</p>')
      expect(html).not.toMatch(/Review purchase|Page price|30 days|Payment received/)
    }
    const recovery = render({ paymentUnconfirmed: true, canRetryPayment: true })
    expect(recovery).toContain('Retry original delivery</button>')
    expect(recovery).toContain('You won’t pay again.')
    const hint = recovery.match(/<p id="([^"]+)">Retrying delivery/)?.[1]
    expect(hint).toBeTruthy()
    expect(recovery).toContain(`class="button secondary" type="button" aria-describedby="${hint ?? ''}">Retry original delivery`)
    expect(recovery).not.toContain('Review purchase')
  })
})
