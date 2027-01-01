import { createElement, type ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router-dom'
import { describe, it, expect, vi } from 'vitest'
import { ReaderAccess } from './ReaderAccessView'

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

  it.each(['ttn', 'test', 'main'] as const)('announces the price and describes the review button on %s', chain => {
    const html = render({ quote: { sats: 25, chain } })
    const id = html.match(/<p id="([^"]+)" role="status"/)?.[1]
    expect(id).toBeTruthy()
    expect(html).toContain(`aria-live="polite" aria-atomic="true">Page price 25 ${chain === 'main' ? 'sats' : 'test sats'}. Review the total in your wallet before paying.</p>`)
    expect(html).toContain(`aria-describedby="${id ?? ''}">Review purchase</button>`)
    expect(html).toContain('Check access</button>')
    expect(html).not.toContain('Retry original delivery')
  })

  it('keeps a live status without a stale price or new purchase during checks and recovery', () => {
    for (const props of [{ quote: null }, { loading: true }, { paymentUnconfirmed: true }, { canRetryPayment: true }]) {
      const html = render({ ...props, status: 'Checking access…' })
      expect(html).toContain('role="status" aria-live="polite" aria-atomic="true">Checking access…</p>')
      expect(html).not.toMatch(/Review purchase|Page price/)
    }
    const recovery = render({ paymentUnconfirmed: true, canRetryPayment: true })
    expect(recovery).toContain('Retry original delivery</button>')
    expect(recovery).toContain('You won’t pay again.')
    expect(recovery).not.toContain('Review purchase')
  })
})
