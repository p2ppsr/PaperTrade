import React from 'react'
import { ExternalLink, Monitor, Smartphone } from 'lucide-react'

type Device = Pick<Navigator, 'userAgent' | 'maxTouchPoints'>

export function isDesktopMac ({ userAgent, maxTouchPoints }: Device): boolean {
  // iPadOS can identify itself as macOS when requesting desktop sites.
  return /Macintosh/i.test(userAgent) && maxTouchPoints < 2
}

export function WalletDownloads ({ device }: { device: Device }): React.ReactElement {
  const ios = /iphone|ipad|ipod/i.test(device.userAgent) ||
    (/Macintosh/i.test(device.userAgent) && !isDesktopMac(device))
  const mobile = ios || /android/i.test(device.userAgent)
  const Icon = mobile ? Smartphone : Monitor
  const options = mobile
    ? [{
        label: ios ? 'Metanet Explorer for iOS' : 'Metanet Explorer for Android',
        href: ios
          ? 'https://apps.apple.com/us/app/metanet-explorer/id6752445658'
          : 'https://play.google.com/store/apps/details?id=app.metanet.explorer'
      }]
    : [
        { label: 'Peacock Wallet', href: 'https://userwallet.getmetanet.com/' },
        { label: 'Metanet Client', href: 'https://getmetanet.com/downloads' }
      ]
  return (
    <div className='wallet-options'>
      {options.map(option => (
        <a className='wallet-option' href={option.href} target='_blank' rel='noreferrer' key={option.label}>
          <Icon size={20} />
          <span>
            <strong>{option.label}</strong>
            {mobile && <small>Open PaperTrade inside the app.</small>}
          </span>
          <ExternalLink size={16} />
        </a>
      ))}
    </div>
  )
}

export function MacWalletSetup ({ reader }: { reader: boolean }): React.ReactElement {
  return (
    <>
      <p>In Peacock Wallet or Metanet Client, choose <strong>Connect browser apps securely…</strong> from the app menu. Review the Mac’s request to trust the local connection.</p>
      <p>If your browser blocked local network access, allow it for this site. Return here and select <strong>{reader ? 'Check access' : 'Retry'}</strong>.</p>
    </>
  )
}
