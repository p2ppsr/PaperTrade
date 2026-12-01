import { describe, expect, it } from 'vitest'
import { isPublishedPageNumber, requiresPagePayment } from './paymentRouting.js'

describe('reader payment routing', () => {
  it('keeps the public first page outside payment middleware', () => {
    expect(requiresPagePayment('1')).toBe(false)
  })

  it('keeps later pages behind payment middleware', () => {
    expect(requiresPagePayment('2')).toBe(true)
    expect(requiresPagePayment('20')).toBe(true)
  })

  it('does not put unpublished or invalid page numbers through a paid request', () => {
    expect(isPublishedPageNumber(2, 2)).toBe(true)
    expect(isPublishedPageNumber(3, 2)).toBe(false)
    expect(isPublishedPageNumber(1, 0)).toBe(false)
    expect(isPublishedPageNumber(1.5, 2)).toBe(false)
    expect(isPublishedPageNumber(Number.NaN, 2)).toBe(false)
  })
})
