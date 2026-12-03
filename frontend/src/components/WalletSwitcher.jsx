// Instagram-style wallet switcher: pill showing the active viewing wallet,
// tap to flip between the connected wallet and the ⚡ trading wallet.
import React, { useState, useRef, useEffect } from 'react';
import './WalletSwitcher.css';

const shortAddr = (a) => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : '');

const BoltIcon = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M13 2 4.5 13.5H11L9.5 22 19 10h-6.5L13 2z" />
  </svg>
);

const WalletIcon = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
    <rect x="3" y="6" width="18" height="13" rx="2.5" />
    <path d="M16 12.5h2.5" strokeLinecap="round" />
    <path d="M3 9h18" />
  </svg>
);

const WalletSwitcher = ({
  mode,
  onChange,
  onAddWallet,
  onSelectExternal,
  mainAddress,
  instantAddress,
  externalWallets = [],
}) => {
  const [open, setOpen] = useState(false);
  const rootRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const onOutside = (e) => {
      if (!rootRef.current?.contains(e.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', onOutside);
    return () => document.removeEventListener('pointerdown', onOutside);
  }, [open]);

  const viewingInstant = mode === 'instant';
  const activeAddress = viewingInstant ? instantAddress : mainAddress;
  const savedExternal = externalWallets.filter((wallet) => wallet.address !== mainAddress);
  const activeLabel = viewingInstant ? 'Trading wallet' : 'Main wallet';

  return (
    <div className="wallet-switcher" ref={rootRef}>
      <button type="button" className="wallet-switcher-pill" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span className={`wallet-switcher-icon${viewingInstant ? ' bolt' : ''}`}>
          {viewingInstant ? <BoltIcon /> : <WalletIcon />}
        </span>
        <span className="wallet-switcher-label">
          {activeLabel}
          <span className="wallet-switcher-addr">{activeAddress ? shortAddr(activeAddress) : 'Connect wallet'}</span>
        </span>
        <svg className={`wallet-switcher-chevron${open ? ' open' : ''}`} width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
          <path d="M6 9l6 6 6-6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && (
        <div className="wallet-switcher-menu" role="menu">
          <button
            type="button"
            role="menuitemradio"
            aria-checked={mode === 'main'}
            className={`wallet-switcher-item${mode === 'main' ? ' active' : ''}`}
            onClick={() => { onChange('main'); setOpen(false); }}
          >
            <span className="wallet-switcher-icon"><WalletIcon /></span>
            <span className="wallet-switcher-item-text">
              Main wallet
              <span className="wallet-switcher-addr">{mainAddress ? shortAddr(mainAddress) : 'Not connected'}</span>
            </span>
            {mode === 'main' && <span className="wallet-switcher-check">✓</span>}
          </button>
          {savedExternal.map((wallet) => (
            <button
              key={wallet.address}
              type="button"
              role="menuitem"
              className="wallet-switcher-item wallet-switcher-item--saved"
              onClick={() => { onSelectExternal?.(wallet.address); setOpen(false); }}
            >
              <span className="wallet-switcher-icon"><WalletIcon /></span>
              <span className="wallet-switcher-item-text">
                {wallet.walletName}
                <span className="wallet-switcher-addr">{shortAddr(wallet.address)} · Reconnect</span>
              </span>
            </button>
          ))}
          {instantAddress && (
            <button
              type="button"
              role="menuitemradio"
              aria-checked={mode === 'instant'}
              className={`wallet-switcher-item${mode === 'instant' ? ' active' : ''}`}
              onClick={() => { onChange('instant'); setOpen(false); }}
            >
              <span className="wallet-switcher-icon bolt"><BoltIcon /></span>
              <span className="wallet-switcher-item-text">
                Trading wallet
                <span className="wallet-switcher-addr">{shortAddr(instantAddress)}</span>
              </span>
              {mode === 'instant' && <span className="wallet-switcher-check">✓</span>}
            </button>
          )}
          <div className="wallet-switcher-divider" />
          <button
            type="button"
            role="menuitem"
            className="wallet-switcher-item wallet-switcher-add"
            onClick={() => { setOpen(false); onAddWallet?.(); }}
          >
            <span className="wallet-switcher-add-icon">+</span>
            Add wallet
          </button>
        </div>
      )}
    </div>
  );
};

export default WalletSwitcher;
