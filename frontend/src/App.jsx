import React, { useState, useEffect, useRef, useCallback, useMemo, lazy, Suspense } from 'react'
import './App.css'
import { useWallet } from '@jup-ag/wallet-adapter'
import { getFullApiUrl } from './config/api'
import ModernTokenScroller from './components/ModernTokenScroller'
import TrackedView from './components/TrackedView'
import BottomNavBar from './components/BottomNavBar'
import XTrackerPanel from './components/XTrackerPanel'
import FeedSelector, { FEED_ORDER, CONTINUOUS_FEED_ORDER, BASE_FEEDS } from './components/FeedSelector'
import FeedSwipeContainer from './components/FeedSwipeContainer'
import FeedFilterStrip from './components/FeedFilterStrip'
import ErrorBoundary from './components/ErrorBoundary'
import OverlayCrashFallback from './components/OverlayCrashFallback'
import { WalletProvider } from './contexts/WalletContext'
import { TrackedWalletsProvider } from './contexts/TrackedWalletsContext'
import { TrackedTradesProvider } from './contexts/TrackedTradesContext'
import { DarkModeProvider } from './contexts/DarkModeContext'
import { CopyTradeProvider } from './contexts/CopyTradeContext'
import { AlertsProvider } from './contexts/AlertsContext'
import CopyTradeToast from './components/CopyTradeToast'
import ReferralTracker from './utils/ReferralTracker'
import { initRemotePush } from './utils/pushNotifications'
import { maybeEnableNotifications } from './utils/notificationOptIn'
import MobileOptimizer from './utils/mobileOptimizer'
import { initializePerformanceMonitoring } from './utils/mobileOptimizations'
import { initAnalytics, setAnalyticsWallet, track, coinProps } from './utils/analytics'
import { refreshTasteProfile } from './utils/feedPersonalization'
import { storeTransaction } from './utils/transactionStorage'
import { fetchTokenDecimals } from './utils/triggerOrders'
import { getSolUsdPrice } from './utils/orderFillTracking'
import useOrderFillNotifications from './hooks/useOrderFillNotifications'
import useHoldingsCrashNotifications from './hooks/useHoldingsCrashNotifications'
import useTrackedGainNotifications from './hooks/useTrackedGainNotifications'
import useTrenchesGainNotifications from './hooks/useTrenchesGainNotifications'
import useInstantAutoExecutor from './hooks/useInstantAutoExecutor'
import { useActiveAccount } from './hooks/useWalletView'
import useSwipeBack from './hooks/useSwipeBack'
import { hasUnreadXNews, markXNewsRead, unreadXTweetCount, markXTweetsRead } from './utils/xNewsAlerts'

// Lazy load heavy components that aren't needed immediately
const WalletDebug = lazy(() => import('./components/WalletDebug'))
const CoinSearchModal = lazy(() => import('./components/CoinSearchModal'))
const CoinListModal = lazy(() => import('./components/CoinListModal'))
const ProfileView = lazy(() => import('./components/ProfileView'))
const OrdersView = lazy(() => import('./components/OrdersView'))
const JupiterTradeModal = lazy(() => import('./components/JupiterTradeModal'))
const InstantTradeBar = lazy(() => import('./components/InstantTradeBar'));
const AdvancedFilter = lazy(() => import('./components/AdvancedFilter'))
const WalletProfileView = lazy(() => import('./components/WalletProfileView'))
const PositionDetailView = lazy(() => import('./components/PositionDetailView'))

// CommentsSection now integrated into CoinCard's TikTok action bar

// In the extension build VITE_IS_EXTENSION is injected as 'true' by vite.extension.config.js
const IS_EXTENSION = import.meta.env.VITE_IS_EXTENSION === 'true';
const openFullSite = (path = '') => window.open(`https://moonfeed.app${path}`, '_blank');

// Per-account cache so switching wallets never shows the previous account's coins.
const favoritesCacheKey = (address) => `moonfeed_tracked_coins_${address}`;

// Remember which feed the user was browsing so reopening the app returns them there.
const LAST_FEED_KEY = 'moonfeed_last_feed';
const FEED_POS_KEY = 'moonfeed_feed_pos';
const FEED_LABELS = Object.fromEntries(BASE_FEEDS.map((feed) => [feed.id, feed.label]));
const KNOWN_FEEDS = ['mixed', 'dextrending', 'whalefeed', 'graduating', 'trenches', 'new', 'followwallets', 'followcoins'];
const getInitialFilters = () => {
  try {
    const saved = localStorage.getItem(LAST_FEED_KEY);
    if (saved && KNOWN_FEEDS.includes(saved)) return { type: saved };
  } catch (_) {}
  return { type: 'mixed' }; // Moonfeed (id: mixed) — ranked rising coins — is the default
};

// If the page silently reloads while a coin-detail view is open (WKWebView
// memory-pressure crash on iOS reloads the page with no warning), restore the
// exact coin the user was looking at instead of dumping them back on the feed.
const LAST_COIN_DETAIL_KEY = 'moonfeed_coin_detail';
const COIN_DETAIL_RESTORE_MAX_AGE = 24 * 60 * 60 * 1000;
const snapshotCoinForRestore = (coin) => ({
  mintAddress: coin.mintAddress || coin.address,
  address: coin.address || coin.mintAddress,
  symbol: coin.symbol,
  name: coin.name,
  image: coin.image || coin.logo || coin.profileImage,
  banner: coin.banner,
  pairAddress: coin.pairAddress,
  price_usd: coin.price_usd || coin.priceUsd,
  trackedAtPrice: coin.trackedAtPrice,
});
const getInitialCoinDetail = () => {
  try {
    const saved = JSON.parse(localStorage.getItem(LAST_COIN_DETAIL_KEY));
    if (
      saved?.coin?.mintAddress &&
      Date.now() - (saved.ts || 0) < COIN_DETAIL_RESTORE_MAX_AGE
    ) return saved;
  } catch (_) {}
  return null;
};

// Navigation history — every drill-in (coin detail, wallet profile, position
// detail) pushes the screen it left so the top-left back button retraces the
// user's exact path, one step at a time, all the way to the home screen.
// Persisted so a silent reload reopens the same page with back intact.
const NAV_STATE_KEY = 'moonfeed_nav_state';
const NAV_STACK_MAX = 40;
const getInitialNavState = () => {
  try {
    const saved = JSON.parse(localStorage.getItem(NAV_STATE_KEY));
    if (saved && Date.now() - (saved.ts || 0) < COIN_DETAIL_RESTORE_MAX_AGE) {
      return {
        walletProfile: saved.walletProfile || null,
        positionDetail: saved.positionDetail || null,
        stack: Array.isArray(saved.stack) ? saved.stack : [],
      };
    }
  } catch (_) {}
  return null;
};

function App() {
  // Build timestamp - only log once on initial load
  if (!window.__MOONFEED_LOGGED__) {
    console.log('%cMoonfeed Mobile Fix v2.3: ' + '2025-10-11-mobile-tab-click-fix', 'background: #00ff88; color: black; padding:4px; font-weight: bold;');
    console.log('%c✅ Mobile Tab Fix: Taps on active tab now show modal (not switch tabs)', 'color: #00ff88; font-weight: bold;');
    console.log('%c🔥 React Hooks: All hooks before conditional returns (Rules of Hooks)', 'color: #ff4444;');
    console.log('%c🎨 Dark Theme: DexScreener chart backgrounds match embed theme', 'color: #a855f7;');
    console.log('%c📊 Memory: ~865MB → ~65MB | Charts: On-demand (~8-10MB each)', 'color: #00d4ff;');
    window.__MOONFEED_LOGGED__ = true;
  }


  const [restoredCoinDetail] = useState(getInitialCoinDetail); // read once per page load
  const [activeTab, setActiveTab] = useState(restoredCoinDetail ? 'coin-detail' : 'home');
  const [favorites, setFavorites] = useState([]);
  const { publicKey, connected } = useWallet();
  const walletAddress = publicKey?.toString() || null;
  // Account identity for tracking/follow features — the ⚡ trading wallet counts
  // as a signed-in Moonfeed account (when selected in the wallet switcher, or
  // automatically whenever no main wallet is connected).
  const { address: accountAddress, connected: accountConnected } = useActiveAccount();
  useOrderFillNotifications(); // background: notifies when a limit order fills
  useHoldingsCrashNotifications(); // background: notifies when a held coin starts crashing
  useTrackedGainNotifications(favorites); // background: notifies when a tracked coin is up +10%
  useTrenchesGainNotifications(); // background: notifies when a fresh Trenches coin is surging fast
  useInstantAutoExecutor(); // background: auto-executes the trading wallet's TP/SL triggers while the app is open
  const [tradesBadgeCount, setTradesBadgeCount] = useState(0); // Trades nav badge for auto-executed orders
  const [xTrackerOpen, setXTrackerOpen] = useState(false);
  const xTrackerOpenRef = useRef(false);
  xTrackerOpenRef.current = xTrackerOpen;
  const [xNewsUnread, setXNewsUnread] = useState(false);
  const [xTweetUnread, setXTweetUnread] = useState(0);
  const xTrendsRef = useRef([]);
  const xTweetsRef = useRef([]);
  const pendingXAlertRef = useRef(null);
  useEffect(() => {
    let cancelled = false;
    const checkXNews = async () => {
      try {
        const response = await fetch(getFullApiUrl('/api/x-trends'));
        if (!response.ok) return;
        const data = await response.json();
        if (cancelled) return;
        xTrendsRef.current = data?.trends || [];
        if (xTrackerOpenRef.current) markXNewsRead(xTrendsRef.current);
        setXNewsUnread(hasUnreadXNews(xTrendsRef.current) || Boolean(pendingXAlertRef.current));
      } catch { /* retry on the next interval */ }
    };
    const checkXTweets = async () => {
      try {
        const response = await fetch(getFullApiUrl('/api/x-feed?limit=120'));
        if (!response.ok) return;
        const data = await response.json();
        if (cancelled) return;
        xTweetsRef.current = data?.tweets || [];
        if (xTrackerOpenRef.current) markXTweetsRead(xTweetsRef.current);
        setXTweetUnread(unreadXTweetCount(xTweetsRef.current));
      } catch { /* retry on the next interval */ }
    };
    const onXNews = (event) => {
      if (xTrackerOpenRef.current) {
        if (event.detail?.alertKey) markXNewsRead([{ alertWorthy: true, alertKey: event.detail.alertKey }]);
        checkXNews();
        return;
      }
      if (event.detail?.alertKey) pendingXAlertRef.current = event.detail.alertKey;
      setXNewsUnread(true);
      checkXNews();
    };
    checkXNews();
    checkXTweets();
    const timer = setInterval(() => { checkXNews(); checkXTweets(); }, 2 * 60 * 1000);
    window.addEventListener('moonfeed:x-news-updated', onXNews);
    return () => {
      cancelled = true;
      clearInterval(timer);
      window.removeEventListener('moonfeed:x-news-updated', onXNews);
    };
  }, []);
  const openXTrackerFromNav = () => {
    markXNewsRead(xTrendsRef.current);
    markXTweetsRead(xTweetsRef.current);
    if (pendingXAlertRef.current) markXNewsRead([{ alertWorthy: true, alertKey: pendingXAlertRef.current }]);
    pendingXAlertRef.current = null;
    setXNewsUnread(false);
    setXTweetUnread(0);
    setXTrackerOpen(true);
  };
  useEffect(() => {
    const onAutoTrade = () => setTradesBadgeCount((c) => c + 1);
    window.addEventListener('moonfeed:auto-trade-executed', onAutoTrade);
    return () => window.removeEventListener('moonfeed:auto-trade-executed', onAutoTrade);
  }, []);
  const favoritesSyncedWalletRef = useRef(null); // account address we've already pulled synced favorites for
  const skipNextFavoritesSaveRef = useRef(false); // true right after loading remote data, to avoid an immediate re-save
  const favoritesHydratedRef = useRef(false); // blocks saving until the first remote read settles
  const pendingFavoritesSaveTimerRef = useRef(null); // debounce timer for the backend save, flushable on backgrounding
  const latestFavoritesSaveRef = useRef({ walletAddress: null, favorites: [] }); // always up to date for the flush handler
  const [searchModalOpen, setSearchModalOpen] = useState(false);
  const [filters, setFilters] = useState(getInitialFilters); // Restores the last feed the user was on
  const filtersRef = useRef(filters);
  filtersRef.current = filters;
  const [feedToast, setFeedToast] = useState(null); // Feed name flashed after a swipe switch
  const [feedDrop, setFeedDrop] = useState(null); // 'out' | 'in' while a strip-confirmed feed switch animates
  const feedDropTimersRef = useRef([]);
  const lastAutoFeedTypeRef = useRef(filters.type); // last feed shown on the home scroller, via switch or auto-scroll
  const [feedJumpTarget, setFeedJumpTarget] = useState(null); // Jump home feed to a coin picked from the feed browser
  const [advancedFilters, setAdvancedFilters] = useState(null); // For advanced filtering
  const [isAdvancedFilterActive, setIsAdvancedFilterActive] = useState(false);
  const [advancedFilterModalOpen, setAdvancedFilterModalOpen] = useState(false); // Control modal open/close
  const [selectedCoin, setSelectedCoin] = useState(restoredCoinDetail?.coin || null); // For full coin view
  const [currentViewedCoin, setCurrentViewedCoin] = useState(restoredCoinDetail?.coin || null); // For current viewing
  const [visibleCoins, setVisibleCoins] = useState([]); // Track currently visible coins
  const [tradeModalOpen, setTradeModalOpen] = useState(false); // Jupiter trade modal
  const [coinToTrade, setCoinToTrade] = useState(null); // Coin selected for trading
  const [tradeModalOptions, setTradeModalOptions] = useState({}); // Extra options (initialTab, initialSolAmount)
  const [coinListModalOpen, setCoinListModalOpen] = useState(false); // Coin list modal
  const [coinListModalFilter, setCoinListModalFilter] = useState(null); // Filter type for coin list modal
  const [currentCoinIndex, setCurrentCoinIndex] = useState(0); // Current coin index in scroller
  const [totalCoinsInList, setTotalCoinsInList] = useState(0); // Total coins in current list
  const [previousTab, setPreviousTab] = useState(restoredCoinDetail?.previousTab || 'home'); // Tab to go back to from coin-detail
  const [restoredNav] = useState(getInitialNavState); // read once per page load
  const [walletProfile, setWalletProfile] = useState(restoredNav?.walletProfile || null); // Wallet profile overlay state: { address, displayName? }
  const [positionDetail, setPositionDetail] = useState(restoredNav?.positionDetail || null); // { wallet, mint } to show a single position's entry/exit detail
  const navStackRef = useRef(restoredNav?.stack || []); // saved list of screens the user drilled through
  const navStateRef = useRef(null); // always-current snapshot of the visible screen
  navStateRef.current = { activeTab, selectedCoin, previousTab, walletProfile, positionDetail };
  const lastViewedMintRef = useRef(null); // dedupes repeated coin_view analytics for the same card

  // Initialize referral tracking, mobile optimizer, and performance monitoring on app load
  useEffect(() => {
    try {
      ReferralTracker.initialize();
      initAnalytics();
      initializePerformanceMonitoring();
      if (MobileOptimizer.isMobile) {
        console.log('📱 Mobile mode active - aggressive optimizations enabled');
        console.log('💾 Memory:', MobileOptimizer.getMemoryStats());
        console.log('🔍 Performance monitoring initialized');
      }
    } catch (err) {
      console.debug('Initialization error:', err?.message);
    }
  }, []);

  // Stamp first-touch referral attribution onto the account at wallet connect
  useEffect(() => {
    if (!connected || !walletAddress) return;
    ReferralTracker.stampReferralOnAccount(walletAddress);
  }, [connected, walletAddress]);

  // Attribute analytics to the account once a wallet is connected
  useEffect(() => {
    setAnalyticsWallet(connected ? walletAddress : null);
    refreshTasteProfile({ force: true }); // recommendations follow the account
  }, [connected, walletAddress]);

  // Which screen the user is on
  useEffect(() => {
    track('tab_view', { label: activeTab });
  }, [activeTab]);

  // Register the device for remote (closed-app) push and associate it with the
  // ACTIVE account (main wallet OR the ⚡ trading wallet) — the same identity the
  // tracked coins/wallets/soft orders sync under, so the server monitors can find
  // this device. PASSIVE: only registers when the OS permission was already
  // granted — the prompt only ever appears after an explicit user action.
  useEffect(() => {
    initRemotePush(accountConnected ? accountAddress : null).catch((err) => {
      console.debug('[push] init failed:', err?.message);
    });
  }, [accountConnected, accountAddress]);

  // Listen for favorites changes from TokenScroller
  const handleFavoritesChange = (newFavs) => {
    // Stamp the price at the moment tracking starts so the UI can show performance since then.
    setFavorites(newFavs.map(c => (
      Number(c.trackedAtPrice) > 0
        ? c
        : { ...c, trackedAtPrice: Number(c.price_usd) || Number(c.priceUsd) || Number(c.price) || 0 }
    )));

    // A fresh "track coin" tap is an explicit ask for alerts — the right moment
    // to offer the OS notification prompt (never at app launch).
    const prevMints = new Set(favorites.map(c => c.mintAddress || c.address));
    const added = newFavs.filter(c => !prevMints.has(c.mintAddress || c.address));
    added.forEach(c => track('coin_tracked', coinProps(c, { feed: filtersRef.current?.type })));
    if (added.length) {
      maybeEnableNotifications(accountAddress).catch(() => {});
    }
  };

  // Coin tracking belongs to the active account (connected wallet OR the ⚡
  // trading wallet). Clear legacy guest records so a signed-out user can never
  // see or manage a tracked coin.
  useEffect(() => {
    if (!accountConnected || !accountAddress) {
      setFavorites([]);
      localStorage.removeItem('favorites');
    }
  }, [accountConnected, accountAddress]);

  // When a wallet signs in, pull this account's synced tracked-coins (favorites) list
  // from the backend so tracked coins follow the user across devices.
  useEffect(() => {
    if (!accountConnected || !accountAddress) {
      favoritesSyncedWalletRef.current = null;
      favoritesHydratedRef.current = false;
      return;
    }
    if (favoritesSyncedWalletRef.current === accountAddress) return;
    favoritesSyncedWalletRef.current = accountAddress;
    favoritesHydratedRef.current = false;

    // Show the cached list immediately; the remote read reconciles it.
    let cached = [];
    try {
      cached = JSON.parse(localStorage.getItem(favoritesCacheKey(accountAddress)) || '[]');
    } catch (_) { /* ignore corrupt cache */ }
    if (Array.isArray(cached) && cached.length) {
      skipNextFavoritesSaveRef.current = true;
      setFavorites(cached);
    }

    fetch(getFullApiUrl(`/api/users/${accountAddress}/tracked-coins`))
      .then(res => (res.ok ? res.json() : null))
      .then(data => {
        const remote = Array.isArray(data?.trackedCoins) ? data.trackedCoins : [];
        // An empty account must not wipe a device that still holds the list.
        if (remote.length) {
          skipNextFavoritesSaveRef.current = true;
          setFavorites(remote);
        }
        console.log(`☁️ Synced ${remote.length} tracked coins from account`);
      })
      .catch(err => console.warn('Could not load tracked coins from account:', err.message))
      .finally(() => { favoritesHydratedRef.current = true; });
  }, [accountConnected, accountAddress]);

  const toMinimalTrackedCoins = (favs) => favs.slice(0, 500).map(c => ({
    mintAddress: c.mintAddress || c.address,
    symbol: c.symbol || '',
    name: c.name || '',
    image: c.image || c.logo || c.profileImage || '',
    addedAt: c.addedAt || Date.now(),
    trackedAtPrice: Number(c.trackedAtPrice) || Number(c.price_usd) || Number(c.priceUsd) || 0,
  }));

  // Cache the active account's list for an instant reload before the remote read lands.
  // Minimal fields only — the raw favorites objects carry rich coin data (banner,
  // description, rugcheck, etc.) that can blow past the WebView's localStorage quota
  // as the tracked list grows, crashing the app on next launch.
  useEffect(() => {
    if (!accountConnected || !accountAddress) return;
    try {
      localStorage.setItem(favoritesCacheKey(accountAddress), JSON.stringify(toMinimalTrackedCoins(favorites)));
    } catch (err) {
      console.warn('Could not cache tracked coins locally:', err?.message);
    }
  }, [favorites, accountConnected, accountAddress]);

  // Keep the latest values available to the background-flush handler below.
  useEffect(() => {
    latestFavoritesSaveRef.current = { walletAddress: accountAddress, favorites };
  }, [accountAddress, favorites]);

  const saveTrackedCoinsNow = (addr, favs) => {
    fetch(getFullApiUrl(`/api/users/${addr}/tracked-coins`), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trackedCoins: toMinimalTrackedCoins(favs) }),
      keepalive: true, // lets the request finish even if the tab/app is closing
    }).catch(err => console.warn('Could not save tracked coins to account:', err.message));
  };

  // Save tracked coins to the signed-in account (minimal fields — full coin data
  // is re-enriched from the feed when displayed) whenever they change.
  useEffect(() => {
    if (!accountConnected || !accountAddress) return;
    // Saving before the remote read lands would push an empty list over real data.
    if (!favoritesHydratedRef.current) return;
    if (skipNextFavoritesSaveRef.current) {
      skipNextFavoritesSaveRef.current = false;
      return;
    }
    pendingFavoritesSaveTimerRef.current = setTimeout(() => {
      pendingFavoritesSaveTimerRef.current = null;
      saveTrackedCoinsNow(accountAddress, favorites);
    }, 800);
    return () => {
      clearTimeout(pendingFavoritesSaveTimerRef.current);
      pendingFavoritesSaveTimerRef.current = null;
    };
  }, [favorites, accountConnected, accountAddress]);

  // A debounced save can be silently lost if the app is backgrounded/closed before
  // the timer fires (e.g. tracking a coin then immediately switching apps) — flush
  // any pending save the instant the app is hidden so nothing gets dropped.
  useEffect(() => {
    const flush = () => {
      if (!pendingFavoritesSaveTimerRef.current) return;
      clearTimeout(pendingFavoritesSaveTimerRef.current);
      pendingFavoritesSaveTimerRef.current = null;
      const { walletAddress: addr, favorites: favs } = latestFavoritesSaveRef.current;
      if (addr) saveTrackedCoinsNow(addr, favs);
    };
    const onVisibilityChange = () => { if (document.visibilityState === 'hidden') flush(); };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', flush);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', flush);
    };
  }, []);

  // ── Navigation history ──────────────────────────────────────────────────
  const minifyNavSnapshot = (s) => ({
    activeTab: s.activeTab,
    previousTab: s.previousTab,
    selectedCoin: s.selectedCoin ? snapshotCoinForRestore(s.selectedCoin) : null,
    walletProfile: s.walletProfile || null,
    positionDetail: s.positionDetail || null,
  });

  // Push the CURRENT screen onto the history stack before navigating away.
  const pushNav = () => {
    try {
      const snap = minifyNavSnapshot(navStateRef.current);
      const stack = navStackRef.current;
      const top = stack[stack.length - 1];
      if (top && JSON.stringify(top) === JSON.stringify(snap)) return;
      stack.push(snap);
      if (stack.length > NAV_STACK_MAX) stack.shift();
    } catch (_) { /* snapshot must never block navigation */ }
  };

  // Root navigation (bottom nav, feed jumps) starts a fresh context.
  const clearNavStack = () => { navStackRef.current = []; };

  const restoreNavSnapshot = (snap) => {
    setWalletProfile(snap.walletProfile || null);
    setPositionDetail(snap.positionDetail || null);
    setPreviousTab(snap.previousTab || 'home');
    if (snap.activeTab === 'coin-detail' && snap.selectedCoin) {
      setSelectedCoin(snap.selectedCoin);
      setCurrentViewedCoin(snap.selectedCoin);
      setActiveTab('coin-detail');
    } else {
      setActiveTab(snap.activeTab && snap.activeTab !== 'coin-detail' ? snap.activeTab : 'home');
    }
  };

  // Top-left back: retrace the saved path; with no history left, peel one
  // layer at a time until the home screen. `origin` names the layer the back
  // press came from — entries that would keep that same layer open are skipped
  // so back always closes the screen the user pressed it on. Reads live state
  // from navStateRef so event-listener call sites never act on a stale closure.
  const navigateBack = (origin) => {
    const cur = navStateRef.current;
    const keepsOriginOpen = (snap) => {
      if (origin === 'pdv') {
        return snap.positionDetail && cur.positionDetail &&
          snap.positionDetail.wallet === cur.positionDetail.wallet &&
          snap.positionDetail.mint === cur.positionDetail.mint;
      }
      if (origin === 'wpv') {
        return !snap.positionDetail && snap.walletProfile && cur.walletProfile &&
          snap.walletProfile.address === cur.walletProfile.address;
      }
      if (origin === 'coin-detail') {
        const mintOf = (c) => c?.mintAddress || c?.address;
        return snap.activeTab === 'coin-detail' && !snap.walletProfile && !snap.positionDetail &&
          mintOf(snap.selectedCoin) && mintOf(snap.selectedCoin) === mintOf(cur.selectedCoin);
      }
      return false;
    };
    let snap = navStackRef.current.pop();
    while (snap && keepsOriginOpen(snap)) snap = navStackRef.current.pop();
    if (snap) { restoreNavSnapshot(snap); return; }
    if (cur.positionDetail) { setPositionDetail(null); return; }
    if (cur.walletProfile) { setWalletProfile(null); return; }
    if (cur.activeTab === 'coin-detail') { setActiveTab(cur.previousTab || 'home'); return; }
    setActiveTab('home');
  };

  // Persist the stack + open overlays so a silent reload (WKWebView
  // memory-pressure crash) restores the exact page AND its back path.
  useEffect(() => {
    try {
      if (walletProfile || positionDetail || navStackRef.current.length) {
        localStorage.setItem(NAV_STATE_KEY, JSON.stringify({
          walletProfile: walletProfile || null,
          positionDetail: positionDetail || null,
          stack: navStackRef.current,
          ts: Date.now(),
        }));
      } else {
        localStorage.removeItem(NAV_STATE_KEY);
      }
    } catch (_) {}
  }, [walletProfile, positionDetail, activeTab, selectedCoin]);

  // Handle coin click from favorites grid
  const handleCoinClick = (coin) => {
    pushNav();
    setPreviousTab('tracked');
    setSelectedCoin(coin);
    setCurrentViewedCoin(coin);
    setActiveTab('coin-detail');
  };

  // Edge swipe-back for the single-coin detail view. The page follows the
  // finger from the left edge and slides out on commit (shared gesture — see
  // hooks/useSwipeBack.js).
  const goBackFromCoinDetail = () => navigateBack('coin-detail');
  const coinDetailSwipeBack = useSwipeBack({
    onBack: goBackFromCoinDetail,
    ignoreSelector: '.native-chart',
  });

  // Handle trade button click - open Jupiter modal with the coin
  const handleTradeClick = (coin, options = {}) => {
    if (IS_EXTENSION) { openFullSite(); return; }
    console.log('🚀 Trade button clicked for:', coin?.symbol);
    if (coin) {
      track('trade_window_open', coinProps(coin, { feed: filtersRef.current?.type, label: options?.tab || 'swap' }));
      setCoinToTrade(coin);
      setTradeModalOptions(options);
      setTradeModalOpen(true);
    }
  };

  // Handle global trade button click - trade current viewed coin
  const handleGlobalTradeClick = () => {
    if (IS_EXTENSION) { openFullSite(); return; }
    console.log('🚀 Global trade button clicked!');
    if (currentViewedCoin) {
      setCoinToTrade(currentViewedCoin);
      setTradeModalOpen(true);
    } else {
      console.log('⚠️ No coin currently viewed for trading');
    }
  };

  // Set up a limit order for a coin from a triggered alert, pre-filling the
  // target percentage and a sensible side (take-profit on a rise, buy the dip).
  const handleSetupOrder = (coin, level) => {
    if (!coin) return;
    handleTradeClick(coin, {
      tab: 'limit',
      percentage: level,
      side: level >= 0 ? 'sell' : 'buy',
    });
  };

  // Handle visible coins update from TokenScroller
  const handleVisibleCoinsChange = (coins) => {
    setVisibleCoins(coins);
  };

  // Handle total coins update from TokenScroller
  const handleTotalCoinsChange = (total) => {
    setTotalCoinsInList(total);
  };

  // Handle current coin change from TokenScroller (for auto-tracking the coin in view)
  const handleCurrentCoinChange = (coin, index) => {
    // DEBUG: Disabled to reduce console spam
    // console.log('🎯 APP: Current coin changed:', { symbol: coin?.symbol, ... });
    
    setCurrentViewedCoin(coin);
    setCurrentCoinIndex(index); // Track the current coin index

    // One coin_view per coin the user actually lands on — this is the scroll signal.
    const mint = coin?.mintAddress || coin?.address;
    if (mint && mint !== lastViewedMintRef.current) {
      lastViewedMintRef.current = mint;
      track('coin_view', coinProps(coin, { feed: filtersRef.current?.type, value: index }));
    }

    // The home feed scrolls straight through into the next feed (see
    // CONTINUOUS_FEED_ORDER) — flash that feed's name the same way a swipe does.
    if (activeTab === 'home') {
      const feedTag = coin?._moonfeedFeedType;
      if (feedTag && FEED_LABELS[feedTag] && feedTag !== lastAutoFeedTypeRef.current) {
        lastAutoFeedTypeRef.current = feedTag;
        setFeedToast({ feed: feedTag, key: Date.now() });
      }
    }
  };

  // Ensure the current viewed coin is set when viewing a specific coin detail
  React.useEffect(() => {
    if (activeTab === 'coin-detail' && selectedCoin) {
      setCurrentViewedCoin(selectedCoin);
    }
  }, [activeTab, selectedCoin]);

  // Remember the active feed so the app reopens where the user left off
  useEffect(() => {
    if (!filters?.type || !KNOWN_FEEDS.includes(filters.type)) return;
    try { localStorage.setItem(LAST_FEED_KEY, filters.type); } catch (_) {}
  }, [filters?.type]);

  // Persist the open coin-detail view so a silent page reload (WKWebView
  // memory-pressure crash) can restore it; cleared when the user leaves it.
  useEffect(() => {
    try {
      if (activeTab === 'coin-detail' && selectedCoin && (selectedCoin.mintAddress || selectedCoin.address)) {
        localStorage.setItem(LAST_COIN_DETAIL_KEY, JSON.stringify({
          coin: snapshotCoinForRestore(selectedCoin),
          previousTab,
          ts: Date.now(),
        }));
      } else {
        localStorage.removeItem(LAST_COIN_DETAIL_KEY);
      }
    } catch (_) {}
  }, [activeTab, selectedCoin, previousTab]);

  // CoinCard's name popup can swipe horizontally through the same home feeds
  // controlled by FeedSelector.
  const switchFeed = useCallback((directionOrFeed, { toast = true } = {}) => {
    const explicitFeed = KNOWN_FEEDS.includes(directionOrFeed) ? directionOrFeed : null;
    const direction = Number(directionOrFeed) || 1;
    const current = KNOWN_FEEDS.includes(filtersRef.current?.type) ? filtersRef.current.type : FEED_ORDER[0];
    const nextIndex = (FEED_ORDER.indexOf(current) + direction + FEED_ORDER.length) % FEED_ORDER.length;
    const nextFeed = explicitFeed || FEED_ORDER[nextIndex];
    navStackRef.current = []; // switching feeds is root navigation
    setActiveTab('home');
    setAdvancedFilters(null);
    setIsAdvancedFilterActive(false);
    setFilters({ type: nextFeed });
    if (toast) setFeedToast({ feed: nextFeed, key: Date.now() });
    lastAutoFeedTypeRef.current = nextFeed;
  }, []);

  // Top feed strip confirmed a feed (slide-down): drop the old feed out, switch, drop the new one in.
  const confirmFeedFromStrip = useCallback((feedId) => {
    if (!KNOWN_FEEDS.includes(feedId) || feedId === filtersRef.current?.type) return;
    feedDropTimersRef.current.forEach(clearTimeout);
    setFeedDrop('out');
    feedDropTimersRef.current = [
      setTimeout(() => {
        switchFeed(feedId, { toast: false });
        setFeedDrop('in');
      }, 180),
      setTimeout(() => setFeedDrop(null), 500),
    ];
  }, [switchFeed]);

  useEffect(() => () => feedDropTimersRef.current.forEach(clearTimeout), []);

  const stripFeeds = useMemo(
    () => (isAdvancedFilterActive ? [...BASE_FEEDS, { id: 'custom', label: 'Custom', icon: 'filter' }] : BASE_FEEDS),
    [isAdvancedFilterActive]
  );

  // Flash the new feed's name over the card for a moment after a switch.
  useEffect(() => {
    if (!feedToast) return undefined;
    const timer = setTimeout(() => setFeedToast(null), 1500);
    return () => clearTimeout(timer);
  }, [feedToast]);

  useEffect(() => {
    const onSwipeFeed = (event) => {
      const explicitFeed = KNOWN_FEEDS.includes(event.detail?.feed) ? event.detail.feed : null;
      switchFeed(explicitFeed || Number(event.detail?.direction) || 1);
    };
    window.addEventListener('moonfeed:swipe-feed', onSwipeFeed);
    return () => window.removeEventListener('moonfeed:swipe-feed', onSwipeFeed);
  }, [switchFeed]);

  // Handle top tab filter changes
  const handleTopTabFilterChange = (newFilters) => {
    setFilters(newFilters);
    lastAutoFeedTypeRef.current = newFilters?.type;
    // Clear advanced filters when using top tabs
    setAdvancedFilters(null);
    setIsAdvancedFilterActive(false);
  };

  // Handle advanced filter changes
  const handleAdvancedFilter = (advancedFilterParams) => {
    // If called with null, it means open the modal (triggered by banner button click)
    if (advancedFilterParams === null) {
      setAdvancedFilterModalOpen(true);
      return;
    }
    
    console.log('🔧 APP: Advanced filters applied:', advancedFilterParams);
    setAdvancedFilters(advancedFilterParams);
    setIsAdvancedFilterActive(true);
    // Switch to custom tab when advanced filters are applied
    console.log('🔧 APP: Switching to custom tab');
    setFilters({ type: 'custom' });
  };

  // Handle active tab click - show coin list modal
  const handleActiveTabClick = (filterType) => {
    console.log('📋 Active tab clicked, showing coin list for:', filterType);
    setCoinListModalFilter(filterType);
    setCoinListModalOpen(true);
  };

  // Handle coin selection from coin list modal
  const handleCoinFromList = (coin) => {
    console.log('🪙 Coin selected from list:', coin.symbol);
    pushNav();
    setPreviousTab('home');
    setSelectedCoin(coin);
    setCurrentViewedCoin(coin);
    setActiveTab('coin-detail');
    setCoinListModalOpen(false);
  };

  // Handle coin selection from the Tracked > Coins list
  const handleTrackedCoinSelect = (coin) => {
    pushNav();
    setPreviousTab('tracked');
    setSelectedCoin(coin);
    setCurrentViewedCoin(coin);
    setActiveTab('coin-detail');
  };

  // Handle search modal
  const handleSearchClick = () => {
    console.log('🔍 APP: handleSearchClick called!');
    setSearchModalOpen(true);
  };

  const handleSearchClose = () => {
    setSearchModalOpen(false);
  };

  // Handle found coin from search
  const handleCoinFound = (coinData) => {
    // IMPORTANT: Always create a new object reference to force React re-render
    // This ensures memoized components (CoinCard) detect changes
    const newCoinData = { ...coinData };
    
    console.log('🔍 Coin selected from search:', {
      symbol: newCoinData.symbol,
      hasEnrichment: !!(newCoinData.banner || newCoinData.website || newCoinData.rugcheck),
      enriched: newCoinData.enriched
    });
    
    // Set the found coin as selected and navigate to coin detail view.
    // Re-opening the coin already on screen must not add a history step.
    const cur = navStateRef.current;
    const currentMint = cur.selectedCoin?.mintAddress || cur.selectedCoin?.address;
    const nextMint = newCoinData.mintAddress || newCoinData.address;
    if (!(cur.activeTab === 'coin-detail' && currentMint && currentMint === nextMint)) pushNav();
    setPreviousTab('home');
    setSelectedCoin(newCoinData);
    setCurrentViewedCoin(newCoinData);
    setActiveTab('coin-detail');
  };

  const handleFeedCoinSelect = (coin, { feed, index, coins } = {}) => {
    if (!coin) return;
    clearNavStack(); // jumping the home feed is root navigation, not a drill-in
    const feedType = KNOWN_FEEDS.includes(feed) ? feed : filtersRef.current?.type || 'dextrending';
    const mint = coin.mintAddress || coin.tokenAddress || coin.address;
    try {
      if (mint) localStorage.setItem(FEED_POS_KEY, JSON.stringify({ feed: feedType, mint, index, ts: Date.now() }));
    } catch (_) {}
    setActiveTab('home');
    setAdvancedFilters(null);
    setIsAdvancedFilterActive(false);
    setFilters({ type: feedType });
    setCurrentViewedCoin(coin);
    // Carry the full coin plus the rest of that preview list — the browsed
    // preview (up to 40) can include coins beyond the loaded feed's mobile cap
    // (~20), so the scroller may need to splice them in rather than find them,
    // and scrolling past the tapped coin should keep going through the list.
    setFeedJumpTarget({ feed: feedType, mint, coin, coins, index, nonce: Date.now() });
    if (feedType !== filtersRef.current?.type) setFeedToast({ feed: feedType, key: Date.now() });
    lastAutoFeedTypeRef.current = feedType;
  };

  // Handle Jupiter swap success
  const handleSwapSuccess = async ({ txid, swapResult, quoteResponseMeta, coin, walletAddress }) => {
    console.log('🎉 Swap successful for', coin.symbol, 'TX:', txid);

    track('swap_success', coinProps(coin, { feed: filtersRef.current?.type }));

    // Lets a card that queued a follow-up action (e.g. the sell-at buy-in) react.
    window.dispatchEvent(new CustomEvent('moonfeed:swap-success', {
      detail: { txid, swapResult, coin, walletAddress }
    }));
    
    // Store the transaction in localStorage for transaction history
    if (txid && coin) {
      try {
        const SOL_MINT = 'So11111111111111111111111111111111111111112';
        const mint = coin.mintAddress || coin.address;
        const inMint = swapResult?.inputMint || null;
        const outMint = swapResult?.outputMint || null;
        // Sells were previously mis-recorded as buys with token amounts treated as SOL.
        let side = 'buy';
        if (outMint === SOL_MINT || inMint === mint) side = 'sell';
        else if (inMint === SOL_MINT || outMint === mint) side = 'buy';

        // A wrong decimals guess here silently corrupts the cost basis used for fill %.
        const decimals = Number.isInteger(coin.decimals)
          ? coin.decimals
          : await fetchTokenDecimals(mint);

        const rawIn = parseFloat(swapResult?.inputAmount) || 0;
        const rawOut = parseFloat(swapResult?.outputAmount) || 0;
        const solAmount = side === 'buy' ? rawIn / 1e9 : rawOut / 1e9;
        const tokenAmount = side === 'buy' ? rawOut / (10 ** decimals) : rawIn / (10 ** decimals);

        // Calculate price per token
        const pricePerToken = tokenAmount > 0 ? solAmount / tokenAmount : 0;
        // Charts are denominated in USD, so pin the entry to USD at buy time too.
        const pricePerTokenUsd = pricePerToken * (await getSolUsdPrice());
        
        // Try to get wallet address from different sources
        const wallet = walletAddress || swapResult?.walletAddress || null;
        
        if (wallet) {
          storeTransaction({
            walletAddress: wallet,
            signature: txid,
            type: side,
            tokenMint: mint,
            tokenSymbol: coin.symbol || 'Unknown',
            tokenName: coin.name || coin.symbol || 'Unknown',
            tokenImage: coin.image || coin.logoURI || null,
            // inputAmount = what was spent (SOL for buys, tokens for sells); outputAmount = what was received.
            inputAmount: side === 'buy' ? solAmount : tokenAmount,
            outputAmount: side === 'buy' ? tokenAmount : solAmount,
            inputMint: side === 'buy' ? SOL_MINT : mint,
            outputMint: side === 'buy' ? mint : SOL_MINT,
            pricePerToken,
            pricePerTokenUsd,
          });
          console.log('📝 Transaction stored for history');
        } else {
          console.log('⚠️ No wallet address available, transaction not stored');
        }
      } catch (error) {
        console.error('Failed to store transaction:', error);
      }
    }
  };

  // Handle Jupiter swap error
  const handleSwapError = ({ error, quoteResponseMeta, coin }) => {
    console.error('❌ Swap failed for', coin.symbol, error);
    // You can add error notifications, analytics, etc. here
  };

  // Handle Jupiter modal close
  const handleTradeModalClose = () => {
    setTradeModalOpen(false);
    setCoinToTrade(null);
    setTradeModalOptions({});
  };

  // Handle copy trade — builds a minimal coin object and opens Jupiter pre-filled
  const handleCopyTrade = (notification) => {
    const coin = {
      mintAddress: notification.tokenMint,
      symbol: notification.tokenSymbol || notification.tokenMint.slice(0, 6),
      name: notification.tokenSymbol || 'Unknown Token',
    };
    handleTradeClick(coin);
  };

  // Handle Orders button click - navigate to orders page
  const handleOrdersClick = () => {
    if (IS_EXTENSION) { openFullSite(); return; }
    console.log('📋 Orders button clicked - navigating to orders page');
    setTradesBadgeCount(0);
    clearNavStack();
    setActiveTab('orders');
  };

  // Open a full-screen profile view for any wallet address (from tx / PNL clicks)
  const handleWalletClick = (address, profileHint = {}) => {
    if (!address) return;
    const cur = navStateRef.current;
    if (profileHint.mint) {
      if (!(cur.positionDetail?.wallet === address && cur.positionDetail?.mint === profileHint.mint)) pushNav();
      setPositionDetail({ wallet: address, mint: profileHint.mint, profileHint });
      return;
    }
    if (cur.walletProfile?.address !== address) pushNav();
    setWalletProfile({ address, ...profileHint });
  };

  // Lets deeply-nested components (e.g. the Tracked Wallets panel) open a wallet
  // profile without threading a prop through every layer.
  useEffect(() => {
    const onOpenWalletProfile = (e) => {
      const { address, ...hint } = e.detail || {};
      if (address) handleWalletClick(address, hint);
    };
    window.addEventListener('moonfeed:open-wallet-profile', onOpenWalletProfile);
    return () => window.removeEventListener('moonfeed:open-wallet-profile', onOpenWalletProfile);
  }, []);

  // Same pattern for coins — lets nested panels (e.g. X Tracker) open a coin's
  // detail card without prop-threading.
  useEffect(() => {
    const onOpenCoin = (e) => {
      const coin = e.detail;
      if (coin?.mintAddress || coin?.address) handleCoinFound(coin);
    };
    window.addEventListener('moonfeed:open-coin', onOpenCoin);
    return () => window.removeEventListener('moonfeed:open-coin', onOpenCoin);
  }, []);

  useEffect(() => {
    const mint = new URLSearchParams(window.location.search).get('coin');
    if (!mint || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) return;
    window.dispatchEvent(new CustomEvent('moonfeed:open-coin', {
      detail: { mintAddress: mint, address: mint, symbol: '', name: '' },
    }));
  }, []);

  // Push-notification taps (dispatched from pushNotifications.js). A triggered
  // or auto-executed soft order opens the coin card with the position drawn on
  // the chart (entry line + the order's target line).
  useEffect(() => {
    const onPushAction = (e) => {
      const d = e.detail || {};
      if ((d.type === 'softOrderTriggered' || d.type === 'autoTradeExecuted' || d.type === 'softOrderExecuted') && d.mint) {
        const trigger = parseFloat(d.triggerPriceUsd);
        handleCoinFound({
          mintAddress: d.mint,
          tokenAddress: d.mint,
          address: d.mint,
          symbol: d.symbol || '',
          name: d.symbol || '',
          ...(trigger > 0
            ? { activeOrder: { side: d.side === 'buy' ? 'buy' : 'sell', triggerPriceUsd: trigger } }
            : {}),
        });
      } else if (d.type === 'xNews') {
        setActiveTab('home');
        setTimeout(() => {
          window.dispatchEvent(new CustomEvent('moonfeed:open-x-tracker'));
        }, 100);
      } else if ((d.type === 'whaleGain' || d.type === 'trenchesGain' || d.type === 'trackedGain') && d.mint) {
        handleCoinFound({
          mintAddress: d.mint,
          tokenAddress: d.mint,
          address: d.mint,
          symbol: d.symbol || '',
          name: d.symbol || '',
        });
      }
    };
    window.addEventListener('moonfeed:push-action', onPushAction);
    return () => window.removeEventListener('moonfeed:push-action', onPushAction);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Open the FOMO-style entry/exit position detail for a wallet's specific trade
  const handleOpenPosition = (wallet, mint, profileHint = {}) => {
    if (!wallet || !mint) return;
    const cur = navStateRef.current;
    if (!(cur.positionDetail?.wallet === wallet && cur.positionDetail?.mint === mint)) pushNav();
    setPositionDetail({ wallet, mint, profileHint });
  };

  return (
    <DarkModeProvider>
      <TrackedWalletsProvider>
        <TrackedTradesProvider>
        <WalletProvider>
          <AlertsProvider>
          <CopyTradeProvider onCopyTrade={handleCopyTrade}>
          <CopyTradeToast
            onShowTransaction={(notification) => {
              if (!notification?.tokenMint) {
                // No mint on the swap — fall back to the wallet's profile page.
                handleWalletClick(notification?.walletAddress, { displayName: notification?.walletLabel });
                return;
              }
              handleOpenPosition(notification.walletAddress, notification.tokenMint, {
                displayName: notification.walletLabel,
                tokenSymbol: notification.tokenSymbol,
                tokenName: notification.tokenSymbol,
                tokenImage: notification.tokenImage || null,
                tx: notification.signature || notification.id,
                type: notification.type,
                solAmount: notification.solAmount,
                tokenAmount: notification.tokenAmount,
                timestamp: notification.timestamp,
              });
            }}
          />
          <div style={{ height: '100dvh', position: 'relative', overflow: 'hidden' }}>
        {/* Feed selector + search - only show on home screen */}
        {activeTab !== 'tracked' && activeTab !== 'coin-detail' && activeTab !== 'profile' && activeTab !== 'orders' && (
          <FeedSelector
            activeFilter={filters.type || 'graduating'}
            onFilterChange={handleTopTabFilterChange}
            onCoinSelect={handleCoinFound}
            onFeedCoinSelect={handleFeedCoinSelect}
            hasCustomFilters={isAdvancedFilterActive}
            favorites={favorites}
            onFeedListOpen={handleActiveTabClick}
            onAdvancedFilterClick={() => setAdvancedFilterModalOpen(true)}
          />
        )}

        {activeTab === 'home' && (
          <FeedFilterStrip
            feeds={stripFeeds}
            activeFeed={filters.type || 'graduating'}
            onConfirm={confirmFeedFromStrip}
          />
        )}

        {feedToast && activeTab === 'home' && (
          <div key={feedToast.key} className="feed-name-toast" aria-hidden="true">
            {FEED_LABELS[feedToast.feed] || feedToast.feed}
          </div>
        )}
      
      <div style={{ paddingTop: '0' }}>
        {activeTab === 'tracked' ? (
        <TrackedView
          favorites={favorites}
          onFavoritesChange={handleFavoritesChange}
          onTradeClick={handleTradeClick}
          onWalletClick={handleWalletClick}
          onCoinSelect={handleTrackedCoinSelect}
          onOpenPosition={handleOpenPosition}
          onCurrentCoinChange={handleCurrentCoinChange}
        />
      ) : activeTab === 'profile' ? (
        <ErrorBoundary resetKey="profile" title="Profile hit a snag">
        <Suspense fallback={<div style={{ padding: '20px', textAlign: 'center' }}>Loading...</div>}>
          <ProfileView onTradeClick={handleTradeClick} onOpenPosition={handleOpenPosition} />
        </Suspense>
        </ErrorBoundary>
      ) : activeTab === 'orders' ? (
        <ErrorBoundary resetKey="orders" title="Trades hit a snag">
        <Suspense fallback={<div style={{ padding: '20px', textAlign: 'center' }}>Loading...</div>}>
          <OrdersView
            onCoinClick={(coinData) => {
              pushNav();
              setPreviousTab('orders');
              setSelectedCoin(coinData);
              setCurrentViewedCoin(coinData);
              setActiveTab('coin-detail');
            }}
            onTradeClick={(coinData) => {
              handleTradeClick({
                mintAddress: coinData.mintAddress,
                address: coinData.address,
                symbol: coinData.symbol,
                name: coinData.name,
                image: coinData.image,
                banner: coinData.banner,
                pairAddress: coinData.pairAddress,
              });
            }}
          />
        </Suspense>
        </ErrorBoundary>
      ) : activeTab === 'coin-detail' && selectedCoin ? (
        <ErrorBoundary>
        <div
          {...coinDetailSwipeBack.bind}
          style={{ position: 'relative' }}
        >
          {/* Back button for coin detail view */}
          <button
            onClick={coinDetailSwipeBack.closeWithSlide}
            style={{
              position: 'fixed',
              top: 20,
              left: 20, // Moved back to left edge since dark mode toggle is removed
              zIndex: 1000,
              background: 'rgba(0, 0, 0, 0.9)',
              color: '#fff',
              border: '1px solid rgba(255, 255, 255, 0.1)',
              borderRadius: '12px',
              width: 44,
              height: 44,
              fontSize: 16,
              fontWeight: 600,
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              backdropFilter: 'blur(20px)',
              boxShadow: '0 4px 16px rgba(0, 0, 0, 0.3)',
              transition: 'all 0.2s cubic-bezier(0.4, 0, 0.2, 1)'
            }}
            onMouseEnter={(e) => {
              e.target.style.background = 'rgba(255, 255, 255, 0.1)';
              e.target.style.transform = 'scale(1.05)';
            }}
            onMouseLeave={(e) => {
              e.target.style.background = 'rgba(0, 0, 0, 0.9)';
              e.target.style.transform = 'scale(1)';
            }}
            title={`Back to ${previousTab || 'home'}`}
          >
            ←
          </button>
          <ModernTokenScroller
            onFavoritesChange={handleFavoritesChange}
            favorites={favorites} // Real tracked-coins list, so the Tracking button reflects/toggles actual state
            singleCoin={selectedCoin} // Show only the selected coin
            filters={{}}
            onlyFavorites={true}
            onTradeClick={handleTradeClick}
            onWalletClick={handleWalletClick}
            onCurrentCoinChange={handleCurrentCoinChange}
            advancedFilters={null}
            showFiltersButton={false} // Don't show filters in coin detail view
            onSearchClick={null} // No search button in coin detail view
          />
        </div>
        </ErrorBoundary>
      ) : (
        <ErrorBoundary>
          <FeedSwipeContainer phase={feedDrop}>
          <ModernTokenScroller
            onFavoritesChange={handleFavoritesChange}
            favorites={favorites}
            filters={filters}
            onlyFavorites={false}
            onTradeClick={handleTradeClick}
            onWalletClick={handleWalletClick}
            onVisibleCoinsChange={handleVisibleCoinsChange}
            onCurrentCoinChange={handleCurrentCoinChange}
            onTotalCoinsChange={handleTotalCoinsChange}
            scrollTarget={feedJumpTarget}
            feedOrder={CONTINUOUS_FEED_ORDER}
            advancedFilters={advancedFilters}
            onAdvancedFilter={handleAdvancedFilter}
            isAdvancedFilterActive={isAdvancedFilterActive}
            showFiltersButton={true} // Show filters button on home view
            onSearchClick={null} // Search is handled by the top-right FeedSelector pill
          />
          </FeedSwipeContainer>
        </ErrorBoundary>
      )}
      </div>
      
      <Suspense fallback={null}>
        <InstantTradeBar
          coin={currentViewedCoin}
          visible={activeTab === 'home' && !tradeModalOpen && !walletProfile && !positionDetail && !xTrackerOpen}
          onOpenTrade={handleGlobalTradeClick}
        />
      </Suspense>
      <BottomNavBar 
        activeTab={xTrackerOpen ? 'x-tracker' : activeTab}
        setActiveTab={(tab) => {
          if (tab === 'trade') {
            handleGlobalTradeClick();
          } else if (IS_EXTENSION && (tab === 'profile' || tab === 'orders')) {
            openFullSite();
          } else if (tab === 'home') {
            // Home = Moonfeed, always fresh: switch to it (no toast) and ask the
            // scroller to re-pull the ranked list and open on a new top coin.
            clearNavStack();
            setPositionDetail(null);
            setWalletProfile(null);
            if (filtersRef.current?.type !== 'mixed') switchFeed('mixed', { toast: false });
            else setActiveTab('home');
            requestAnimationFrame(() => window.dispatchEvent(new CustomEvent('moonfeed:home-refresh')));
          } else {
            clearNavStack(); // bottom-nav tabs are root screens, not drill-ins
            setActiveTab(tab);
          }
        }}
        onSearchClick={handleSearchClick}
        onOrdersClick={handleOrdersClick}
        tradesBadgeCount={tradesBadgeCount}
        onXTrackerClick={openXTrackerFromNav}
        xNewsUnread={xTweetUnread || (xNewsUnread ? 1 : 0)}
      />
      {xTrackerOpen && <XTrackerPanel onClose={() => setXTrackerOpen(false)} />}
      <Suspense fallback={null}>
        <CoinSearchModal
          visible={searchModalOpen}
          onClose={handleSearchClose}
          onCoinSelect={handleCoinFound}
          onAdvancedFilterClick={() => setAdvancedFilterModalOpen(true)}
        />
      </Suspense>

      {/* Wallet Profile overlay — shows a full profile page for any wallet */}
      {walletProfile?.address && (
        <ErrorBoundary
          title="Wallet profile hit a snag"
          resetKey={walletProfile.address}
          fallback={(error, reset) => (
            <OverlayCrashFallback title="Couldn't show this wallet" error={error} onRetry={reset} onClose={() => navigateBack('wpv')} />
          )}
        >
        <Suspense fallback={null}>
          <WalletProfileView
            key={walletProfile.address}
            walletAddress={walletProfile.address}
            profileHint={walletProfile}
            onBack={() => navigateBack('wpv')}
            onOpenPosition={handleOpenPosition}
            onCoinClick={(coinData) => {
              pushNav();
              setWalletProfile(null);
              setPositionDetail(null);
              setPreviousTab(activeTab);
              setSelectedCoin(coinData);
              setCurrentViewedCoin(coinData);
              setActiveTab('coin-detail');
            }}
          />
        </Suspense>
        </ErrorBoundary>
      )}

      {/* Position Detail overlay — FOMO-style entry/exit chart for one wallet+token trade */}
      {positionDetail && (
        <ErrorBoundary
          title="Trade detail hit a snag"
          resetKey={`${positionDetail.wallet}:${positionDetail.mint}`}
          fallback={(error, reset) => (
            <OverlayCrashFallback title="Couldn't show this trade" error={error} onRetry={reset} onClose={() => navigateBack('pdv')} />
          )}
        >
        <Suspense fallback={null}>
          <PositionDetailView
            key={`${positionDetail.wallet}:${positionDetail.mint}`}
            walletAddress={positionDetail.wallet}
            mint={positionDetail.mint}
            profileHint={positionDetail.profileHint}
            onBack={() => navigateBack('pdv')}
            onOpenProfile={(profileHint = {}) => {
              pushNav();
              setWalletProfile({ address: positionDetail.wallet, ...profileHint });
              setPositionDetail(null);
            }}
            onMimicTrade={(coin) => { setPositionDetail(null); handleTradeClick(coin); }}
            onCoinClick={(coinData) => {
              pushNav();
              setWalletProfile(null);
              setPositionDetail(null);
              setPreviousTab(activeTab);
              setSelectedCoin(coinData);
              setCurrentViewedCoin(coinData);
              setActiveTab('coin-detail');
            }}
          />
        </Suspense>
        </ErrorBoundary>
      )}
      
      {/* Coin List Modal */}
      <Suspense fallback={null}>
        <CoinListModal
          visible={coinListModalOpen}
          onClose={() => setCoinListModalOpen(false)}
          filterType={coinListModalFilter}
          onCoinSelect={handleCoinFromList}
          currentCoinIndex={currentCoinIndex}
          totalCoins={totalCoinsInList}
        />
      </Suspense>
      
      {/* Jupiter Trade Modal */}
      <Suspense fallback={null}>
        <JupiterTradeModal
          isOpen={tradeModalOpen}
          onClose={handleTradeModalClose}
          coin={coinToTrade}
          onSwapSuccess={handleSwapSuccess}
          onSwapError={handleSwapError}
          initialTab={tradeModalOptions?.tab}
          initialSolAmount={tradeModalOptions?.solAmount}
          initialPercentage={tradeModalOptions?.percentage}
          initialSide={tradeModalOptions?.side}
          initialTriggerPrice={tradeModalOptions?.targetPrice}
          autoSellOrder={tradeModalOptions?.autoSellOrder}
        />
      </Suspense>
      
      {/* Advanced Filter Modal */}
      <Suspense fallback={null}>
        <AdvancedFilter
          onFilter={handleAdvancedFilter}
          isActive={isAdvancedFilterActive}
          hideButton={true}
          isModalOpen={advancedFilterModalOpen}
          onModalClose={() => setAdvancedFilterModalOpen(false)}
        />
      </Suspense>
      
      {/* Wallet Debug Component - logs connection events to console */}
      <Suspense fallback={null}>
        <WalletDebug />
      </Suspense>
        </div>
          </CopyTradeProvider>
          </AlertsProvider>
        </WalletProvider>
        </TrackedTradesProvider>
    </TrackedWalletsProvider>
    </DarkModeProvider>
  )
}

export default App
