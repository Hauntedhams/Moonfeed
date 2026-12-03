import React, { useState, useEffect, useRef } from 'react';
import WalletPopup from './WalletPopup';
import { WalletChip } from '../utils/walletIdentity';
import { fetchTopTraders, useTopTraders } from '../utils/topTraders';
import { warmWalletProfiles } from '../utils/walletData';
import './TopTradersList.css';

// Remembers each coin's scroll position across opens/closes (and even a full
// remount) so tapping a wallet to view its profile and coming back drops the
// user back at the same row instead of resetting to the top.
const scrollPositions = new Map();

const TopTradersList = ({ coinAddress, isExpanded, preload = false, isOpen = true, previewLimit = 3, onWalletClick = null, onCountChange = null }) => {
  const { traders, loading, loaded, error } = useTopTraders(
    coinAddress,
    Boolean(isExpanded || preload || isOpen),
  );
  const [selectedWallet, setSelectedWallet] = useState(null);
  const [selectedTraderData, setSelectedTraderData] = useState(null);
  const scrollWindowRef = useRef(null);

  useEffect(() => {
    if (loaded) onCountChange?.(traders.length);
  }, [loaded, traders.length, onCountChange]);

  useEffect(() => {
    if (!loaded || !traders.length) return;
    warmWalletProfiles(traders.slice(0, 3).map((trader) => trader.wallet)).catch(() => {});
  }, [loaded, traders]);

  // Restore the saved scroll position once the list is open and populated —
  // e.g. after tapping a wallet's profile and coming back.
  useEffect(() => {
    if (!isOpen || !traders.length) return;
    const saved = scrollPositions.get(coinAddress);
    if (saved && scrollWindowRef.current) {
      scrollWindowRef.current.scrollTop = saved;
    }
  }, [isOpen, traders.length, coinAddress]);

  const handleScrollWindowScroll = (e) => {
    scrollPositions.set(coinAddress, e.currentTarget.scrollTop);
  };

  const formatCurrency = (amount) => {
    if (amount === 0) return '-';
    const absAmount = Math.abs(amount);
    if (absAmount >= 1000000) return `$${(absAmount / 1000000).toFixed(1)}M`;
    if (absAmount >= 1000) return `$${(absAmount / 1000).toFixed(1)}K`;
    return `$${absAmount.toFixed(0)}`;
  };

  if (!isExpanded && !preload && !loaded && !loading) {
    return (
      <div className="traders-placeholder">
        <p>Expand card to view top traders</p>
      </div>
    );
  }

  if (loading && traders.length === 0) {
    return (
      <div className="traders-loading">
        <div className="traders-loader" />
        <p>Loading top traders...</p>
      </div>
    );
  }

  if (error && traders.length === 0) {
    return (
      <div className="traders-error">
        <p>❌ {error}</p>
        <button 
          className="retry-btn"
          onClick={() => fetchTopTraders(coinAddress, { force: true }).catch(() => {})}
        >
          Try Again
        </button>
      </div>
    );
  }

  const visibleTraders = isOpen ? traders : traders.slice(0, previewLimit);

  return (
    <div className={`top-traders-container ${isOpen ? 'open' : 'preview'}`}>
      {traders.length === 0 ? (
        <div className="no-traders">No trader data available</div>
      ) : (
        <div className="traders-table-container">
          <div className="traders-table">
            {/* Column Headers */}
            <div className="table-header">
              <div className="col-rank">#</div>
              <div className="col-wallet">Wallet</div>
              <div className="col-pnl">PnL</div>
              <div className="col-buy">Buy</div>
              <div className="col-sell">Sell</div>
            </div>
            <div className="traders-scroll-window" ref={scrollWindowRef} onScroll={handleScrollWindowScroll}>
              {visibleTraders.map((trader, index) => (
                <div key={trader.wallet || index} className="table-row">
                  <div className="col-rank">#{index + 1}</div>
                  <div 
                    className={`col-wallet ${isOpen ? 'clickable' : ''}`}
                    onClick={() => {
                      if (!isOpen) return;
                      if (onWalletClick) {
                        warmWalletProfiles([trader.wallet], { priority: true }).catch(() => {});
                        onWalletClick(trader.wallet, {
                          displayName: trader.username || trader.name || trader.handle || trader.label || null,
                          mint: coinAddress,
                          traderData: trader,
                        });
                      } else {
                        setSelectedWallet(trader.wallet);
                        setSelectedTraderData(trader); // Pass full trader data
                      }
                    }}
                    title={isOpen ? 'Click to view wallet details' : 'Open top traders to interact'}
                  >
                    <WalletChip address={trader.wallet} size={30} />
                  </div>
                  <div className={`col-pnl ${trader.total >= 0 ? 'positive' : 'negative'}`}>
                    {formatCurrency(trader.total)}
                  </div>
                  <div className="col-buy">{formatCurrency(trader.total_invested || 0)}</div>
                  <div className="col-sell">{formatCurrency(trader.realized || 0)}</div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
      
      {/* Wallet Popup */}
      {selectedWallet && (
        <WalletPopup 
          walletAddress={selectedWallet}
          traderData={selectedTraderData}
          onClose={() => {
            setSelectedWallet(null);
            setSelectedTraderData(null);
          }}
        />
      )}
    </div>
  );
};

export default TopTradersList;
