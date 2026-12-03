import React, { useState, useEffect, useRef, useMemo } from 'react';
import { useWallet as useJupiterWallet } from '@jup-ag/wallet-adapter';
import { Connection } from '@solana/web3.js';
import { getFullApiUrl } from '../config/api';
import { useTrackedWallets } from '../contexts/TrackedWalletsContext';
import { useTrackedTrades } from '../contexts/TrackedTradesContext';
import { useDarkMode } from '../contexts/DarkModeContext';
import { useUserProfile } from '../contexts/UserProfileContext';
import { useDemoMode } from '../contexts/DemoModeContext';
import { useActiveWalletIdentity } from '../hooks/useWalletView';
import WalletSwitcher from './WalletSwitcher';
import WalletPopup from './WalletPopup';
import JupiterWalletButton from './JupiterWalletButton';
import { useWalletConnectOnboarding } from './WalletConnectOnboarding';
import NativeChart from './NativeChart';
import TwelveDataChart from './TwelveDataChart';
import './ProfileView.css';
import './OrdersView.css';
import { getTransactions, syncTransactionsWithAccount } from '../utils/transactionStorage';
import { computeFillStats, getSolUsdPrice } from '../utils/orderFillTracking';
import { fetchTriggerOrdersV2, cancelTriggerOrderV2 } from '../utils/triggerOrdersV2';
import CautionTapeBanner from './CautionTapeBanner';
import { resolveWalletDisplayName, WalletChip } from '../utils/walletIdentity';
import ProfileCoinTile, { ProfileCoinTileSkeleton } from './ProfileCoinTile';
import { fetchWalletPositions, shortAgo, buildHistoryItems } from '../utils/walletPositions';
import { fetchTokenPairInfoBatch } from '../utils/tokenPairInfo';
import { fetchJsonWithTimeout } from '../config/api';
import { useTrackedFilters } from '../hooks/useTrackedFilters';
import TrackedFilterBar from './TrackedFilterBar';

const ProfileView = ({ onTradeClick, onOpenPosition }) => {
  // Use Jupiter Wallet Kit adapter
  const jupiterWallet = useJupiterWallet();
  const { isDemoMode, demoPublicKey, disableDemoMode } = useDemoMode();
  const { getTradesForMint } = useTrackedTrades();

  // When demo mode is active, override wallet state so all screens are accessible
  const basePublicKey = isDemoMode ? demoPublicKey : jupiterWallet.publicKey;
  // Wallet view switcher: main connected wallet vs the ⚡ trading wallet.
  // The trading wallet is the active identity when selected — and the automatic
  // fallback whenever no main wallet is connected, so the app "stays signed in".
  // Shared identity resolver — same answer as the Trades page and the feed.
  const identity = useActiveWalletIdentity({ demoPublicKey: isDemoMode ? demoPublicKey : null });
  const { viewingInstant, publicKey, connected, instantWallet, setMode: setWalletViewMode } = identity;
  const disconnect = jupiterWallet.disconnect;
  const signTransaction = jupiterWallet.signTransaction;
  const { openWalletConnect } = useWalletConnectOnboarding();

  // Switching to "main" while no wallet is connected should ask to connect
  // instead of silently staying on the trading wallet.
  const handleWalletViewChange = (next) => {
    if (isDemoMode) { setWalletViewMode(next); return; }
    identity.switchTo(next, { onNeedsConnect: openWalletConnect });
  };

  const handleDisconnect = () => {
    setWalletViewMode('disconnected');
    if (viewingInstant) return;
    if (isDemoMode) {
      disableDemoMode();
      return;
    }
    disconnect();
  };

  // Universal profile sync from MongoDB
  const { profile, saving, saveProfile } = useUserProfile();
  
  // Create Solana connection (memoized to prevent recreation)
  const connectionRef = useRef(new Connection('https://api.mainnet-beta.solana.com', 'confirmed'));
  const connection = connectionRef.current;
  
  const { isDarkMode, toggleDarkMode } = useDarkMode();
  const [balance, setBalance] = useState(null);
  const [isLoadingBalance, setIsLoadingBalance] = useState(false);
  const [orders, setOrders] = useState([]);
  const [loadingOrders, setLoadingOrders] = useState(false);
  const [ordersError, setOrdersError] = useState(null);
  const [statusFilter, setStatusFilter] = useState('active');
  const [cancellingOrder, setCancellingOrder] = useState(null);
  const [coinBanners, setCoinBanners] = useState(new Map());
  const [positionPnl, setPositionPnl] = useState(new Map()); // mint -> { pnlTotal, holding, image } aggregate position P/L in USD
  const [positions, setPositions] = useState([]); // every coin this wallet ever traded (on-chain), newest first
  const [positionsLoading, setPositionsLoading] = useState(false);
  const [walletPnl, setWalletPnl] = useState(null); // { realized, unrealized, total } all-time, from /api/wallet/:owner
  const fileInputRef = useRef(null);
  const contentRef = useRef(null); // scrolled into view when a header stat is tapped
  const { trackedWallets, untrackWallet } = useTrackedWallets();
  const [trackedCoinsCount, setTrackedCoinsCount] = useState(0);
  const [trackedCoins, setTrackedCoins] = useState([]);
  const [trackedTab, setTrackedTab] = useState('wallets'); // 'wallets' | 'coins'
  const [walletTrackedSort, setWalletTrackedSort] = useState('newest');
  const [coinTrackedSort, setCoinTrackedSort] = useState('newest');
  const [selectedWallet, setSelectedWallet] = useState(null);
  const [profileTab, setProfileTab] = useState('history');
  const [transactions, setTransactions] = useState([]);
  const [solUsdPrice, setSolUsdPrice] = useState(150);
  const trackedFilters = useTrackedFilters({ wallets: trackedWallets, coins: trackedCoins });
  const sortedTrackedWallets = trackedFilters.sortWallets(walletTrackedSort);
  const sortedTrackedCoins = trackedFilters.sortCoins(coinTrackedSort);

  // Keep a live-ish SOL/USD price around for converting filled-order values to USD
  useEffect(() => {
    getSolUsdPrice().then(setSolUsdPrice);
  }, []);


  // Coin history detail sheet
  const [historyDetailCoin, setHistoryDetailCoin] = useState(null);
  const [historyDetailUseAdvancedChart, setHistoryDetailUseAdvancedChart] = useState(false);
  const [historyCurrentPrice, setHistoryCurrentPrice] = useState(null);
  const [historyPriceLoading, setHistoryPriceLoading] = useState(false);

  // Editing state for display name and bio
  const [editingName, setEditingName] = useState(false);
  const [editingBio, setEditingBio] = useState(false);
  const [nameInput, setNameInput] = useState('');
  const [bioInput, setBioInput] = useState('');
  const [profileSaveError, setProfileSaveError] = useState(null);

  // Keep local editing inputs in sync with remote profile
  useEffect(() => {
    setNameInput(profile.displayName || '');
    setBioInput(profile.bio || '');
  }, [profile.displayName, profile.bio]);

  // Convenience alias used throughout
  const profilePicture = profile.profilePicture;

  // Read the account's synced tracked-coins count directly from the backend —
  // combined with trackedWallets for the "Tracked" stat, so it reflects real
  // persisted data instead of only ever counting wallets.
  useEffect(() => {
    if (!connected || !publicKey) { setTrackedCoinsCount(0); setTrackedCoins([]); return; }
    let cancelled = false;
    fetch(getFullApiUrl(`/api/users/${publicKey.toString()}/tracked-coins`))
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled) return;
        const coins = Array.isArray(data?.trackedCoins) ? data.trackedCoins : [];
        setTrackedCoins(coins);
        setTrackedCoinsCount(coins.length);
      })
      .catch(() => { if (!cancelled) { setTrackedCoinsCount(0); setTrackedCoins([]); } });
    return () => { cancelled = true; };
  }, [connected, publicKey]);

  // Fetch SOL balance when wallet connects
  useEffect(() => {
    const setupWallet = async () => {
      if (connected && publicKey) {
        fetchBalance();
        fetchOrders();
      } else {
        setBalance(null);
        setOrders([]);
        
        // Clear order caches on disconnect
        const { clearAllOrderCaches } = await import('../utils/orderCache.js');
        clearAllOrderCaches();
      }
    };
    
    setupWallet();
  }, [connected, publicKey]); // Removed connection from dependencies

  // Refresh orders when filter changes
  useEffect(() => {
    if (connected && publicKey) {
      fetchOrders();
    }
  }, [statusFilter]);

  // Load transaction history (local + MongoDB remote sync) and fetch their banners
  useEffect(() => {
    if (publicKey) {
      const addr = publicKey.toString();
      const localTxs = getTransactions(addr);
      setTransactions(localTxs);
      if (localTxs.length) fetchCoinBanners(localTxs);

      // Async sync with MongoDB account database
      syncTransactionsWithAccount(addr).then(syncedTxs => {
        if (syncedTxs && syncedTxs.length) {
          setTransactions(syncedTxs);
          fetchCoinBanners(syncedTxs);
        }
      });
    } else {
      setTransactions([]);
    }
  }, [publicKey]);

  // Full trade history for the history grid: ONE positions call returns every
  // coin this wallet has ever traded on-chain (not just swaps made inside
  // Moonfeed), each with realized + unrealized PnL. Fresh data replaces the
  // previous wallet's grid only once it arrives, so switching never flashes empty.
  useEffect(() => {
    if (!publicKey) { setPositionPnl(new Map()); setPositions([]); setWalletPnl(null); return; }
    const addr = publicKey.toString();
    let cancelled = false;
    setPositionsLoading(true);
    fetchWalletPositions(addr, { limit: 200 })
      .then(({ positions: list }) => {
        if (cancelled) return;
        setPositions(list);
        setPositionPnl(new Map(list.map((p) => [p.mint, {
          pnlTotal: Number(p.pnl?.total) || 0,
          realized: Number(p.pnl?.realized) || 0,
          unrealized: Number(p.pnl?.unrealized) || 0,
          holding: Boolean(p.holding),
          image: p.image || null,
        }])));
        // Banner art for the coins the user sees first.
        if (list.length) fetchCoinBanners(list.slice(0, 60).map((p) => ({ tokenMint: p.mint })));
      })
      .catch(() => { if (!cancelled) { setPositions([]); setPositionPnl(new Map()); } })
      .finally(() => { if (!cancelled) setPositionsLoading(false); });
    fetchJsonWithTimeout(getFullApiUrl(`/api/wallet/${addr}`), { timeoutMs: 10000 })
      .then((d) => { if (!cancelled && d?.success && d.pnl) setWalletPnl(d.pnl); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [publicKey]);

  // Warm the OTHER wallet's history in the background so flipping the switcher
  // is instant instead of waiting on a cold upstream call.
  const otherWalletAddress = viewingInstant ? identity.mainAddress : (instantWallet?.publicKey || null);
  useEffect(() => {
    if (!publicKey || !otherWalletAddress || otherWalletAddress === publicKey.toString()) return undefined;
    const t = setTimeout(() => { fetchWalletPositions(otherWalletAddress, { limit: 200 }).catch(() => {}); }, 1500);
    return () => clearTimeout(t);
  }, [publicKey, otherWalletAddress]);

  useEffect(() => {
    if (!publicKey || !transactions.length || positionsLoading) return;
    const addr = publicKey.toString();
    const missingMints = [...new Set(transactions.map(t => t.tokenMint).filter(Boolean))].filter(m => !positionPnl.has(m));
    if (!missingMints.length) return;
    let cancelled = false;
    (async () => {
      const updates = new Map();
      await Promise.all(missingMints.slice(0, 8).map(async (mint) => {
        try {
          const res = await fetch(getFullApiUrl(`/api/wallet/${addr}/position/${mint}`));
          const data = await res.json();
          if (data?.success) {
            updates.set(mint, {
              pnlTotal: Number(data?.pnl?.total) || 0,
              realized: Number(data?.pnl?.realized) || 0,
              unrealized: Number(data?.pnl?.unrealized) || 0,
              holding: Number(data?.pnl?.unrealized) !== 0,
              image: data.image || null,
            });
          }
        } catch (_) { /* silent */ }
      }));
      if (!cancelled && updates.size) setPositionPnl(prev => new Map([...prev, ...updates]));
    })();
    return () => { cancelled = true; };
  }, [publicKey, transactions, positionsLoading]);

  const formatUsdPnl = (n) => {
    const abs = Math.abs(n);
    const sign = n >= 0 ? '+' : '-';
    if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
    if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(2)}K`;
    return `${sign}$${abs.toFixed(2)}`;
  };

  // One tile per coin: every on-chain position first, then any Moonfeed swap
  // too new to be indexed upstream yet. Newest activity first.
  const historyItems = useMemo(
    () => buildHistoryItems(positions, transactions, positionPnl),
    [positions, transactions, positionPnl]
  );

  const totalTradeCount = useMemo(() => {
    const fromChain = historyItems.reduce((n, item) => n + (item.trades || 0), 0);
    return fromChain || transactions.length;
  }, [historyItems, transactions.length]);

  const fetchBalance = async () => {
    if (!publicKey || !connection) return;
    
    setIsLoadingBalance(true);
    try {
      const balance = await connection.getBalance(publicKey);
      setBalance(balance / 1000000000); // Convert lamports to SOL
    } catch (error) {
      console.error('Error fetching balance:', error);
      setBalance(null);
    } finally {
      setIsLoadingBalance(false);
    }
  };

  const formatAddress = (address) => {
    if (!address) return isDemoMode ? 'DEMO...ACCT' : '';
    const str = address.toString();
    return `${str.slice(0, 4)}...${str.slice(-4)}`;
  };

  const copyToClipboard = async (text) => {
    try {
      await navigator.clipboard.writeText(text);
      // You could add a toast notification here
    } catch (error) {
      console.error('Failed to copy:', error);
    }
  };

  // Helper function to check if an order is expired
  const isOrderExpired = (order) => {
    if (!order.expiresAt) return false;
    
    try {
      const expiresAtDate = new Date(order.expiresAt);
      if (isNaN(expiresAtDate.getTime())) return false;
      
      const now = new Date();
      return now > expiresAtDate;
    } catch (err) {
      console.error('Error checking order expiration:', err);
      return false;
    }
  };

  // Fetch active orders
  // Fetch banner images from Dexscreener for order cards — batched 30 mints
  // per request (Dexscreener accepts a comma list) instead of one call per coin.
  // Goes through the shared pair-info cache so the position sheet / chart can
  // reuse the same lookup (pool address + banner) without another request.
  const fetchCoinBanners = async (orderList) => {
    const uniqueMints = [...new Set(orderList.map(o => o.tokenMint).filter(Boolean))];
    if (!uniqueMints.length) return;
    const infos = await fetchTokenPairInfoBatch(uniqueMints);
    const updates = new Map();
    for (const [mint, info] of infos) {
      const banner = info.banner || info.image || null;
      if (banner || info.pairAddress || info.priceNative) {
        updates.set(mint, { banner, pairAddress: info.pairAddress || null, priceNative: info.priceNative || null });
      }
    }
    if (updates.size) setCoinBanners(prev => new Map([...prev, ...updates]));
  };

  const fetchOrders = async () => {
    if (!publicKey) return;
    
    const walletAddress = publicKey.toString();

    // Trigger V2 orders (wallet-private). Only fetched when a JWT is already
    // cached from a previous sign-in — never prompts the wallet from here.
    let v2Orders = [];
    if (!isDemoMode) {
      try {
        const list = await fetchTriggerOrdersV2({
          walletAddress,
          signMessage: jupiterWallet.signMessage || null,
          signTransaction: jupiterWallet.signTransaction || null,
          state: statusFilter === 'active' ? 'active' : 'past',
          interactive: false,
        });
        if (Array.isArray(list)) v2Orders = list;
      } catch (err) {
        console.warn('[Profile] V2 orders fetch failed:', err.message);
      }
    }
    const withV2 = (list) => [
      ...v2Orders,
      ...list.map((o) => ({ ...o, source: o.source || 'v1' })),
    ].sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    
    // Check cache first
    const { getCachedOrders, setCachedOrders } = await import('../utils/orderCache.js');
    const cachedOrders = getCachedOrders(walletAddress, statusFilter);
    
    if (cachedOrders) {
      // Use cached data
      if (statusFilter === 'active') {
        const activeOrders = [];
        const expiredOrders = [];
        
        cachedOrders.forEach(order => {
          if (isOrderExpired(order)) {
            expiredOrders.push(order);
          } else {
            activeOrders.push(order);
          }
        });
        
        if (expiredOrders.length > 0) {
          console.warn(`[Profile] Found ${expiredOrders.length} expired order(s) in cached active orders`);
        }
        
        const mergedActive = withV2(activeOrders);
        setOrders(mergedActive);
        fetchCoinBanners(mergedActive);
      } else {
        const enrichedCached = withV2(cachedOrders.map(order => ({
          ...order,
          isExpired: isOrderExpired(order)
        })));
        setOrders(enrichedCached);
        fetchCoinBanners(enrichedCached);
      }
      
      setLoadingOrders(false);
      setOrdersError(null);
      return; // Exit early, using cache
    }
    
    // No cache, fetch from backend
    setLoadingOrders(true);
    setOrdersError(null);

    try {
      const url = getFullApiUrl(`/api/trigger/orders?wallet=${walletAddress}&status=${statusFilter}`);
      const response = await fetch(url);
      
      if (!response.ok) {
        throw new Error('Failed to fetch orders');
      }

      const result = await response.json();
      
      if (result.success) {
        let fetchedOrders = result.orders || [];
        
        // ENRICH ORDERS WITH STORED SIGNATURES FROM LOCALSTORAGE
        const { enrichOrderWithStoredSignatures } = await import('../utils/orderStorage.js');
        fetchedOrders = fetchedOrders.map(order => enrichOrderWithStoredSignatures(order));
        
        // Cache the fetched orders
        setCachedOrders(walletAddress, statusFilter, fetchedOrders);
        
        // CLIENT-SIDE EXPIRATION FILTERING:
        // If viewing "active" orders, filter out expired ones
        if (statusFilter === 'active') {
          const activeOrders = [];
          const expiredOrders = [];
          
          fetchedOrders.forEach(order => {
            if (isOrderExpired(order)) {
              expiredOrders.push(order);
            } else {
              activeOrders.push(order);
            }
          });
          
          // Log expired orders for debugging
          if (expiredOrders.length > 0) {
            console.warn(`[Profile] Found ${expiredOrders.length} expired order(s) in active orders:`, 
              expiredOrders.map(o => ({ orderId: o.orderId, expiresAt: o.expiresAt })));
          }
          
          // Only show non-expired orders in active tab
          const mergedActive = withV2(activeOrders);
          setOrders(mergedActive);
          fetchCoinBanners(mergedActive);
        } else {
          // For history tab, mark expired orders with a flag
          fetchedOrders = withV2(fetchedOrders.map(order => ({
            ...order,
            isExpired: isOrderExpired(order)
          })));
          
          setOrders(fetchedOrders);
          fetchCoinBanners(fetchedOrders);
        }
      } else {
        throw new Error(result.error || 'Unknown error');
      }
    } catch (err) {
      console.error('Error fetching orders:', err);
      setOrdersError(err.message);
      setOrders([]);
    } finally {
      setLoadingOrders(false);
    }
  };

  // Handle cancel order
  const handleCancelOrder = async (orderId) => {
    if (!publicKey || !signTransaction) {
      alert('Please connect your wallet first');
      return;
    }

    // V2 orders use the two-step cancel: initiate → sign withdrawal → confirm.
    const orderToCancel = orders.find((o) => (o.orderId || o.id) === orderId);
    if (orderToCancel?.source === 'v2') {
      setCancellingOrder(orderId);
      try {
        await cancelTriggerOrderV2({
          walletAddress: publicKey.toString(),
          signMessage: jupiterWallet.signMessage || null,
          signTransaction: jupiterWallet.signTransaction || null,
          orderId,
        });
        const { invalidateOrderCache } = await import('../utils/orderCache.js');
        invalidateOrderCache(publicKey.toString());
        await fetchOrders();
      } catch (err) {
        console.error('[Cancel Order V2] ❌ Error:', err);
        if (!/reject/i.test(err.message || '')) {
          alert('Failed to cancel order: ' + (err.message || err));
        }
      } finally {
        setCancellingOrder(null);
      }
      return;
    }

    setCancellingOrder(orderId);

    try {
      const walletAddress = publicKey.toString();
      
      // Step 1: Get cancel transaction from backend
      console.log('[Cancel Order] Step 1: Requesting cancel transaction from backend...');
      const response = await fetch(getFullApiUrl('/api/trigger/cancel-order'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          maker: walletAddress,
          orderId
        })
      });

      const result = await response.json();

      if (!result.success) {
        throw new Error(result.error || 'Failed to create cancel transaction');
      }

      if (!result.transaction) {
        throw new Error('No transaction returned from backend');
      }

      console.log('[Cancel Order] Step 2: Transaction received, requesting wallet signature...');
      console.log('[Cancel Order] Transaction data:', {
        hasTransaction: !!result.transaction,
        transactionLength: result.transaction?.length,
        requestId: result.requestId
      });

      // Step 2: Import required Solana libraries and decode transaction
      const { Transaction, VersionedTransaction } = await import('@solana/web3.js');
      
      // Decode the transaction - try both formats
      let transaction;
      let isVersioned = false;
      
      // Browser-safe base64 decode (no Buffer polyfill needed)
      const _b64 = result.transaction;
      const _bin = atob(_b64);
      const transactionBytes = new Uint8Array(_bin.length);
      for (let _i = 0; _i < _bin.length; _i++) transactionBytes[_i] = _bin.charCodeAt(_i);

      try {
        // First, try to decode as versioned transaction (v0)
        console.log('[Cancel Order] Attempting versioned transaction decode...');
        transaction = VersionedTransaction.deserialize(transactionBytes);
        isVersioned = true;
        console.log('[Cancel Order] ✅ Decoded as versioned transaction');
      } catch (versionedError) {
        console.log('[Cancel Order] ❌ Versioned decode failed:', versionedError.message);
        console.log('[Cancel Order] Attempting legacy transaction decode...');
        
        // Fallback to legacy transaction
        try {
          transaction = Transaction.from(transactionBytes);
          console.log('[Cancel Order] ✅ Decoded as legacy transaction');
        } catch (legacyError) {
          console.error('[Cancel Order] ❌ Both decode methods failed:', {
            versionedError: versionedError.message,
            legacyError: legacyError.message,
            transactionPreview: result.transaction?.substring(0, 100)
          });
          
          // Provide detailed error with Jupiter link
          const jupiterUrl = `https://jup.ag/limit/${publicKey.toString()}`;
          throw new Error(
            `Failed to decode transaction. This may be a Jupiter API issue.\n\n` +
            `You can cancel this order directly on Jupiter:\n${jupiterUrl}\n\n` +
            `Error details:\n- Versioned: ${versionedError.message}\n- Legacy: ${legacyError.message}`
          );
        }
      }

      // Step 3: Send transaction for signing
      console.log('[Cancel Order] Step 3: Sending transaction to wallet for signing...');
      
      const signedTransaction = await signTransaction(transaction);
      
      // Serialize the signed transaction (browser-safe base64 encode)
      const _serialized = signedTransaction.serialize();
      let _binaryStr = '';
      for (let _i = 0; _i < _serialized.length; _i++) _binaryStr += String.fromCharCode(_serialized[_i]);
      const signedTransactionBase64 = btoa(_binaryStr);

      console.log('[Cancel Order] Step 4: Executing signed transaction...');

      // Step 4: Execute the signed transaction
      const executeResponse = await fetch(getFullApiUrl('/api/trigger/execute'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          signedTransaction: signedTransactionBase64,
          requestId: result.requestId
        })
      });

      const executeResult = await executeResponse.json();

      if (!executeResult.success) {
        throw new Error(executeResult.error || 'Failed to execute cancel transaction');
      }

      console.log('[Cancel Order] ✅ Order cancelled successfully!', executeResult.signature);
      
      // Store cancel signature in localStorage
      if (executeResult.signature && orderId) {
        const { storeOrderSignature } = await import('../utils/orderStorage.js');
        storeOrderSignature({
          orderId,
          signature: executeResult.signature,
          maker: publicKey.toString(),
          orderType: 'cancel'
        });
      }
      
      // Invalidate order cache since we cancelled an order
      const { invalidateOrderCache } = await import('../utils/orderCache.js');
      invalidateOrderCache(publicKey.toString());
      
      // Show success message with transaction link
      const signature = executeResult.signature;
      if (confirm(`Order cancelled successfully!\n\nTransaction: ${signature}\n\nClick OK to view on Solscan`)) {
        window.open(`https://solscan.io/tx/${signature}`, '_blank');
      }

      // Refresh orders
      await fetchOrders();
    } catch (err) {
      console.error('[Cancel Order] ❌ Error:', err);
      
      // Generate Jupiter link for manual cancellation
      const jupiterUrl = `https://jup.ag/limit/${publicKey.toString()}`;
      
      // More detailed error message
      let errorMessage = 'Failed to cancel order: ' + err.message;
      let showJupiterOption = true;
      
      if (err.message.includes('User rejected')) {
        errorMessage = 'Order cancellation was rejected. Please approve the transaction in your wallet to cancel the order.';
        showJupiterOption = false;
      } else if (err.message.includes('Wallet does not support')) {
        errorMessage = 'Your wallet does not support transaction signing. Please use a compatible wallet or cancel on Jupiter.';
      } else if (err.message.includes('decode')) {
        errorMessage = 'Failed to decode the cancellation transaction. This may be a temporary Jupiter API issue.\n\n' +
                      'You can cancel this order directly on Jupiter instead.';
      }
      
      // Show error with option to open Jupiter
      if (showJupiterOption) {
        const openJupiter = confirm(
          errorMessage + '\n\n' +
          'Would you like to open Jupiter to cancel this order manually?\n\n' +
          'Click OK to open Jupiter, or Cancel to try again later.'
        );
        
        if (openJupiter) {
          window.open(jupiterUrl, '_blank');
        }
      } else {
        alert(errorMessage);
      }
    } finally {
      setCancellingOrder(null);
    }
  };

  // Profile picture management — syncs to MongoDB via context
  const handleProfilePictureChange = (event) => {
    const file = event.target.files?.[0];
    if (!file) return;

    if (!file.type.startsWith('image/')) {
      alert('Please select an image file');
      return;
    }

    if (file.size > 500 * 1024) {
      alert('Image size must be less than 500KB');
      return;
    }

    const reader = new FileReader();
    reader.onloadend = async () => {
      const base64String = reader.result;
      setProfileSaveError(null);
      const result = await saveProfile({ profilePicture: base64String });
      if (!result.success) {
        setProfileSaveError(result.error || 'Failed to save profile picture');
      }
    };
    reader.readAsDataURL(file);
  };

  const removeProfilePicture = async () => {
    setProfileSaveError(null);
    const result = await saveProfile({ profilePicture: null });
    if (!result.success) {
      setProfileSaveError(result.error || 'Failed to remove profile picture');
    }
  };

  const handleSaveName = async () => {
    setProfileSaveError(null);
    const result = await saveProfile({ displayName: nameInput });
    if (result.success) {
      setEditingName(false);
    } else {
      setProfileSaveError(result.error || 'Failed to save display name');
    }
  };

  const handleSaveBio = async () => {
    setProfileSaveError(null);
    const result = await saveProfile({ bio: bioInput });
    if (result.success) {
      setEditingBio(false);
    } else {
      setProfileSaveError(result.error || 'Failed to save bio');
    }
  };


  const formatPrice = (price) => {
    if (!price) return '0';
    const num = parseFloat(price);
    if (num < 0.01) return num.toFixed(6);
    if (num < 1) return num.toFixed(4);
    return num.toFixed(2);
  };

  const handleHistoryCardClick = async (tx) => {
    // Preferred: the FOMO-style PositionDetailView (chart + entry/exit pins + PnL).
    if (onOpenPosition && publicKey && tx.tokenMint) {
      // Hand over everything already on screen so the sheet renders its stats,
      // banner and chart immediately instead of re-fetching them.
      const pair = coinBanners.get(tx.tokenMint);
      const row = positions.find((p) => p.mint === tx.tokenMint) || null;
      onOpenPosition(publicKey.toString(), tx.tokenMint, {
        displayName: profile.displayName || 'You',
        tokenSymbol: tx.tokenSymbol,
        tokenName: tx.tokenName,
        tokenImage: tx.tokenImage || row?.image || null,
        tokenBanner: pair?.banner || null,
        pairAddress: pair?.pairAddress || null,
        position: row,
        type: tx.type,
        solAmount: tx.type === 'sell' ? tx.outputAmount : tx.inputAmount,
        timestamp: tx.timestamp,
      });
      return;
    }
    // Fallback: the legacy inline history sheet.
    setHistoryDetailCoin(tx);
    setHistoryCurrentPrice(null);
    setHistoryPriceLoading(true);
    try {
      const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${tx.tokenMint}`);
      const data = await res.json();
      const pair = data?.pairs?.[0];
      if (pair?.priceNative) {
        setHistoryCurrentPrice(parseFloat(pair.priceNative));
      }
    } catch (e) {
      console.error('[ProfileView] Error fetching current price:', e);
    } finally {
      setHistoryPriceLoading(false);
    }
  };

  const formatDate = (timestamp) => {
    if (!timestamp) return 'N/A';
    
    try {
      const date = new Date(timestamp);
      
      // Check if date is valid
      if (isNaN(date.getTime())) {
        console.warn('Invalid timestamp:', timestamp);
        return 'Invalid date';
      }
      
      return date.toLocaleString('en-US', {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      });
    } catch (err) {
      console.error('Error formatting date:', err, timestamp);
      return 'Invalid date';
    }
  };

  // Tapping a header stat (Trades/Orders/Tracked) jumps straight to that tab's
  // scrollable list below, Instagram-style, instead of just being a static number.
  const handleStatClick = (tab) => {
    setProfileTab(tab);
    contentRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  if (!connected) {
    return (
      <div className="profile-view pv-social">
        {/* ─── INSTAGRAM-STYLE HEADER (locked preview) ─── */}
        <div className="pv-ig-header">
          <div className="pv-ig-top-row">
            <div className="pv-ig-avatar-wrap pv-ig-avatar-wrap--locked" title="Connect a wallet to add a photo">
              <div className="pv-ig-avatar-ph">
                <svg width="36" height="36" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                  <circle cx="12" cy="8" r="4" stroke="currentColor" strokeWidth="2"/>
                  <path d="M6 21v-2a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v2" stroke="currentColor" strokeWidth="2"/>
                </svg>
              </div>
            </div>
            <div className="pv-ig-stats">
              <div className="pv-ig-stat">
                <span className="pv-ig-stat-num">0</span>
                <span className="pv-ig-stat-label">Trades</span>
              </div>
              <div className="pv-ig-stat">
                <span className="pv-ig-stat-num">0</span>
                <span className="pv-ig-stat-label">Orders</span>
              </div>
              <div className="pv-ig-stat">
                <span className="pv-ig-stat-num">0</span>
                <span className="pv-ig-stat-label">Tracked</span>
              </div>
            </div>
          </div>

          <h2 className="pv-ig-display-name">
            <span className="pv-ig-ph">Your Profile</span>
          </h2>
          <p className="pv-ig-bio">
            Connect a wallet to customize your profile — set up your name, photo and bio, and unlock tracking, comments, saved coins and trade history.
          </p>

          <div className="pv-ig-connect-cta">
            <JupiterWalletButton label="Connect wallet to customize" />
            <p className="wallet-hint">
              Browse everything for free — a wallet is only needed to customize your profile and trade.
            </p>
            {instantWallet && (
              <button
                type="button"
                className="orders-view-instant-link"
                onClick={() => setWalletViewMode('instant')}
              >
                View your trading wallet instead
              </button>
            )}
          </div>

          <div className="pv-ig-actions">
            <button className="pv-ig-btn pv-ig-btn--icon" onClick={toggleDarkMode} title={isDarkMode ? 'Light mode' : 'Dark mode'}>
              {isDarkMode ? (
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                  <circle cx="12" cy="12" r="4" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/>
                  <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/>
                </svg>
              ) : (
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                  <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                </svg>
              )}
            </button>
          </div>
        </div>

        {/* ─── TAB BAR (locked preview) ─── */}
        <div className="pv-ig-tabbar pv-ig-tabbar--locked">
          <div className="pv-ig-tab pv-ig-tab--active" title="Trade History">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/>
              <rect x="14" y="14" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/>
            </svg>
          </div>
          <div className="pv-ig-tab" title="Limit Orders">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2"/>
              <rect x="9" y="3" width="6" height="4" rx="1"/>
              <line x1="9" y1="12" x2="15" y2="12"/>
              <line x1="9" y1="16" x2="13" y2="16"/>
            </svg>
          </div>
          <div className="pv-ig-tab" title="Wallet">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M20 12V8H6a2 2 0 01-2-2c0-1.1.9-2 2-2h12v4"/>
              <path d="M4 6v12a2 2 0 002 2h14v-4"/>
              <path d="M18 12a2 2 0 000 4h4v-4h-4z"/>
            </svg>
          </div>
          <div className="pv-ig-tab" title="Tracked Wallets">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2"/>
              <circle cx="9" cy="7" r="4"/>
              <path d="M23 21v-2a4 4 0 00-3-3.87"/>
              <path d="M16 3.13a4 4 0 010 7.75"/>
            </svg>
          </div>
          <div className="pv-ig-tab" title="Portfolio">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="18" y1="20" x2="18" y2="10"/>
              <line x1="12" y1="20" x2="12" y2="4"/>
              <line x1="6" y1="20" x2="6" y2="14"/>
              <path d="M2 20h20"/>
            </svg>
          </div>
        </div>

        {/* ─── LOCKED CONTENT PROMPT ─── */}
        <div className="pv-ig-content">
          <div className="pv-ig-empty">
            <p>Connect wallet to customize</p>
            <span>Set up your profile and unlock tracking, comments, saved coins and trade history.</span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="profile-view pv-social">
      <input ref={fileInputRef} type="file" accept="image/*" onChange={handleProfilePictureChange} style={{ display: 'none' }} />

      {/* Demo Mode banner */}
      {isDemoMode && (
        <div style={{
          background: 'rgba(255,215,0,0.15)',
          border: '1px solid rgba(255,215,0,0.5)',
          borderRadius: '8px',
          padding: '8px 14px',
          margin: '8px',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          fontSize: '13px',
          color: '#FFD700',
        }}>
          <span>Demo Mode — App Review Access</span>
          <button
            onClick={disableDemoMode}
            style={{ background: 'none', border: 'none', color: '#FFD700', cursor: 'pointer', fontSize: '16px' }}
          >
            ✕
          </button>
        </div>
      )}

      {/* ─── INSTAGRAM-STYLE HEADER ─── */}
      <div className="pv-ig-header">
        <div className="pv-ig-top-row">
          <div className="pv-ig-avatar-wrap" onClick={() => fileInputRef.current?.click()} title="Update photo">
            {profilePicture ? (
              <img src={profilePicture} alt="Profile" className="pv-ig-avatar" />
            ) : (
              <div className="pv-ig-avatar-ph">
                <svg width="36" height="36" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                  <circle cx="12" cy="8" r="4" stroke="currentColor" strokeWidth="2"/>
                  <path d="M6 21v-2a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v2" stroke="currentColor" strokeWidth="2"/>
                </svg>
              </div>
            )}
          </div>
          <div className="pv-ig-stats">
            <button type="button" className="pv-ig-stat pv-ig-stat--clickable" onClick={() => handleStatClick('history')}>
              <span className="pv-ig-stat-num">{totalTradeCount}</span>
              <span className="pv-ig-stat-label">Trades</span>
            </button>
            <button type="button" className="pv-ig-stat pv-ig-stat--clickable" onClick={() => handleStatClick('orders')}>
              <span className="pv-ig-stat-num">{orders.filter(o => o.status === 'active').length}</span>
              <span className="pv-ig-stat-label">Orders</span>
            </button>
            <button type="button" className="pv-ig-stat pv-ig-stat--clickable" onClick={() => handleStatClick('tracked')}>
              <span className="pv-ig-stat-num">{trackedWallets.length + trackedCoinsCount}</span>
              <span className="pv-ig-stat-label">Tracked</span>
            </button>
          </div>
        </div>

        <WalletSwitcher
          mode={viewingInstant ? 'instant' : 'main'}
          onChange={handleWalletViewChange}
          onAddWallet={() => openWalletConnect({ addWallet: true })}
          onSelectExternal={(address) => identity.switchToExternal(address, { onNeedsConnect: openWalletConnect })}
          mainAddress={basePublicKey?.toString() || null}
          instantAddress={instantWallet?.publicKey || null}
          externalWallets={identity.externalWallets}
        />

        <button className="pv-ig-addr-chip" onClick={() => copyToClipboard(publicKey?.toString())} title="Copy full address">
          @{formatAddress(publicKey)}
        </button>

        {editingName ? (
          <div className="pv-ig-field-edit">
            <input value={nameInput} onChange={e => setNameInput(e.target.value)} maxLength={32} placeholder="Display name" className="pv-ig-field-input" autoFocus />
            <button onClick={handleSaveName} disabled={saving} className="pv-ig-save-btn">{saving ? '…' : '✓'}</button>
            <button onClick={() => { setEditingName(false); setNameInput(profile.displayName || ''); }} className="pv-ig-cancel-btn">✕</button>
          </div>
        ) : (
          <h2 className="pv-ig-display-name" onClick={() => setEditingName(true)}>
            {profile.displayName || <span className="pv-ig-ph">Add name</span>}
          </h2>
        )}

        {editingBio ? (
          <div className="pv-ig-field-edit pv-ig-field-edit--bio">
            <textarea value={bioInput} onChange={e => setBioInput(e.target.value)} maxLength={160} placeholder="Add a bio" className="pv-ig-field-input" rows={2} autoFocus />
            <div className="pv-ig-bio-btns">
              <button onClick={handleSaveBio} disabled={saving} className="pv-ig-save-btn">{saving ? '…' : 'Save'}</button>
              <button onClick={() => { setEditingBio(false); setBioInput(profile.bio || ''); }} className="pv-ig-cancel-btn">Cancel</button>
            </div>
          </div>
        ) : (
          <p className="pv-ig-bio" onClick={() => setEditingBio(true)}>
            {profile.bio || <span className="pv-ig-ph">Add a bio</span>}
          </p>
        )}

        {profileSaveError && <p className="pv-ig-save-error">{profileSaveError}</p>}

        {/* All-time PnL strip — realized vs theoretical (open positions) */}
        {walletPnl && (Number.isFinite(Number(walletPnl.total)) || Number.isFinite(Number(walletPnl.realized))) && (
          <div className="pv-ig-pnl-strip">
            <span className={`pv-ig-pnl-chip ${Number(walletPnl.total ?? walletPnl.realized) >= 0 ? 'up' : 'down'}`}>
              {formatUsdPnl(Number(walletPnl.total ?? walletPnl.realized))}
              <small>all-time</small>
            </span>
            <span className="pv-ig-pnl-detail">
              <b className={Number(walletPnl.realized) >= 0 ? 'up' : 'down'}>{formatUsdPnl(Number(walletPnl.realized) || 0)}</b> realized
              {Number(walletPnl.unrealized) !== 0 && Number.isFinite(Number(walletPnl.unrealized)) && (
                <> · <b className={Number(walletPnl.unrealized) >= 0 ? 'up' : 'down'}>{formatUsdPnl(Number(walletPnl.unrealized))}</b> open</>
              )}
            </span>
          </div>
        )}

        <div className="pv-ig-actions">
          <button className="pv-ig-btn pv-ig-btn--edit" onClick={() => setEditingName(true)}>Edit profile</button>
          <button className="pv-ig-btn pv-ig-btn--edit" onClick={handleDisconnect}>Disconnect</button>
          <button className="pv-ig-btn pv-ig-btn--icon" onClick={toggleDarkMode} title={isDarkMode ? 'Light mode' : 'Dark mode'}>
            {isDarkMode ? (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                <circle cx="12" cy="12" r="4" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/>
                <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/>
              </svg>
            ) : (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
              </svg>
            )}
          </button>
        </div>
      </div>

      {/* ─── TAB BAR ─── */}
      <div className="pv-ig-tabbar">
        <button className={`pv-ig-tab${profileTab === 'history' ? ' pv-ig-tab--active' : ''}`} onClick={() => setProfileTab('history')} title="Trade History">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/>
            <rect x="14" y="14" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/>
          </svg>
        </button>
        <button className={`pv-ig-tab${profileTab === 'orders' ? ' pv-ig-tab--active' : ''}`} onClick={() => setProfileTab('orders')} title="Limit Orders">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2"/>
            <rect x="9" y="3" width="6" height="4" rx="1"/>
            <line x1="9" y1="12" x2="15" y2="12"/>
            <line x1="9" y1="16" x2="13" y2="16"/>
          </svg>
        </button>
        <button className={`pv-ig-tab${profileTab === 'wallet' ? ' pv-ig-tab--active' : ''}`} onClick={() => setProfileTab('wallet')} title="Wallet">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M20 12V8H6a2 2 0 01-2-2c0-1.1.9-2 2-2h12v4"/>
            <path d="M4 6v12a2 2 0 002 2h14v-4"/>
            <path d="M18 12a2 2 0 000 4h4v-4h-4z"/>
          </svg>
        </button>
        <button className={`pv-ig-tab${profileTab === 'tracked' ? ' pv-ig-tab--active' : ''}`} onClick={() => setProfileTab('tracked')} title="Tracked Wallets">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2"/>
            <circle cx="9" cy="7" r="4"/>
            <path d="M23 21v-2a4 4 0 00-3-3.87"/>
            <path d="M16 3.13a4 4 0 010 7.75"/>
          </svg>
        </button>
        <button className={`pv-ig-tab${profileTab === 'portfolio' ? ' pv-ig-tab--active' : ''}`} onClick={() => setProfileTab('portfolio')} title="Portfolio">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="18" y1="20" x2="18" y2="10"/>
            <line x1="12" y1="20" x2="12" y2="4"/>
            <line x1="6" y1="20" x2="6" y2="14"/>
            <path d="M2 20h20"/>
          </svg>
        </button>
      </div>

      {/* ─── CONTENT ─── */}
      <div className="pv-ig-content" ref={contentRef}>

        {/* ── HISTORY TAB ── */}
        {profileTab === 'history' && (
          <div className="pv-ig-history">
            {historyItems.length === 0 ? (
              positionsLoading ? (
                <div className="pct-grid">
                  {Array.from({ length: 6 }, (_, i) => <ProfileCoinTileSkeleton key={i} />)}
                </div>
              ) : (
                <div className="pv-ig-empty">
                  <p>No trade history yet</p>
                  <span>Every coin this wallet trades will appear here</span>
                </div>
              )
            ) : (
              <div className="pct-grid">
                {historyItems.map((item) => (
                  <ProfileCoinTile
                    key={item.key}
                    mint={item.tokenMint}
                    symbol={item.tokenSymbol}
                    image={coinBanners.get(item.tokenMint)?.banner || item.tokenImage || null}
                    pnlUsd={item.pnlUsd}
                    pnlLoading={item.pnlUsd === null && positionsLoading}
                    holding={item.holding}
                    badge={item.type}
                    sub={item.sub}
                    meta={shortAgo(item.timestamp)}
                    onClick={() => handleHistoryCardClick(item)}
                  />
                ))}
              </div>
            )}
          </div>
        )}

        {/* ── ORDERS TAB ── */}
        {profileTab === 'orders' && (
          <div className="pv-ig-orders">
            <CautionTapeBanner />
            <div className="orders-filter">
              <button className={`filter-btn ${statusFilter === 'active' ? 'active' : ''}`} onClick={() => setStatusFilter('active')}>Active</button>
              <button className={`filter-btn ${statusFilter === 'history' ? 'active' : ''}`} onClick={() => setStatusFilter('history')}>History</button>
            </div>

            {loadingOrders ? (
              <div className="orders-loading">
                <div className="loading-spinner"></div>
                <p>Loading orders...</p>
              </div>
            ) : ordersError ? (
              <div className="orders-error">
                <p>{ordersError}</p>
                <button onClick={fetchOrders} className="retry-btn">Retry</button>
              </div>
            ) : orders.length === 0 ? (
              <div className="orders-empty">
                <div className="empty-icon"></div>
                <p>No {statusFilter} orders</p>
                <span className="empty-hint">
                  {statusFilter === 'active' 
                    ? 'Create limit orders from any coin card' 
                    : 'Your order history will appear here'}
                </span>
              </div>
            ) : (
              <div className="orders-list">
                {orders.map((order) => {
                  // Safely extract order data with defaults and validation
                  const tokenSymbol = order.tokenSymbol || order.symbol || 'TOKEN';
                  const tokenName = order.tokenName || order.name || tokenSymbol;
                  const orderType = order.type || 'buy';
                  const status = order.status || 'active';
                  const triggerPrice = order.triggerPrice || 0;
                  const currentPrice = order.currentPrice || triggerPrice;
                  const amount = order.amount || 0;
                  
                  // Safe timestamp handling with improved validation
                  let createdAt = order.createdAt;
                  let expiresAt = order.expiresAt;
                  let expiresAtRaw = order.expiresAt; // Keep raw value for debugging
                  
                  // Validate createdAt
                  try {
                    if (!createdAt) {
                      console.warn('[Order] No createdAt provided, using current time');
                      createdAt = new Date().toISOString();
                    } else {
                      const testDate = new Date(createdAt);
                      if (isNaN(testDate.getTime())) {
                        console.warn('[Order] Invalid createdAt timestamp:', createdAt, 'using current time');
                        createdAt = new Date().toISOString();
                      } else {
                        // Valid date - ensure ISO format
                        createdAt = testDate.toISOString();
                      }
                    }
                  } catch (err) {
                    console.error('[Order] Error parsing createdAt:', err, 'raw value:', createdAt);
                    createdAt = new Date().toISOString();
                  }
                  
                  // Validate expiresAt with more lenient parsing
                  if (expiresAt) {
                    try {
                      // Handle different timestamp formats
                      let parsedDate;
                      
                      // Try parsing as-is (ISO string or timestamp)
                      parsedDate = new Date(expiresAt);
                      
                      // If that failed, try parsing as Unix timestamp (seconds)
                      if (isNaN(parsedDate.getTime()) && typeof expiresAt === 'number') {
                        parsedDate = new Date(expiresAt * 1000);
                      }
                      
                      // If still invalid, try parsing as Unix timestamp (milliseconds)
                      if (isNaN(parsedDate.getTime()) && typeof expiresAt === 'number') {
                        parsedDate = new Date(expiresAt);
                      }
                      
                      // Validate the parsed date
                      if (isNaN(parsedDate.getTime())) {
                        console.warn('[Order] Could not parse expiresAt:', expiresAtRaw, 'type:', typeof expiresAt);
                        // DON'T set to null - keep the raw value for debugging
                        expiresAt = expiresAtRaw;
                      } else {
                        // Valid date - normalize to ISO format
                        expiresAt = parsedDate.toISOString();
                        if (!import.meta.env.PROD) {
                          console.log('[Order] ✅ Parsed expiry:', expiresAtRaw, '→', expiresAt);
                        }
                      }
                    } catch (err) {
                      console.error('[Order] Error parsing expiresAt:', err, 'raw value:', expiresAtRaw);
                      // DON'T set to null - keep the raw value
                      expiresAt = expiresAtRaw;
                    }
                  }
                  
                  // Extract order ID and value EARLY (before any usage)
                  const orderId = order.orderId || order.id || 'unknown';
                  const estimatedValue = order.estimatedValue || 0;
                  
                  // Log if no expiry is set (now orderId is defined)
                  if (!expiresAt && !import.meta.env.PROD) {
                    console.log('[Order] No expiry set for order:', orderId);
                  }
                  
                  // Calculate percentage difference between current and trigger price
                  const priceDiffPercent = triggerPrice > 0 
                    ? ((currentPrice - triggerPrice) / triggerPrice * 100).toFixed(2)
                    : 0;
                  const isPriceAboveTrigger = currentPrice > triggerPrice;
                  
                  // Calculate time since order creation
                  const createdDate = new Date(createdAt);
                  const now = new Date();
                  const timeDiff = now - createdDate;
                  const hours = Math.floor(timeDiff / (1000 * 60 * 60));
                  const minutes = Math.floor((timeDiff % (1000 * 60 * 60)) / (1000 * 60));
                  const timeAgo = hours > 0 ? `${hours}h ${minutes}m ago` : `${minutes}m ago`;
                  
                  // Calculate expiration time if available with better error handling
                  let expiresAtDate = null;
                  let expiryParseError = false;
                  
                  if (expiresAt) {
                    try {
                      expiresAtDate = new Date(expiresAt);
                      
                      // Final validation check
                      if (isNaN(expiresAtDate.getTime())) {
                        console.warn('[Order] Expiry date is invalid after parsing:', expiresAt);
                        expiryParseError = true;
                        expiresAtDate = null;
                      } else {
                        // Sanity check: expiry should be in the future or recent past (not decades ago/ahead)
                        const yearsDiff = Math.abs(expiresAtDate.getFullYear() - now.getFullYear());
                        if (yearsDiff > 10) {
                          console.warn('[Order] Expiry date seems unrealistic:', expiresAtDate, '(years diff:', yearsDiff, ')');
                          expiryParseError = true;
                          expiresAtDate = null;
                        }
                      }
                    } catch (err) {
                      console.error('[Order] Exception parsing expiresAt for display:', err);
                      expiryParseError = true;
                      expiresAtDate = null;
                    }
                  }
                  
                  const isExpired = order.isExpired || isOrderExpired(order);
                  const timeUntilExpiry = expiresAtDate && expiresAtDate > now && !isExpired ? expiresAtDate - now : null;
                  const hoursUntilExpiry = timeUntilExpiry ? Math.floor(timeUntilExpiry / (1000 * 60 * 60)) : null;
                  const minutesUntilExpiry = timeUntilExpiry ? Math.floor((timeUntilExpiry % (1000 * 60 * 60)) / (1000 * 60)) : null;
                  
                  // Calculate days if expiry is far in the future
                  const daysUntilExpiry = timeUntilExpiry ? Math.floor(timeUntilExpiry / (1000 * 60 * 60 * 24)) : null;
                  
                  let expiryText = 'No expiry';
                  let expiryWarning = false;
                  
                  if (expiryParseError && expiresAtRaw) {
                    // Show that we received expiry data but couldn't parse it
                    expiryText = 'Invalid format';
                    expiryWarning = true;
                  } else if (isExpired) {
                    expiryText = 'EXPIRED';
                    expiryWarning = true;
                  } else if (daysUntilExpiry !== null && daysUntilExpiry > 0) {
                    // Show days for expiry > 24 hours
                    const remainingHours = hoursUntilExpiry % 24;
                    expiryText = remainingHours > 0 
                      ? `${daysUntilExpiry}d ${remainingHours}h` 
                      : `${daysUntilExpiry}d`;
                    // Warning if less than 1 day remaining
                    expiryWarning = daysUntilExpiry === 0;
                  } else if (hoursUntilExpiry !== null) {
                    // Show hours/minutes for expiry < 24 hours
                    expiryText = hoursUntilExpiry > 0 
                      ? `${hoursUntilExpiry}h ${minutesUntilExpiry}m` 
                      : `${minutesUntilExpiry}m`;
                    // Warning if less than 1 hour remaining
                    expiryWarning = hoursUntilExpiry === 0 && minutesUntilExpiry < 60;
                  } else if (expiresAt && !expiresAtDate) {
                    // We have expiry data but couldn't parse it
                    expiryText = 'Parse error';
                    expiryWarning = true;
                  }
                  // else: expiryText stays as 'No expiry' (genuinely no expiry set)

                  // ── History visual card (matches OrdersView style) ──────
                  if (status !== 'active') {
                    const histDexBanner = coinBanners.get(order.tokenMint);
                    const histBannerSrc = histDexBanner?.banner || order.tokenBannerImage || order.tokenImage || null;
                    const histTxLink = order.cancelTxSignature || order.createTxSignature || null;
                    return (
                      <div
                        key={orderId}
                        className={`order-card-visual order-hist-card order-hist-${status}`}
                      >
                        {histBannerSrc && (
                          <img
                            src={histBannerSrc}
                            alt=""
                            className="order-card-bg"
                            onError={(e) => { e.target.style.display = 'none'; }}
                          />
                        )}
                        <div className="order-card-bg-overlay" />

                        <div className="order-card-top-row">
                          <div className="order-card-left">
                            <img
                              src={order.tokenImage || ''}
                              alt={tokenSymbol}
                              className="order-card-coin-avatar"
                              style={{ display: order.tokenImage ? 'block' : 'none' }}
                              onError={(e) => {
                                e.target.style.display = 'none';
                                e.target.nextElementSibling.style.display = 'flex';
                              }}
                            />
                            <div
                              className="order-card-coin-avatar order-card-coin-avatar-placeholder"
                              style={{ display: order.tokenImage ? 'none' : 'flex' }}
                            >
                              {tokenSymbol.slice(0, 2)}
                            </div>
                            <div className="order-card-token-info">
                              <span className="order-card-symbol">{tokenSymbol}</span>
                              <span className="order-card-name">{tokenName}</span>
                            </div>
                          </div>
                          <div className="order-card-right">
                            <span className={`order-card-type-badge order-card-type-${orderType}`}>
                              {orderType === 'sell' ? '↑ SELL' : '↓ BUY'}
                            </span>
                            <span className={`order-hist-status-pill order-hist-status-${status}`}>
                              {status === 'executed' ? 'FILLED' : status.toUpperCase()}
                            </span>
                          </div>
                        </div>

                        {(() => {
                          const isExecuted = status === 'executed';
                          const { percent, usdAmount, costUsd, proceedsSol, costSol } = computeFillStats(order, transactions, solUsdPrice);
                          if (!Number.isFinite(percent)) return null;
                          return (
                            <div className="order-hist-fulfilled-banner">
                              <div className="order-hist-fulfilled-row">
                                <span className="order-hist-fulfilled-title">{isExecuted ? 'Fulfilled' : 'Your trades'}</span>
                                <span className={`order-hist-fulfilled-pct${percent >= 0 ? ' positive' : ' negative'}`}>
                                  {percent >= 0 ? '+' : ''}{percent.toFixed(1)}%
                                </span>
                              </div>
                              <div className="order-hist-fulfilled-flow">
                                <span>Bought ${costUsd.toFixed(2)} ({costSol.toFixed(4)} SOL)</span>
                                <span className="order-hist-fulfilled-arrow">→</span>
                                <span className="order-hist-fulfilled-usd">Sold ${usdAmount.toFixed(2)} ({proceedsSol.toFixed(4)} SOL)</span>
                              </div>
                            </div>
                          );
                        })()}

                        <div className="order-hist-price-section">
                          <div className="order-hist-divider" />
                          <div className="order-hist-row">
                            <span className="order-hist-label">{orderType === 'sell' ? 'SELL PRICE' : 'BUY PRICE'}</span>
                            <span className="order-hist-val order-hist-price">${formatPrice(triggerPrice)}</span>
                          </div>
                          {amount > 0 && (
                            <div className="order-hist-row">
                              <span className="order-hist-label">AMOUNT</span>
                              <span className="order-hist-val">{amount.toFixed(2)} {tokenSymbol}</span>
                            </div>
                          )}
                          {estimatedValue > 0 && (
                            <div className="order-hist-row">
                              <span className="order-hist-label">
                                {status === 'executed'
                                  ? (orderType === 'sell' ? 'RECEIVED' : 'SPENT')
                                  : (orderType === 'sell' ? 'TARGET PROCEEDS' : 'ORDER SIZE')}
                              </span>
                              <span className="order-hist-val">
                                {estimatedValue.toFixed(4)} SOL
                                <span className="order-hist-usd"> (${(estimatedValue * solUsdPrice).toFixed(2)})</span>
                              </span>
                            </div>
                          )}
                          <div className="order-hist-row">
                            <span className="order-hist-label">CREATED</span>
                            <span className="order-hist-val order-hist-date">{formatDate(createdAt)}</span>
                          </div>
                          {status === 'executed' && order.executedAt && (
                            <div className="order-hist-row">
                              <span className="order-hist-label">EXECUTED</span>
                              <span className="order-hist-val order-hist-date">{formatDate(order.executedAt)}</span>
                            </div>
                          )}
                          {histTxLink && (
                            <div className="order-hist-row">
                              <span className="order-hist-label">TX</span>
                              <a
                                href={`https://solscan.io/tx/${histTxLink}`}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="order-hist-tx-link"
                                onClick={(e) => e.stopPropagation()}
                              >
                                {histTxLink.slice(0, 6)}...{histTxLink.slice(-4)} ↗
                              </a>
                            </div>
                          )}
                        </div>

                        {isExpired && status !== 'cancelled' && status !== 'executed' && (
                          <div className="order-hist-recover" onClick={(e) => e.stopPropagation()}>
                            <span>Funds in escrow</span>
                            <button
                              className="order-hist-recover-btn"
                              onClick={() => handleCancelOrder(orderId)}
                              disabled={cancellingOrder === orderId}
                            >
                              {cancellingOrder === orderId ? 'Cancelling…' : 'Retrieve funds'}
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  }
                  // ── End history visual card ─────────────────────────────
                  
                  return (
                    <div key={orderId} className={`order-card ${status === 'active' ? 'active-order' : ''}`}>
                      {/* Order Header */}
                      <div className="order-header">
                        <div className="order-token">
                          <span className="token-symbol" title={tokenName}>{tokenSymbol}</span>
                          <span className={`order-type ${orderType}`}>
                            {orderType === 'buy' ? 'Buy' : 'Sell'}
                          </span>
                        </div>
                        <div className={`order-status ${status}`}>
                          {status}
                        </div>
                      </div>

                      {/* Detailed Active Order Info */}
                      {status === 'active' && (
                        <>
                          {/* EXPIRED ORDER WARNING - Show prominently if order is expired */}
                          {isExpired && (
                            <div className="expired-order-warning" style={{
                              background: 'linear-gradient(135deg, #ff6b6b 0%, #ee5a6f 100%)',
                              border: '2px solid #ff4757',
                              borderRadius: '12px',
                              padding: '16px',
                              marginBottom: '16px',
                              color: 'white',
                              boxShadow: '0 4px 15px rgba(255, 107, 107, 0.3)'
                            }}>
                              <div style={{ display: 'flex', alignItems: 'center', marginBottom: '12px' }}>
                                <strong style={{ fontSize: '16px' }}>ORDER EXPIRED - FUNDS LOCKED IN ESCROW</strong>
                              </div>
                              <p style={{ margin: '0 0 12px 0', fontSize: '14px', lineHeight: '1.4' }}>
                                This order expired on <strong>{formatDate(expiresAt)}</strong>. Your <strong>{estimatedValue > 0 ? `${estimatedValue.toFixed(4)} SOL` : 'funds'}</strong> are currently held in Jupiter's escrow program and will NOT be returned automatically.
                              </p>
                              <div style={{ 
                                background: 'rgba(0,0,0,0.2)', 
                                padding: '10px', 
                                borderRadius: '8px',
                                marginBottom: '12px',
                                fontSize: '13px',
                                fontFamily: 'monospace'
                              }}>
                                <div style={{ marginBottom: '6px' }}>
                                  <strong>Escrow Program:</strong>
                                  <br />
                                  <a 
                                    href="https://solscan.io/account/jupoNjAxXgZ4rjzxzPMP4oxduvQsQtZzyknqvzYNrNu"
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    style={{ color: '#0284c7', textDecoration: 'underline' }}
                                  >
                                    jupoNjAx...Nrnu ↗
                                  </a>
                                </div>
                                {orderId && orderId !== 'unknown' && (
                                  <div>
                                    <strong>Order Account:</strong>
                                    <br />
                                    <a 
                                      href={`https://solscan.io/account/${orderId}`}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      style={{ color: '#0284c7', textDecoration: 'underline' }}
                                    >
                                      {orderId.slice(0, 8)}...{orderId.slice(-6)} ↗
                                    </a>
                                  </div>
                                )}
                              </div>
                              <div style={{
                                marginTop: '12px',
                                padding: '12px',
                                background: 'rgba(0, 0, 0, 0.15)',
                                borderRadius: '8px',
                                fontSize: '13px'
                              }}>
                                <div style={{ fontWeight: '700', marginBottom: '8px' }}>
                                  TO RECOVER YOUR FUNDS:
                                </div>
                                <div style={{ marginBottom: '10px', lineHeight: '1.5' }}>
                                  <strong>Option 1:</strong> Click the "Cancel Order" button below
                                </div>
                                <div style={{ lineHeight: '1.5' }}>
                                  <strong>Option 2:</strong> Visit Jupiter's interface
                                  <div style={{ marginTop: '6px' }}>
                                    <a 
                                      href="https://jup.ag/limit"
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      style={{ 
                                        color: '#ffffff', 
                                        background: 'rgba(255, 255, 255, 0.2)',
                                        textDecoration: 'none',
                                        padding: '6px 12px',
                                        borderRadius: '6px',
                                        display: 'inline-flex',
                                        alignItems: 'center',
                                        gap: '6px',
                                        fontWeight: '600',
                                        fontSize: '12px',
                                        border: '1px solid rgba(255, 255, 255, 0.3)'
                                      }}
                                    >
                                      Open Jupiter Limit Orders ↗
                                    </a>
                                  </div>
                                </div>
                              </div>
                              <p style={{ margin: '12px 0 0 0', fontSize: '14px', fontWeight: '700', lineHeight: '1.4', textAlign: 'center' }}>
                                Your {estimatedValue > 0 ? `${estimatedValue.toFixed(4)} SOL` : 'funds'} won't be returned automatically - you must cancel manually!
                              </p>
                            </div>
                          )}

                          {/* ESCROW INFO BADGE - Show for all active orders */}
                          {!isExpired && (
                            <div className="escrow-info-badge" style={{
                              background: 'linear-gradient(135deg, rgba(66, 153, 225, 0.15) 0%, rgba(49, 130, 206, 0.15) 100%)',
                              border: '2px solid rgba(66, 153, 225, 0.3)',
                              borderRadius: '12px',
                              padding: '14px',
                              marginBottom: '16px',
                              display: 'flex',
                              alignItems: 'flex-start',
                              gap: '12px'
                            }}>
                              <div style={{ flex: 1 }}>
                                <div style={{ 
                                  fontSize: '14px', 
                                  fontWeight: '600', 
                                  marginBottom: '8px',
                                  color: 'var(--text-primary)'
                                }}>
                                  Funds Held in Jupiter Escrow
                                </div>
                                <div style={{ 
                                  fontSize: '13px', 
                                  lineHeight: '1.5',
                                  color: 'var(--text-secondary)',
                                  marginBottom: '8px'
                                }}>
                                  Your <strong>{estimatedValue > 0 ? `${estimatedValue.toFixed(4)} SOL` : 'funds'}</strong> are securely held in a Program Derived Address (PDA) until the order executes or you cancel it.
                                </div>
                                <div style={{
                                  display: 'flex',
                                  flexWrap: 'wrap',
                                  gap: '8px',
                                  fontSize: '12px'
                                }}>
                                  <a 
                                    href="https://solscan.io/account/jupoNjAxXgZ4rjzxzPMP4oxduvQsQtZzyknqvzYNrNu"
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    style={{ 
                                      color: '#0284c7', 
                                      textDecoration: 'none',
                                      padding: '4px 8px',
                                      background: 'rgba(2, 132, 199, 0.1)',
                                      borderRadius: '6px',
                                      fontWeight: '500'
                                    }}
                                  >
                                    View Escrow Program ↗
                                  </a>
                                  {orderId && orderId !== 'unknown' && (
                                    <a 
                                      href={`https://solscan.io/account/${orderId}`}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      style={{ 
                                        color: '#0284c7', 
                                        textDecoration: 'none',
                                        padding: '4px 8px',
                                        background: 'rgba(2, 132, 199, 0.1)',
                                        borderRadius: '6px',
                                        fontWeight: '500'
                                      }}
                                    >
                                      View Order Account ↗
                                    </a>
                                  )}
                                </div>
                                <div style={{
                                  marginTop: '10px',
                                  padding: '10px',
                                  background: 'var(--bg-tertiary)',
                                  borderRadius: '6px',
                                  fontSize: '12px',
                                  color: 'var(--text-primary)',
                                  lineHeight: '1.6'
                                }}>
                                  <div style={{ marginBottom: '6px' }}>
                                    <strong>Important:</strong> If this order expires, your funds will remain in escrow. You must manually cancel the order to retrieve them.
                                  </div>
                                  <div style={{ 
                                    display: 'flex', 
                                    gap: '8px', 
                                    alignItems: 'center',
                                    marginTop: '8px'
                                  }}>
                                    <span style={{ fontSize: '11px', color: 'var(--text-secondary)' }}>
                                      Cancel below or via
                                    </span>
                                    <a 
                                      href="https://jup.ag/limit"
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      style={{ 
                                        color: '#3182ce', 
                                        textDecoration: 'none',
                                        fontWeight: '600',
                                        fontSize: '11px',
                                        padding: '3px 8px',
                                        background: 'rgba(49, 130, 206, 0.1)',
                                        borderRadius: '4px',
                                        display: 'inline-flex',
                                        alignItems: 'center',
                                        gap: '4px'
                                      }}
                                    >
                                      Jupiter Interface ↗
                                    </a>
                                  </div>
                                </div>
                              </div>
                            </div>
                          )}
                          
                          {/* Price Progress Section */}
                          <div className="order-price-progress">
                            <div className="price-comparison">
                              <div className="price-box current-price">
                                <div className="price-label">Current Price</div>
                                <div className="price-amount" title={`Price in SOL per token${order.currentPriceSource ? `\nSource: ${order.currentPriceSource}` : ''}`}>
                                  {formatPrice(currentPrice)} SOL
                                </div>
                                {order.currentPriceSource && order.currentPriceSource !== 'fallback-trigger' && (
                                  <div style={{ 
                                    fontSize: '10px', 
                                    color: '#10b981', 
                                    marginTop: '2px',
                                    fontWeight: '600'
                                  }}>
                                    Live Price
                                  </div>
                                )}
                                {order.currentPriceSource === 'fallback-trigger' && (
                                  <div style={{ 
                                    fontSize: '10px', 
                                    color: '#f59e0b', 
                                    marginTop: '2px',
                                    fontWeight: '600'
                                  }} title="Price API unavailable - showing trigger price">
                                    Using Trigger
                                  </div>
                                )}
                              </div>
                              <div className="price-arrow">
                                {order.type === 'buy' ? (
                                  isPriceAboveTrigger ? '↓' : '↑'
                                ) : (
                                  isPriceAboveTrigger ? '↑' : '↓'
                                )}
                              </div>
                              <div className="price-box trigger-price">
                                <div className="price-label">Trigger Price</div>
                                <div className="price-amount" title="Price in SOL per token at which order will execute">
                                  {formatPrice(triggerPrice)} SOL
                                </div>
                              </div>
                            </div>
                            
                            {/* Percentage Difference Badge */}
                            <div className={`price-diff-badge ${
                              orderType === 'buy' 
                                ? (isPriceAboveTrigger ? 'away' : 'close') 
                                : (isPriceAboveTrigger ? 'close' : 'away')
                            }`}>
                              {Math.abs(priceDiffPercent)}% {
                                orderType === 'buy'
                                  ? (isPriceAboveTrigger ? 'above target' : 'below target')
                                  : (isPriceAboveTrigger ? 'above target' : 'below target')
                              }
                            </div>
                          </div>

                          {/* Order Details Grid */}
                          <div className="order-details-grid">
                            <div className="detail-card">
                              <div className="detail-content">
                                <div className="detail-label">Amount</div>
                                <div className="detail-value-large">
                                  {amount > 0 ? amount.toLocaleString(undefined, {
                                    minimumFractionDigits: 2,
                                    maximumFractionDigits: 6
                                  }) : '0.00'} {tokenSymbol}
                                </div>
                              </div>
                            </div>
                            
                            <div className="detail-card">
                              <div className="detail-content">
                                <div className="detail-label">Created</div>
                                <div className="detail-value-large">{timeAgo}</div>
                              </div>
                            </div>
                            
                            <div className="detail-card">
                              <div className="detail-content">
                                <div className="detail-label">Expires In</div>
                                <div className={`detail-value-large ${expiryWarning ? 'expiry-warning' : ''}`} style={{
                                  color: expiryWarning ? '#ff4757' : 'inherit',
                                  fontWeight: expiryWarning ? '700' : 'inherit'
                                }}>
                                  {expiryText}
                                </div>
                              </div>
                            </div>
                            
                            <div className="detail-card">
                              <div className="detail-content">
                                <div className="detail-label">Est. Value</div>
                                <div className="detail-value-large">
                                  {estimatedValue > 0 ? `${estimatedValue.toFixed(4)} SOL` : '0 SOL'}
                                </div>
                              </div>
                            </div>
                          </div>

                          {/* Additional Info */}
                          <div className="order-additional-info">
                            <div className="info-row">
                              <span className="info-text">Created on {formatDate(createdAt)}</span>
                            </div>
                            {orderId && orderId !== 'unknown' && (
                              <div className="info-row">
                                <span className="info-text">Order ID: {orderId.slice(0, 8)}...{orderId.slice(-6)}</span>
                              </div>
                            )}
                            {/* Transaction Signatures with Solscan Links */}
                            {order.createTxSignature && (
                              <div className="info-row">
                                <span className="info-text">
                                  Create TX:{' '}
                                  <a 
                                    href={`https://solscan.io/tx/${order.createTxSignature}`}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="tx-link"
                                    style={{ color: '#0284c7', textDecoration: 'underline' }}
                                  >
                                    {order.createTxSignature.slice(0, 8)}...{order.createTxSignature.slice(-6)} ↗
                                  </a>
                                </span>
                              </div>
                            )}
                            {order.updateTxSignature && (
                              <div className="info-row">
                                <span className="info-text">
                                  Update TX:{' '}
                                  <a 
                                    href={`https://solscan.io/tx/${order.updateTxSignature}`}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="tx-link"
                                    style={{ color: '#0284c7', textDecoration: 'underline' }}
                                  >
                                    {order.updateTxSignature.slice(0, 8)}...{order.updateTxSignature.slice(-6)} ↗
                                  </a>
                                </span>
                              </div>
                            )}
                          </div>

                          {/* Cancel Button */}
                          <div className="order-actions">
                            <button
                              className={`cancel-order-btn ${isExpired ? 'expired-urgent' : ''}`}
                              onClick={() => handleCancelOrder(orderId)}
                              disabled={cancellingOrder === orderId}
                              style={isExpired ? {
                                background: 'linear-gradient(135deg, #ff6b6b 0%, #ee5a6f 100%)',
                                color: 'white',
                                fontWeight: '700',
                                fontSize: '16px',
                                padding: '14px 24px',
                                boxShadow: '0 4px 15px rgba(255, 107, 107, 0.4)',
                                border: '2px solid #ff4757',
                                animation: 'pulse 2s infinite'
                              } : {}}
                            >
                              {cancellingOrder === orderId 
                                ? 'Cancelling...' 
                                : isExpired 
                                  ? 'CANCEL & RETRIEVE FUNDS' 
                                  : 'Cancel Order'}
                            </button>
                            
                            {/* Always show Jupiter link as backup option */}
                            <p style={{
                              margin: '8px 0 0 0',
                              fontSize: '12px',
                              color: 'var(--text-secondary)',
                              textAlign: 'center'
                            }}>
                              {isExpired ? (
                                <>
                                  Click to return your funds from escrow<br/>
                                  or{' '}
                                </>
                              ) : (
                                <>Having issues? Try{' '}</>
                              )}
                              <a
                                href={`https://jup.ag/limit/${publicKey?.toString() || ''}`}
                                target="_blank"
                                rel="noopener noreferrer"
                                style={{
                                  color: '#0284c7',
                                  textDecoration: 'underline',
                                  fontWeight: '600'
                                }}
                              >
                                {isExpired ? 'manage on Jupiter ↗' : 'canceling on Jupiter ↗'}
                              </a>
                            </p>
                          </div>
                        </>
                      )}

                      {/* Simplified History Order Info */}
                      {status !== 'active' && (
                        <div className="order-details">
                          {/* EXPIRED BADGE for history orders with action buttons */}
                          {isExpired && order.status !== 'cancelled' && order.status !== 'executed' && (
                            <div className="expired-badge-enhanced" style={{
                              background: 'linear-gradient(135deg, #ff6b6b 0%, #ff5252 100%)',
                              color: 'white',
                              padding: '14px',
                              borderRadius: '12px',
                              marginBottom: '12px',
                              fontSize: '13px',
                              fontWeight: '600',
                              border: '2px solid #ff5252',
                              boxShadow: '0 4px 12px rgba(255, 107, 107, 0.3)'
                            }}>
                              <div style={{ marginBottom: '10px', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px' }}>
                                <span>This order expired - Retrieve your funds now!</span>
                              </div>
                              <div style={{ fontSize: '11px', opacity: 0.9, marginBottom: '12px', lineHeight: '1.4' }}>
                                Your funds are held in Jupiter's escrow. You must cancel this order to get them back.
                              </div>
                              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', justifyContent: 'center' }}>
                                <button
                                  onClick={() => handleCancelOrder(orderId)}
                                  disabled={cancellingOrder === orderId}
                                  className="retrieve-funds-btn-primary"
                                  style={{
                                    background: 'white',
                                    color: '#ff6b6b',
                                    border: 'none',
                                    padding: '8px 16px',
                                    borderRadius: '8px',
                                    fontSize: '13px',
                                    fontWeight: '700',
                                    cursor: cancellingOrder === orderId ? 'not-allowed' : 'pointer',
                                    opacity: cancellingOrder === orderId ? 0.6 : 1,
                                    transition: 'all 0.2s ease',
                                    boxShadow: '0 2px 8px rgba(0,0,0,0.15)',
                                    flex: '1 1 auto',
                                    minWidth: '140px',
                                    maxWidth: '200px'
                                  }}
                                  onMouseEnter={(e) => {
                                    if (cancellingOrder !== orderId) {
                                      e.target.style.transform = 'translateY(-2px)';
                                      e.target.style.boxShadow = '0 4px 12px rgba(0,0,0,0.2)';
                                    }
                                  }}
                                  onMouseLeave={(e) => {
                                    e.target.style.transform = 'translateY(0)';
                                    e.target.style.boxShadow = '0 2px 8px rgba(0,0,0,0.15)';
                                  }}
                                >
                                  {cancellingOrder === orderId ? 'Cancelling...' : 'Cancel & Retrieve'}
                                </button>
                                <a
                                  href={`https://jup.ag/limit/${publicKey?.toString() || ''}`}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="retrieve-funds-btn-secondary"
                                  style={{
                                    background: 'rgba(255, 255, 255, 0.15)',
                                    color: 'white',
                                    border: '1px solid rgba(255, 255, 255, 0.4)',
                                    padding: '8px 16px',
                                    borderRadius: '8px',
                                    fontSize: '13px',
                                    fontWeight: '600',
                                    cursor: 'pointer',
                                    textDecoration: 'none',
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '4px',
                                    transition: 'all 0.2s ease',
                                    flex: '1 1 auto',
                                    minWidth: '140px',
                                    maxWidth: '200px',
                                    justifyContent: 'center'
                                  }}
                                  onMouseEnter={(e) => {
                                    e.target.style.background = 'rgba(255, 255, 255, 0.25)';
                                    e.target.style.borderColor = 'rgba(255, 255, 255, 0.6)';
                                  }}
                                  onMouseLeave={(e) => {
                                    e.target.style.background = 'rgba(255, 255, 255, 0.15)';
                                    e.target.style.borderColor = 'rgba(255, 255, 255, 0.4)';
                                  }}
                                >
                                  <span>Or use Jupiter</span>
                                  <span>↗</span>
                                </a>
                              </div>
                            </div>
                          )}
                          <div className="order-detail-row">
                            <span className="detail-label">Trigger Price:</span>
                            <span className="detail-value">${formatPrice(triggerPrice)}</span>
                          </div>
                          <div className="order-detail-row">
                            <span className="detail-label">Amount:</span>
                            <span className="detail-value">{amount.toFixed(2)} {tokenSymbol}</span>
                          </div>
                          <div className="order-detail-row">
                            <span className="detail-label">Created:</span>
                            <span className="detail-value">{formatDate(createdAt)}</span>
                          </div>
                          {status === 'executed' && order.executedAt && (
                            <div className="order-executed-info">
                              <span className="executed-label">✓ Executed:</span>
                              <span className="executed-date">{formatDate(order.executedAt)}</span>
                            </div>
                          )}
                          {status === 'cancelled' && order.cancelTxSignature && (
                            <div className="order-cancelled-info">
                              <span className="cancelled-label">✓ Cancelled:</span>
                              <a 
                                href={`https://solscan.io/tx/${order.cancelTxSignature}`}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="tx-link"
                                style={{ color: '#0284c7', textDecoration: 'underline', marginLeft: '8px' }}
                              >
                                View TX ↗
                              </a>
                            </div>
                          )}
                          {/* Transaction Signatures */}
                          <div className="order-tx-signatures" style={{ marginTop: '12px', fontSize: '0.85rem', color: 'var(--text-secondary)' }}>
                            {order.createTxSignature && (
                              <div style={{ marginBottom: '4px' }}>
                                <span style={{ fontWeight: 600 }}>Create:</span>{' '}
                                <a 
                                  href={`https://solscan.io/tx/${order.createTxSignature}`}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="tx-link"
                                  style={{ color: '#0284c7', textDecoration: 'underline' }}
                                >
                                  {order.createTxSignature.slice(0, 8)}...{order.createTxSignature.slice(-6)} ↗
                                </a>
                              </div>
                            )}
                            {order.executeTxSignature && (
                              <div style={{ marginBottom: '4px' }}>
                                <span style={{ fontWeight: 600 }}>Execute:</span>{' '}
                                <a 
                                  href={`https://solscan.io/tx/${order.executeTxSignature}`}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="tx-link"
                                  style={{ color: '#0284c7', textDecoration: 'underline' }}
                                >
                                  {order.executeTxSignature.slice(0, 8)}...{order.executeTxSignature.slice(-6)} ↗
                                </a>
                              </div>
                            )}
                            {order.cancelTxSignature && (
                              <div style={{ marginBottom: '4px' }}>
                                <span style={{ fontWeight: 600 }}>Cancel:</span>{' '}
                                <a 
                                  href={`https://solscan.io/tx/${order.cancelTxSignature}`}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="tx-link"
                                  style={{ color: '#0284c7', textDecoration: 'underline' }}
                                >
                                  {order.cancelTxSignature.slice(0, 8)}...{order.cancelTxSignature.slice(-6)} ↗
                                </a>
                              </div>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* ── WALLET TAB ── */}
        {profileTab === 'wallet' && (
          <div className="pv-ig-wallet">
            <div className="wallet-info-card">
              <div className="wallet-header">
                <h3>Wallet</h3>
              </div>
              <div className="wallet-details">
                <div className="wallet-address-row">
                  <span className="label">Address</span>
                  <div className="address-container">
                    <span className="address">{formatAddress(publicKey)}</span>
                    <button className="copy-btn" onClick={() => copyToClipboard(publicKey?.toString())} title="Copy full address">
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                        <rect x="9" y="9" width="13" height="13" rx="2" stroke="currentColor" strokeWidth="2"/>
                        <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" stroke="currentColor" strokeWidth="2"/>
                      </svg>
                    </button>
                  </div>
                </div>
                <div className="balance-row">
                  <span className="label">SOL Balance</span>
                  <div className="balance-container">
                    {isLoadingBalance ? (
                      <span className="loading">Loading...</span>
                    ) : balance !== null ? (
                      <span className="balance">{balance.toFixed(4)} SOL</span>
                    ) : (
                      <span className="error">Unable to load</span>
                    )}
                    <button className="refresh-btn" onClick={fetchBalance} disabled={isLoadingBalance} title="Refresh balance">
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                        <path d="M1 4v6h6M23 20v-6h-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                        <path d="M20.49 9A9 9 0 0 0 5.64 5.64L1 10m22 4l-4.64 4.36A9 9 0 0 1 3.51 15" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                      </svg>
                    </button>
                  </div>
                </div>
              </div>
            </div>
            <button className="disconnect-btn pv-ig-disconnect" onClick={disconnect}>Disconnect Wallet</button>
          </div>
        )}

        {/* ── TRACKED TAB ── */}
        {profileTab === 'tracked' && (
          <div className="pv-ig-tracked">
            <div className="pv-tracked-toggle">
              <button
                className={`pv-tracked-toggle-btn${trackedTab === 'wallets' ? ' pv-tracked-toggle-btn--active' : ''}`}
                onClick={() => setTrackedTab('wallets')}
              >
                Wallets ({trackedWallets.length})
              </button>
              <button
                className={`pv-tracked-toggle-btn${trackedTab === 'coins' ? ' pv-tracked-toggle-btn--active' : ''}`}
                onClick={() => setTrackedTab('coins')}
              >
                Coins ({trackedCoins.length})
              </button>
              <TrackedFilterBar
                compact
                type={trackedTab}
                value={trackedTab === 'wallets' ? walletTrackedSort : coinTrackedSort}
                onChange={trackedTab === 'wallets' ? setWalletTrackedSort : setCoinTrackedSort}
              />
            </div>

            {trackedTab === 'wallets' && (
              trackedWallets.length === 0 ? (
                <div className="pv-ig-empty">
                  <p>No tracked wallets</p>
                  <span>Click "Track" on any wallet to monitor it here</span>
                </div>
              ) : (
                <div className="pv-tracked-scroll">
                  {sortedTrackedWallets.map((wallet) => (
                    <div key={wallet.address} className="pv-tracked-row">
                      <WalletChip
                        address={wallet.address}
                        size={38}
                        onClick={() => window.dispatchEvent(new CustomEvent('moonfeed:open-wallet-profile', { detail: { address: wallet.address, displayName: resolveWalletDisplayName(wallet.address, wallet.label) } }))}
                      />
                      <div className="pv-tracked-row-meta">
                        <span className="pv-tracked-row-label">{resolveWalletDisplayName(wallet.address, wallet.label)}</span>
                        <span className="pv-tracked-row-date">Added {new Date(wallet.addedAt).toLocaleDateString()}</span>
                        {trackedFilters.walletStats.get(wallet.address) && (
                          <span className="pv-tracked-row-date">
                            {Number(trackedFilters.walletStats.get(wallet.address)?.winRate || 0).toFixed(0)}% wins
                            {' · '}
                            ${Number(trackedFilters.walletStats.get(wallet.address)?.realizedPnl || 0).toLocaleString(undefined, { maximumFractionDigits: 0 })} PnL
                          </span>
                        )}
                      </div>
                      <div className="pv-tracked-row-actions">
                        <button className="pv-tracked-row-btn" onClick={() => setSelectedWallet(wallet.address)} title="View analytics">
                          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                            <path d="M3 3v18h18" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                            <path d="m19 9-5 5-4-4-5 5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                          </svg>
                        </button>
                        <button className="pv-tracked-row-btn pv-tracked-row-btn--remove" onClick={() => untrackWallet(wallet.address)} title="Untrack wallet">✕</button>
                      </div>
                    </div>
                  ))}
                </div>
              )
            )}

            {trackedTab === 'coins' && (
              trackedCoins.length === 0 ? (
                <div className="pv-ig-empty">
                  <p>No tracked coins</p>
                  <span>Tap "Track" on any coin to save it here</span>
                </div>
              ) : (
                <div className="pv-tracked-scroll">
                  {sortedTrackedCoins.map((c) => (
                    <div key={c.mintAddress} className="pv-tracked-row">
                      {c.image ? (
                        <img src={c.image} alt={c.symbol} className="pv-tracked-coin-avatar" onError={(e) => { e.target.style.display = 'none'; }} />
                      ) : (
                        <div className="pv-tracked-coin-avatar pv-tracked-coin-avatar--ph">{(c.symbol || '?').slice(0, 2)}</div>
                      )}
                      <div className="pv-tracked-row-main">
                        <span className="pv-tracked-coin-symbol">{c.symbol || 'Unknown'}</span>
                        {c.name && <span className="pv-tracked-coin-name">{c.name}</span>}
                      </div>
                      <div className="pv-tracked-row-meta">
                        {Number(c.trackedAtPrice) > 0 && (
                          <span className="pv-tracked-row-label">Tracked at ${Number(c.trackedAtPrice) < 0.01 ? Number(c.trackedAtPrice).toFixed(8) : Number(c.trackedAtPrice).toFixed(4)}</span>
                        )}
                        {c.addedAt && <span className="pv-tracked-row-date">Added {new Date(c.addedAt).toLocaleDateString()}</span>}
                        {Number.isFinite(Number(c.marketCap)) && <span className="pv-tracked-row-date">MC ${Number(c.marketCap).toLocaleString(undefined, { notation: 'compact' })}</span>}
                        {Number.isFinite(Number(c.volume24h)) && <span className="pv-tracked-row-date">Vol ${Number(c.volume24h).toLocaleString(undefined, { notation: 'compact' })}</span>}
                      </div>
                    </div>
                  ))}
                </div>
              )
            )}
          </div>
        )}

        {/* ── PORTFOLIO TAB ── */}
        {profileTab === 'portfolio' && (
          <div className="pv-ig-portfolio">
            <div className="pv-ig-empty">
              <p>Your Portfolio</p>
              <span>Analyze your wallet's trading activity</span>
              <button className="pv-ig-portfolio-btn" onClick={() => setSelectedWallet(publicKey?.toString())}>
                Open Portfolio
              </button>
            </div>
          </div>
        )}

      </div>

      {selectedWallet && (
        <WalletPopup
          walletAddress={selectedWallet}
          onClose={() => setSelectedWallet(null)}
        />
      )}

      {/* ── COIN HISTORY DETAIL SHEET ── */}
      {historyDetailCoin && (() => {
        const coinTxs = transactions.filter(t => t.tokenMint === historyDetailCoin.tokenMint);
        const buys = coinTxs.filter(t => !t.type || t.type === 'buy');
        const sells = coinTxs.filter(t => t.type === 'sell');
        const totalInvested = buys.reduce((sum, t) => sum + (Number(t.inputAmount) || 0), 0);
        const totalTokensBought = buys.reduce((sum, t) => sum + (Number(t.outputAmount) || 0), 0);
        const avgEntryPrice = totalTokensBought > 0 ? totalInvested / totalTokensBought : 0;
        const totalSoldSOL = sells.reduce((sum, t) => sum + (Number(t.outputAmount) || 0), 0);

        const totalCostUsd = buys.reduce((sum, t) => {
          const usd = Number(t.pricePerTokenUsd) > 0 ? Number(t.pricePerTokenUsd) * (Number(t.outputAmount) || 0) : 0;
          return sum + usd;
        }, 0);
        const avgEntryPriceUsd = totalTokensBought > 0 && totalCostUsd > 0 ? totalCostUsd / totalTokensBought : null;

        const wins = historyCurrentPrice
          ? buys.filter(t => historyCurrentPrice > (Number(t.pricePerToken) || 0) && (Number(t.pricePerToken) || 0) > 0).length
          : 0;
        const losses = historyCurrentPrice
          ? buys.filter(t => (Number(t.pricePerToken) || 0) > 0 && historyCurrentPrice <= (Number(t.pricePerToken) || 0)).length
          : 0;
        const gradedBuys = wins + losses;
        const winRate = gradedBuys > 0 ? Math.round((wins / gradedBuys) * 100) : null;

        const currentValue = historyCurrentPrice && totalTokensBought > 0
          ? historyCurrentPrice * totalTokensBought
          : null;
        const unrealizedPnl = currentValue !== null ? currentValue - totalInvested : null;
        const pnlPercent = totalInvested > 0 && unrealizedPnl !== null
          ? ((unrealizedPnl / totalInvested) * 100).toFixed(1)
          : null;

        const fmtSol = (n) => {
          const num = Number(n) || 0;
          if (num === 0) return '0';
          if (num < 0.0001) return num.toExponential(2);
          if (num < 0.01) return num.toFixed(6);
          if (num < 1) return num.toFixed(4);
          return num.toFixed(3);
        };

        const firstBuyTime = buys[0]?.timestamp;
        const entryMarker = avgEntryPrice > 0 && firstBuyTime ? [{
          time: Math.floor(firstBuyTime / 1000),
          position: 'belowBar',
          color: '#26a69a',
          shape: 'arrowUp',
          text: `Bought at ${fmtSol(avgEntryPrice)} SOL`,
        }] : null;

        // Any tracked wallets' buys/sells of this coin, drawn as avatar bubbles.
        const walletTrades = getTradesForMint(historyDetailCoin.tokenMint);
        const tradeDots = walletTrades.length
          ? walletTrades.slice(-80).filter((t) => t.priceUsd > 0).map((t) => ({
              time: Math.floor(t.time / 1000),
              price: t.priceUsd,
              type: t.type,
              wallet: t.walletAddress,
              label: t.label,
            }))
          : null;

        return (
          <div className="chs-backdrop" onClick={() => { setHistoryDetailCoin(null); setHistoryDetailUseAdvancedChart(false); }}>
            <div className="chs-sheet" onClick={e => e.stopPropagation()}>
              <div className="chs-handle" />

              {/* Header */}
              <div className="chs-header">
                <div className="chs-coin-info">
                  {historyDetailCoin.tokenImage ? (
                    <img src={historyDetailCoin.tokenImage} alt={historyDetailCoin.tokenSymbol} className="chs-coin-img" onError={e => { e.target.style.display = 'none'; }} />
                  ) : (
                    <div className="chs-coin-img-ph">{(historyDetailCoin.tokenSymbol || '?').slice(0, 2).toUpperCase()}</div>
                  )}
                  <div>
                    <div className="chs-symbol">${historyDetailCoin.tokenSymbol || 'Unknown'}</div>
                    <div className="chs-name">{historyDetailCoin.tokenName || historyDetailCoin.tokenSymbol}</div>
                  </div>
                </div>
                <button className="chs-close-btn" onClick={() => { setHistoryDetailCoin(null); setHistoryDetailUseAdvancedChart(false); }}>✕</button>
              </div>

              {/* Interactive Price Chart with "Bought at" marker */}
              <div className="chs-chart-wrap">
                {historyDetailUseAdvancedChart ? (
                  <TwelveDataChart
                    coin={{ mintAddress: historyDetailCoin.tokenMint, symbol: historyDetailCoin.tokenSymbol }}
                    isActive={true}
                    isExpanded={true}
                  />
                ) : (
                  <NativeChart
                    coin={{ mintAddress: historyDetailCoin.tokenMint, symbol: historyDetailCoin.tokenSymbol }}
                    isActive={true}
                    isExpanded={true}
                    markers={entryMarker}
                    entryPrice={avgEntryPriceUsd}
                    tradeDots={tradeDots}
                    onToggleAdvancedChart={() => setHistoryDetailUseAdvancedChart(true)}
                  />
                )}
              </div>

              {/* Win / Loss Ratio */}
              <div className="chs-section">
                <div className="chs-section-title">Win / Loss Ratio</div>
                {gradedBuys > 0 ? (
                  <>
                    <div className="chs-wl-bar-wrap">
                      <div className="chs-wl-bar-fill" style={{ width: `${winRate}%` }} />
                    </div>
                    <div className="chs-wl-counts">
                      <span className="chs-win-label">{wins} Win{wins !== 1 ? 's' : ''}</span>
                      <span className="chs-wl-rate">{winRate}% Win Rate</span>
                      <span className="chs-loss-label">{losses} Loss{losses !== 1 ? 'es' : ''}</span>
                    </div>
                  </>
                ) : (
                  <div className="chs-wl-pending">
                    {historyPriceLoading ? 'Fetching current price...' : 'Price unavailable — win/loss ratio pending'}
                  </div>
                )}
              </div>

              {/* Stats Grid */}
              <div className="chs-stats-grid">
                <div className="chs-stat-card">
                  <div className="chs-stat-label">Total Buys</div>
                  <div className="chs-stat-value">{buys.length}</div>
                </div>
                <div className="chs-stat-card">
                  <div className="chs-stat-label">Total Sells</div>
                  <div className="chs-stat-value">{sells.length}</div>
                </div>
                <div className="chs-stat-card">
                  <div className="chs-stat-label">Total Invested</div>
                  <div className="chs-stat-value">{fmtSol(totalInvested)} SOL</div>
                </div>
                {totalSoldSOL > 0 && (
                  <div className="chs-stat-card">
                    <div className="chs-stat-label">Total Sold</div>
                    <div className="chs-stat-value">{fmtSol(totalSoldSOL)} SOL</div>
                  </div>
                )}
              </div>

              {/* Price Comparison */}
              <div className="chs-section">
                <div className="chs-section-title">Price Info</div>
                {avgEntryPrice > 0 && (
                  <div className="chs-price-row">
                    <span className="chs-price-label">Avg Entry Price</span>
                    <span className="chs-price-value">{fmtSol(avgEntryPrice)} SOL</span>
                  </div>
                )}
                <div className="chs-price-row">
                  <span className="chs-price-label">Current Price</span>
                  <span className="chs-price-value">
                    {historyPriceLoading ? '…' : historyCurrentPrice ? `${fmtSol(historyCurrentPrice)} SOL` : 'N/A'}
                  </span>
                </div>
                {pnlPercent !== null && (
                  <div className="chs-price-row">
                    <span className="chs-price-label">Unrealized P&L</span>
                    <span className={`chs-price-value ${unrealizedPnl >= 0 ? 'chs-positive' : 'chs-negative'}`}>
                      {unrealizedPnl >= 0 ? '+' : ''}{fmtSol(unrealizedPnl)} SOL ({pnlPercent}%)
                    </span>
                  </div>
                )}
              </div>

              {/* Action Buttons: Cash Out & Limit Order & Buy More */}
              {onTradeClick && (
                <div className="chs-actions">
                  <button
                    className="chs-action-btn chs-cashout-btn"
                    onClick={() => {
                      setHistoryDetailCoin(null);
                      onTradeClick({
                        mintAddress: historyDetailCoin.tokenMint,
                        symbol: historyDetailCoin.tokenSymbol,
                        name: historyDetailCoin.tokenName,
                        image: historyDetailCoin.tokenImage,
                      }, { tab: 'swap' });
                    }}
                  >
                    Cash Out
                  </button>

                  <button
                    className="chs-action-btn chs-limit-btn"
                    onClick={() => {
                      setHistoryDetailCoin(null);
                      onTradeClick({
                        mintAddress: historyDetailCoin.tokenMint,
                        symbol: historyDetailCoin.tokenSymbol,
                        name: historyDetailCoin.tokenName,
                        image: historyDetailCoin.tokenImage,
                      }, { tab: 'limit' });
                    }}
                  >
                    Limit Order
                  </button>

                  <button
                    className="chs-action-btn chs-buy-btn"
                    onClick={() => {
                      setHistoryDetailCoin(null);
                      onTradeClick({
                        mintAddress: historyDetailCoin.tokenMint,
                        symbol: historyDetailCoin.tokenSymbol,
                        name: historyDetailCoin.tokenName,
                        image: historyDetailCoin.tokenImage,
                      });
                    }}
                  >
                    Buy More
                  </button>
                </div>
              )}
            </div>
          </div>
        );
      })()}
    </div>
  );
};

export default ProfileView;
