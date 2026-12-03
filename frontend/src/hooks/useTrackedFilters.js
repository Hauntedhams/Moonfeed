import { useCallback, useEffect, useMemo, useState } from 'react';
import { getFullApiUrl } from '../config/api';

export const TRACKED_COIN_FILTERS = [
  { id: 'newest', label: 'Recently tracked' },
  { id: 'gainers', label: 'Top gainers' },
  { id: 'losers', label: 'Top losers' },
  { id: 'marketCap', label: 'Top market cap' },
  { id: 'volume', label: 'Top volume' },
  { id: 'oldest', label: 'Oldest tracked' },
];

export const TRACKED_WALLET_FILTERS = [
  { id: 'newest', label: 'Recently tracked' },
  { id: 'winRate', label: 'Top win rate' },
  { id: 'pnl', label: 'Top realized PnL' },
  { id: 'activity', label: 'Recent activity' },
  { id: 'trades', label: 'Most trades' },
];

const trackedTime = (item) => Number(item?.addedAt || item?.savedAt || item?.timestamp) || 0;
const finite = (value) => (value == null || value === '' || !Number.isFinite(Number(value)) ? null : Number(value));

export function useTrackedFilters({ wallets = [], coins = [] } = {}) {
  const [walletStats, setWalletStats] = useState(new Map());
  const [coinMetrics, setCoinMetrics] = useState(new Map());

  const walletKey = useMemo(() => wallets.map((wallet) => wallet.address).filter(Boolean).sort().join(','), [wallets]);
  const coinKey = useMemo(() => coins.map((coin) => coin.mintAddress || coin.address).filter(Boolean).sort().join(','), [coins]);

  useEffect(() => {
    const addresses = walletKey ? walletKey.split(',') : [];
    if (!addresses.length) {
      setWalletStats(new Map());
      return undefined;
    }
    let cancelled = false;
    fetch(getFullApiUrl('/api/wallet/stats-batch'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ addresses }),
    })
      .then((response) => response.ok ? response.json() : null)
      .then((data) => {
        if (!cancelled && data?.stats) setWalletStats(new Map(Object.entries(data.stats).filter(([, value]) => value)));
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [walletKey]);

  useEffect(() => {
    if (!coinKey) {
      setCoinMetrics(new Map());
      return undefined;
    }
    const known = new Set();
    const payload = coins
      .map((coin) => {
        const mint = coin.mintAddress || coin.address;
        if (!mint || known.has(mint)) return null;
        known.add(mint);
        return coin;
      })
      .filter(Boolean);
    if (!payload.length) return undefined;
    let cancelled = false;
    fetch(getFullApiUrl('/api/coins/artwork-batch'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ coins: payload }),
    })
      .then((response) => response.ok ? response.json() : null)
      .then((data) => {
        if (!cancelled && data?.coins) setCoinMetrics(new Map(Object.entries(data.coins)));
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [coinKey, coins]);

  const mergedCoins = useMemo(() => coins.map((coin) => ({
    ...coin,
    ...coinMetrics.get(coin.mintAddress || coin.address),
  })), [coinMetrics, coins]);

  const sortCoins = useCallback((sort) => [...mergedCoins].sort((a, b) => {
    const perf = (coin) => {
      const current = finite(coin.priceUsd ?? coin.price_usd ?? coin.price);
      const entry = finite(coin.trackedAtPrice);
      return current != null && entry != null && entry > 0 ? (current - entry) / entry : null;
    };
    if (sort === 'gainers' || sort === 'losers') {
      const left = perf(a);
      const right = perf(b);
      if (left == null && right == null) return trackedTime(b) - trackedTime(a);
      if (left == null) return 1;
      if (right == null) return -1;
      return sort === 'gainers' ? right - left : left - right;
    }
    if (sort === 'marketCap') return (finite(b.marketCap ?? b.market_cap_usd) || 0) - (finite(a.marketCap ?? a.market_cap_usd) || 0);
    if (sort === 'volume') return (finite(b.volume24h ?? b.volume_24h_usd) || 0) - (finite(a.volume24h ?? a.volume_24h_usd) || 0);
    if (sort === 'oldest') return trackedTime(a) - trackedTime(b);
    return trackedTime(b) - trackedTime(a);
  }), [mergedCoins]);

  const sortWallets = useCallback((sort) => [...wallets].sort((a, b) => {
    const left = walletStats.get(a.address) || {};
    const right = walletStats.get(b.address) || {};
    if (sort === 'winRate') return (finite(right.winRate) ?? -Infinity) - (finite(left.winRate) ?? -Infinity);
    if (sort === 'pnl') return (finite(right.realizedPnl) ?? -Infinity) - (finite(left.realizedPnl) ?? -Infinity);
    if (sort === 'activity') return (finite(right.lastTradeAt) || 0) - (finite(left.lastTradeAt) || 0);
    if (sort === 'trades') return (finite(right.totalTrades) || 0) - (finite(left.totalTrades) || 0);
    return trackedTime(b) - trackedTime(a);
  }), [walletStats, wallets]);

  const sortWalletTrades = useCallback((trades, sort) => [...trades].sort((a, b) => {
    const left = walletStats.get(a.walletAddress) || {};
    const right = walletStats.get(b.walletAddress) || {};
    if (sort === 'winRate') return (finite(right.winRate) ?? -Infinity) - (finite(left.winRate) ?? -Infinity);
    if (sort === 'pnl') return (finite(right.realizedPnl) ?? -Infinity) - (finite(left.realizedPnl) ?? -Infinity);
    if (sort === 'trades') return (finite(right.totalTrades) || 0) - (finite(left.totalTrades) || 0);
    if (sort === 'activity') return (finite(right.lastTradeAt) || 0) - (finite(left.lastTradeAt) || 0);
    return trackedTime(wallets.find((wallet) => wallet.address === b.walletAddress))
      - trackedTime(wallets.find((wallet) => wallet.address === a.walletAddress));
  }), [walletStats, wallets]);

  return { walletStats, coinMetrics, mergedCoins, sortCoins, sortWallets, sortWalletTrades };
}
