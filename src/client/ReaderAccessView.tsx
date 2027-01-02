import React, { useId } from 'react'
import { Link } from 'react-router-dom'
import type { ReaderChain } from './readerNetwork'
import type { ReaderPageAccessMode } from './readerTelemetry'
import { PAGE_ACCESS_DAYS } from '../shared/readerAccess'

export const pageTerms = `Reread with this wallet profile for up to ${PAGE_ACCESS_DAYS} days from purchase while the page stays published.`

export interface PageOffer {
  sats: number
  chain: ReaderChain
  title?: string
}

export function pagePrice (sats: number, chain: ReaderChain): string {
  const unit = sats === 1 ? 'sat' : 'sats'
  return `${sats.toLocaleString()} ${chain === 'main' ? unit : `test ${unit}`}`
}

export function listedPagePrice (status: { walletChain?: ReaderChain, pricePerPageSats: number } | null): string | null {
  if (status == null || !Number.isSafeInteger(status.pricePerPageSats) || status.pricePerPageSats < 1) return null
  const chain = status.walletChain
  return chain === 'main' || chain === 'test' || chain === 'ttn' ? pagePrice(status.pricePerPageSats, chain) : null
}

export function readerReceipt (mode: ReaderPageAccessMode): string {
  if (mode === 'paid') return `Payment received. ${pageTerms}`
  if (mode === 'owned') return `No new charge. ${pageTerms}`
  return ''
}

interface ReaderAccessProps {
  status: string
  receipt?: string
  loading: boolean
  quote: PageOffer | null
  paymentUnconfirmed: boolean
  canRetryPayment: boolean
  checkAccess: () => void
  reviewPurchase: () => void
  retryOriginal: () => void
  freePageUrl?: string
}

export function ReaderAccess ({
  status, receipt, loading, quote, paymentUnconfirmed, canRetryPayment, checkAccess, reviewPurchase, retryOriginal, freePageUrl
}: ReaderAccessProps): React.ReactElement {
  const statusId = useId()
  const recoveryId = useId()
  const offer = receipt != null || loading || paymentUnconfirmed || canRetryPayment ? null : quote
  // Keep one live region mounted while switching from the wallet back to the reader.
  const announcement = offer == null
    ? receipt ?? status
    : (
      <>
        {offer.title != null && <strong className='reader-title'>{offer.title}</strong>}
        <strong>Page price {pagePrice(offer.sats, offer.chain)}.</strong> Review the total in your wallet before paying.
        <span className='reader-terms'>{pageTerms}</span>
      </>
      )

  return (
    <div className='reader-access'>
      <p id={statusId} role='status' aria-live='polite' aria-atomic='true'>{announcement}</p>
      {receipt == null && (
        <div className='reader-controls'>
          <button className={offer == null ? 'button' : 'button secondary'} type='button' disabled={loading} onClick={checkAccess}>
            Check access
          </button>
          {offer != null && (
            <button className='button' type='button' aria-describedby={statusId} onClick={reviewPurchase}>
              Review purchase
            </button>
          )}
          {!loading && canRetryPayment && (
            <button className='button secondary' type='button' aria-describedby={paymentUnconfirmed ? recoveryId : undefined} onClick={retryOriginal}>
              Retry original delivery
            </button>
          )}
          {freePageUrl != null && <Link className='button secondary' to={freePageUrl}>Read page 1 free</Link>}
        </div>
      )}
      {receipt == null && paymentUnconfirmed && (
        <p id={recoveryId}>
          {canRetryPayment
            ? 'Retrying delivery uses the saved payment. You won’t pay again.'
            : 'Use the original browser and wallet profile to check access. If it’s still locked, check your wallet activity.'}
        </p>
      )}
    </div>
  )
}
