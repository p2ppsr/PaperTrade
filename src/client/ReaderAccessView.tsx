import React, { useId } from 'react'
import { Link } from 'react-router-dom'
import type { ReaderChain } from './readerNetwork'

interface ReaderAccessProps {
  status: string
  loading: boolean
  quote: { sats: number, chain: ReaderChain } | null
  paymentUnconfirmed: boolean
  canRetryPayment: boolean
  checkAccess: () => void
  reviewPurchase: (sats: number) => void
  retryOriginal: () => void
  freePageUrl?: string
}

export function ReaderAccess ({
  status, loading, quote, paymentUnconfirmed, canRetryPayment, checkAccess, reviewPurchase, retryOriginal, freePageUrl
}: ReaderAccessProps): React.ReactElement {
  const statusId = useId()
  const offer = loading || paymentUnconfirmed || canRetryPayment ? null : quote
  // Keep one live region mounted while switching from the wallet back to the reader.
  const announcement = offer == null
    ? status
    : `Page price ${offer.sats.toLocaleString()} ${offer.chain === 'main' ? 'sats' : 'test sats'}. Review the total in your wallet before paying.`

  return (
    <div className='reader-access'>
      <p id={statusId} role='status' aria-live='polite' aria-atomic='true'>{announcement}</p>
      <div className='reader-controls'>
        <button className={offer == null ? 'button' : 'button secondary'} type='button' disabled={loading} onClick={checkAccess}>
          Check access
        </button>
        {offer != null && (
          <button className='button' type='button' aria-describedby={statusId} onClick={() => { reviewPurchase(offer.sats) }}>
            Review purchase
          </button>
        )}
        {!loading && canRetryPayment && (
          <button className='button' type='button' onClick={retryOriginal}>
            Retry original delivery
          </button>
        )}
        {freePageUrl != null && <Link className='button secondary' to={freePageUrl}>Read page 1 free</Link>}
      </div>
      {paymentUnconfirmed && (
        <p>
          {canRetryPayment
            ? 'Retrying delivery uses the saved payment. You won’t pay again.'
            : 'Check the original payment in your wallet activity before paying again.'}
        </p>
      )}
    </div>
  )
}
