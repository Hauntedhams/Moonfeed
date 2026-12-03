import React, { useState, useEffect, useRef, useCallback } from 'react';
import { getFullApiUrl, fetchJsonWithTimeout } from '../config/api';
import { useTrackedWallets } from '../contexts/TrackedWalletsContext';
import { sendPushNotification } from '../utils/tradeNotifications';
import { maybeEnableNotifications, openNotificationSettings } from '../utils/notificationOptIn';
import { resolveWalletDisplayName } from '../utils/walletIdentity';
import useSwipeBack from '../hooks/useSwipeBack';
import usePullToRefresh from '../hooks/usePullToRefresh';
import ProfileCoinTile, { ProfileCoinTileSkeleton } from './ProfileCoinTile';
import { fetchWalletPositions, shortAgo } from '../utils/walletPositions';
import { fetchWalletAnalytics, getWalletAnalyticsSnapshot, warmWalletProfiles } from '../utils/walletData';
import './ProfileView.css';
import './WalletProfileView.css';

const SOL_MINT = 'So11111111111111111111111111111111111111112';

// White-outline icons matching the coin card action buttons.
const BellIcon = ({ off = false, size = 16 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
    <path d="M13.73 21a2 2 0 0 1-3.46 0" />
    {off && <line x1="2" y1="2" x2="22" y2="22" />}
  </svg>
);

const PencilIcon = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M17 3a2.85 2.85 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
  </svg>
);

const SendIcon = ({ size = 15 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="m22 2-7 20-4-9-9-4Z" />
    <path d="M22 2 11 13" />
  </svg>
);

const LockIcon = ({ size = 13 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="11" width="18" height="11" rx="2" />
    <path d="M7 11V7a5 5 0 0 1 10 0v4" />
  </svg>
);

const ANON_ANIMALS = [
  { name: 'Wolf', body: 'M12 4.2 17.5 7.8 20 5.8 18.7 13.2 21 16.5 16.7 16.2 14.2 19.8 12 17 9.8 19.8 7.3 16.2 3 16.5 5.3 13.2 4 5.8 6.5 7.8z' },
  { name: 'Fox', body: 'M12 5 16.8 7.3 20 4.8 18.5 13.7 20.2 17.8 15.2 16.4 12 19.2 8.8 16.4 3.8 17.8 5.5 13.7 4 4.8 7.2 7.3z' },
  { name: 'Lynx', body: 'M6.2 5.2 10.4 8.5 12 6.9 13.6 8.5 17.8 5.2 17 12.7 19.2 15.4 15 16.5 12 19.3 9 16.5 4.8 15.4 7 12.7z' },
  { name: 'Hare', body: 'M8.6 12.3 C6.5 7.8 6.5 3.9 8.2 3.4 C10 5.6 10.5 8.6 10.5 11.1 C11.1 11 11.7 11 12.3 11.1 C12.3 8.5 13 5.1 15.1 3.1 C16.7 3.9 16.4 8.2 14.6 12.3 C17.1 13.2 18.8 15.3 18.8 17.8 C16.8 19 14.5 19.6 12 19.6 C9.5 19.6 7.2 19 5.2 17.8 C5.2 15.3 6.9 13.2 8.6 12.3z' },
  { name: 'Bull', body: 'M4.3 7.1 C6.8 7.1 7.9 8.7 8.9 10.1 C9.8 9.6 10.8 9.4 12 9.4 C13.2 9.4 14.2 9.6 15.1 10.1 C16.1 8.7 17.2 7.1 19.7 7.1 C18.8 9.8 17.7 11.7 16.6 13 C17 14.1 17.1 15.2 17 16.5 C15.6 18 13.8 18.8 12 18.8 C10.2 18.8 8.4 18 7 16.5 C6.9 15.2 7 14.1 7.4 13 C6.3 11.7 5.2 9.8 4.3 7.1z' },
  { name: 'Manta', body: 'M2.8 12.5 C6.6 7.8 9.3 6.1 12 6.1 C14.7 6.1 17.4 7.8 21.2 12.5 C17.7 13.2 15.4 14.6 13.3 17.4 L12 20 L10.7 17.4 C8.6 14.6 6.3 13.2 2.8 12.5z' },
];

const NAME_CREATURES = {
  a: ['Albatross', 'Antelope', 'Axolotl'], b: ['Badger', 'Bobcat', 'Bison'], c: ['Cougar', 'Cobra', 'Crane'],
  d: ['Dolphin', 'Dragonfly', 'Deer'], e: ['Eagle', 'Egret', 'Elk'], f: ['Falcon', 'Fox', 'Finch'],
  g: ['Gecko', 'Gazelle', 'Gull'], h: ['Heron', 'Hawk', 'Hare'], i: ['Ibis', 'Impala', 'Ibex'],
  j: ['Jaguar', 'Jay', 'Jackal'], k: ['Kestrel', 'Koala', 'Koi'], l: ['Lynx', 'Lion', 'Lark'],
  m: ['Manta', 'Marten', 'Magpie'], n: ['Nightingale', 'Narwhal', 'Newt'], o: ['Ocelot', 'Otter', 'Orca'],
  p: ['Panther', 'Puffin', 'Python'], q: ['Quail', 'Quokka', 'Quetzal'], r: ['Raven', 'Ray', 'Robin'],
  s: ['Swan', 'Stingray', 'Sparrow'], t: ['Tiger', 'Toucan', 'Tern'], u: ['Urchin', 'Umbrellabird', 'Uakari'],
  v: ['Viper', 'Vicuna', 'Vole'], w: ['Wolf', 'Whale', 'Wren'], x: ['Xerus', 'Xenops', 'Xolo'],
  y: ['Yak', 'Yabby', 'Yellowtail'], z: ['Zebra', 'Zebu', 'Zorilla'],
};

// Deterministic gradient avatar from a wallet address
const gradientFor = (addr = '') => {
  let hash = 0;
  for (let i = 0; i < addr.length; i++) hash = addr.charCodeAt(i) + ((hash << 5) - hash);
  const h1 = Math.abs(hash) % 360;
  const h2 = (h1 + 60) % 360;
  return `linear-gradient(135deg, hsl(${h1}, 65%, 55%) 0%, hsl(${h2}, 65%, 45%) 100%)`;
};

const hashAddress = (addr = '') => {
  let hash = 0;
  for (let i = 0; i < addr.length; i++) hash = addr.charCodeAt(i) + ((hash << 5) - hash);
  return Math.abs(hash);
};

const getAnonAnimal = (addr = '') => ANON_ANIMALS[hashAddress(addr) % ANON_ANIMALS.length];

const wordForLetter = (dict, letter, hash) => {
  const words = dict[letter.toLowerCase()] || dict.a;
  return words[hash % words.length];
};

const buildWalletName = (addr = '') => {
  const lastLetter = (addr.match(/[a-z]/gi) || ['a']).slice(-1)[0].toLowerCase();
  const hash = hashAddress(addr);
  return wordForLetter(NAME_CREATURES, lastLetter, hash);
};

const AnimalSilhouetteAvatar = ({ address }) => {
  const animal = getAnonAnimal(address);
  return (
    <svg className="wpv-animal-avatar" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d={animal.body} />
    </svg>
  );
};

const shortAddr = (a) => (a ? `${a.slice(0, 4)}...${a.slice(-4)}` : 'Unknown');

const formatCurrency = (amount) => {
  if (amount === null || amount === undefined) return '—';
  const n = Number(amount);
  if (!isFinite(n)) return '—';
  const abs = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(2)}K`;
  return `${sign}$${abs.toFixed(2)}`;
};

const formatNumber = (num) => {
  if (num === null || num === undefined) return '—';
  const n = Number(num);
  if (!isFinite(n)) return '—';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(2)}K`;
  return n.toLocaleString();
};

const formatPercent = (p) => {
  if (p === null || p === undefined) return '—';
  const n = Number(p);
  if (!isFinite(n)) return '—';
  return `${n >= 0 ? '+' : ''}${n.toFixed(1)}%`;
};

const formatHold = (secs) => {
  if (!secs) return '—';
  if (secs < 3600) return `${Math.round(secs / 60)}m`;
  if (secs < 86400) return `${(secs / 3600).toFixed(1)}h`;
  return `${Math.round(secs / 86400)}d`;
};

// Normalize a Solana Tracker trade into a coin tile
const parseTrade = (t) => {
  if (!t) return null;
  const from = t.from || {};
  const to = t.to || {};
  const fromIsSol = from.address === SOL_MINT;
  const toIsSol = to.address === SOL_MINT;

  let side, type;
  if (fromIsSol && !toIsSol) { side = to; type = 'buy'; }
  else if (toIsSol && !fromIsSol) { side = from; type = 'sell'; }
  else { side = to.token ? to : from; type = 'buy'; }

  const token = side.token || {};
  if (!side.address || side.address === SOL_MINT) return null;

  return {
    tx: t.tx || `${side.address}-${t.time}`,
    type,
    mint: side.address,
    symbol: token.symbol || 'Unknown',
    name: token.name || '',
    image: token.image || null,
    solAmount: fromIsSol ? from.amount : (toIsSol ? to.amount : null),
    time: t.time,
  };
};

const WalletProfileView = ({ walletAddress, profileHint = {}, onBack, onCoinClick, onOpenPosition }) => {
  const [stats, setStats] = useState(() => getWalletAnalyticsSnapshot(walletAddress));
  const [statsLoading, setStatsLoading] = useState(() => !getWalletAnalyticsSnapshot(walletAddress));
  const [statsError, setStatsError] = useState(null);
  const [coins, setCoins] = useState([]);
  const [coinsLoading, setCoinsLoading] = useState(true);
  const [showAnalyticsModal, setShowAnalyticsModal] = useState(false);
  const { trackWallet, untrackWallet, isTracked, trackedWallets, toggleCopyTrade, toggleNotifications, updateWalletLabel } = useTrackedWallets();
  const [tracked, setTracked] = useState(false);
  const [copyHintDismissed, setCopyHintDismissed] = useState(false);
  const [showRenameModal, setShowRenameModal] = useState(false);
  const [renameInput, setRenameInput] = useState('');
  const [toastMsg, setToastMsg] = useState(null);
  // Hosted Moonfeed profile (photo/name/bio) if this wallet set one up — shown
  // publicly so active Moonfeed users (incl. trading wallets) look like accounts.
  const [hostedProfile, setHostedProfile] = useState(null);

  useEffect(() => {
    let cancelled = false;
    setHostedProfile(null);
    if (!walletAddress) return undefined;
    fetch(getFullApiUrl(`/api/users/${walletAddress}`))
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (cancelled || !d) return;
        if (d.displayName || d.bio || d.profilePicture) setHostedProfile(d);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [walletAddress]);

  const showToast = (msg) => {
    setToastMsg(msg);
    setTimeout(() => setToastMsg(null), 3200);
  };

  useEffect(() => {
    setTracked(isTracked(walletAddress));
    setCopyHintDismissed(false);
  }, [walletAddress, isTracked]);

  // Hide the feed's floating card action buttons while this overlay is open
  useEffect(() => {
    document.body.classList.add('wpv-open');
    return () => document.body.classList.remove('wpv-open');
  }, []);

  const trackedWallet = trackedWallets.find((w) => w.address === walletAddress);
  const copyEnabled = trackedWallet ? trackedWallet.copyTradeEnabled !== false : false;
  const notificationsEnabled = trackedWallet ? trackedWallet.notificationsEnabled !== false : false;

  // Fetch aggregate wallet analytics — also callable directly (pull-to-refresh)
  const loadStats = useCallback((silent = false) => {
    if (!walletAddress) return Promise.resolve();
    if (!silent) {
      setStatsLoading(!getWalletAnalyticsSnapshot(walletAddress));
      setStatsError(null);
    }
    return fetchWalletAnalytics(walletAddress, { force: silent })
      .then((d) => { if (d.success) setStats(d); else setStatsError('No data'); })
      .catch((e) => setStatsError(e.name === 'AbortError' ? 'Timed out' : e.message))
      .finally(() => setStatsLoading(false));
  }, [walletAddress]);

  // Traded-coins grid — one positions call gives every coin with PnL. Falls
  // back to the raw trades feed only if positions are unavailable.
  const [positionsMeta, setPositionsMeta] = useState({ total: 0, holding: 0 });
  const loadCoins = useCallback((silent = false) => {
    if (!walletAddress) return Promise.resolve();
    if (!silent) { setCoinsLoading(true); setCoins([]); }
    return fetchWalletPositions(walletAddress, { force: silent, limit: 200 })
      .then(({ positions, stats, total }) => {
        setPositionsMeta({ total: total || positions.length, holding: stats?.holding || positions.filter((p) => p.holding).length });
        setCoins(positions.map((p) => ({
          tx: p.mint,
          type: p.lastSell && p.lastSell >= (p.lastBuy || 0) ? 'sell' : 'buy',
          mint: p.mint,
          symbol: p.symbol,
          name: p.name,
          image: p.image,
          time: p.lastTrade,
          pnl: p.pnl?.total ?? null,
          holding: p.holding,
        })));
      })
      .catch(() => fetchJsonWithTimeout(getFullApiUrl(`/api/wallet/${walletAddress}/trades`))
        .then((d) => {
          const raw = d?.data?.trades || d?.trades || d?.data || [];
          const parsed = (Array.isArray(raw) ? raw : []).map(parseTrade).filter(Boolean);
          const seen = new Set();
          setCoins(parsed.filter((c) => (seen.has(c.mint) ? false : (seen.add(c.mint), true))));
        })
        .catch(() => setCoins([])))
      .finally(() => setCoinsLoading(false));
  }, [walletAddress]);

  useEffect(() => {
    let cancelled = false;
    setStats(getWalletAnalyticsSnapshot(walletAddress));
    Promise.resolve().then(() => { if (!cancelled) loadStats(); });
    return () => { cancelled = true; };
  }, [loadStats, walletAddress]);

  useEffect(() => {
    let cancelled = false;
    Promise.resolve().then(() => { if (!cancelled) loadCoins(); });
    return () => { cancelled = true; };
  }, [loadCoins]);

  useEffect(() => {
    if (walletAddress) warmWalletProfiles([walletAddress], { priority: true }).catch(() => {});
  }, [walletAddress]);

  // Pulling down from the top re-checks this wallet for new trades/stats.
  const { containerRef: pullRef, pullY, refreshing } = usePullToRefresh({
    onRefresh: () => Promise.all([loadStats(true), loadCoins(true)]),
    disabled: showAnalyticsModal || showRenameModal,
  });

  const handleTrackToggle = () => {
    if (tracked) {
      untrackWallet(walletAddress);
      setTracked(false);
      showToast('🗑️ Untracked wallet');
    } else {
      if (trackWallet(walletAddress)) {
        setTracked(true);
        showToast('✓ Tracking wallet');
      }
    }
  };

  const handleTrackWallet = () => {
    if (!tracked && trackWallet(walletAddress)) {
      setTracked(true);
    }
  };

  // Opt into copying: tracking a wallet enables copy-trade prompts by default.
  const handleCopyToggle = () => {
    if (!tracked) {
      if (trackWallet(walletAddress)) setTracked(true);
      return;
    }
    toggleCopyTrade(walletAddress);
  };

  const handleUntrack = () => {
    untrackWallet(walletAddress);
    setTracked(false);
  };

  const trading = stats?.trading || {};
  const pnl = stats?.pnl || {};
  const identity = stats?.identity || null;
  const anonAnimal = getAnonAnimal(walletAddress);
  const displayName = hostedProfile?.displayName || identity?.name || profileHint?.displayName || profileHint?.name || buildWalletName(walletAddress);
  const walletName = resolveWalletDisplayName(walletAddress, trackedWallet?.label, displayName);
  const latestCoin = coins[0] || null;

  const handleBellClick = async () => {
    if (!tracked) {
      const ok = trackWallet(walletAddress);
      if (!ok) return;
      setTracked(true);
    }

    const nextState = !notificationsEnabled;
    toggleNotifications(walletAddress, nextState);

    if (nextState) {
      const perm = await maybeEnableNotifications();
      if (perm === 'granted') {
        await sendPushNotification(
          '🔔 Wallet Notifications Enabled!',
          `You will receive instant push notifications whenever ${walletName} makes a trade.`
        );
        showToast('🔔 Push notifications enabled!');
      } else {
        showToast('Turn notifications on in Settings to get trade alerts');
        openNotificationSettings();
      }
    } else {
      showToast('🔕 Notifications turned off');
    }

    setRenameInput(walletName);
    setShowRenameModal(true);
  };

  const handleRenameClick = () => {
    setRenameInput(walletName);
    setShowRenameModal(true);
  };

  // ── Swipe-right to go back ────────────────────────────────────────────────
  // Shared gesture (hooks/useSwipeBack.js). This page allows the drag to start
  // anywhere, not just the screen edge.
  const swipeBack = useSwipeBack({
    onBack,
    enabled: !showAnalyticsModal && !showRenameModal,
    edgeWidth: 0,
    classPrefix: 'wpv',
  });
  const closeWithSlide = swipeBack.closeWithSlide;

  return (
    <div
      {...swipeBack.bind}
      ref={(el) => { swipeBack.ref.current = el; pullRef.current = el; }}
      className="wpv-root"
    >
      <div
        className={`wpv-ptr-indicator ${refreshing ? 'wpv-ptr-indicator--active' : ''}`}
        style={{ height: refreshing ? 44 : pullY }}
        aria-hidden="true"
      >
        <span
          className={`wpv-ptr-spinner ${refreshing ? 'wpv-ptr-spinner--spin' : ''}`}
          style={!refreshing ? { transform: `rotate(${Math.min(180, (pullY / 70) * 180)}deg)` } : undefined}
        />
      </div>
      <button className="wpv-back" onClick={closeWithSlide} title="Back" aria-label="Back">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
          <polyline points="15 18 9 12 15 6" />
        </svg>
      </button>

      {/* Header — mirrors ProfileView, with wallet stats in the name/bio slot */}
      <div className="pv-ig-header wpv-ig-header">
        <div className="pv-ig-top-row">
          <div className="pv-ig-avatar-wrap">
            {hostedProfile?.profilePicture ? (
              <img src={hostedProfile.profilePicture} alt="" className="pv-ig-avatar" />
            ) : (
              <div className="pv-ig-avatar-ph" style={{ background: gradientFor(walletAddress) }}>
                <AnimalSilhouetteAvatar address={walletAddress} />
              </div>
            )}
          </div>
          <button
            className="pv-ig-stats pv-ig-stats--clickable"
            onClick={() => setShowAnalyticsModal(true)}
            title="View full wallet analytics"
          >
            <div className="pv-ig-stat">
              <span className="pv-ig-stat-num">{statsLoading ? <span className="pv-ig-stat-skel" /> : formatNumber(trading.totalTrades)}</span>
              <span className="pv-ig-stat-label">Trades</span>
            </div>
            <div className="pv-ig-stat">
              <span className="pv-ig-stat-num">{statsLoading ? <span className="pv-ig-stat-skel" /> : formatNumber(trading.uniqueTokens)}</span>
              <span className="pv-ig-stat-label">Coins</span>
            </div>
            <div className="pv-ig-stat">
              <span className={`pv-ig-stat-num${!statsLoading && Number.isFinite(Number(stats?.winRate)) ? (Number(stats.winRate) >= 50 ? ' up' : '') : ''}`}>
                {statsLoading ? <span className="pv-ig-stat-skel" /> : (Number.isFinite(Number(stats?.winRate)) ? `${Number(stats.winRate).toFixed(0)}%` : '—')}
              </span>
              <span className="pv-ig-stat-label">Win rate</span>
            </div>
          </button>
        </div>

        <div className="wpv-name-title-row">
          <h2 className="wpv-name-heading pv-ig-display-name pv-ig-display-name--lg">{walletName}</h2>
          <button
            type="button"
            className={`wpv-pencil-btn ${notificationsEnabled ? 'active' : 'locked'}`}
            onClick={handleRenameClick}
            title={notificationsEnabled ? 'Rename Wallet' : 'Turn on notifications to rename this wallet'}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M17 3a2.85 2.85 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
            </svg>
          </button>
        </div>

        <div className="wpv-addr-row">
          <a
            className="pv-ig-addr-chip"
            href={`https://solscan.io/account/${walletAddress}`}
            target="_blank"
            rel="noopener noreferrer"
            title="View on Solscan"
          >
            @{shortAddr(walletAddress)}
          </a>
          {latestCoin && (
            <span className="pv-ig-meta-dot">· last trade {shortAgo(latestCoin.time)} ago</span>
          )}
        </div>

        {/* The wallet's own Moonfeed bio, when they've written one */}
        {hostedProfile?.bio && (
          <p className="pv-ig-bio wpv-hosted-bio">{hostedProfile.bio}</p>
        )}

        {/* All-time PnL strip — realized vs theoretical (open positions) */}
        <div className="pv-ig-pnl-strip">
          {statsLoading ? (
            <span className="pv-ig-pnl-chip pv-ig-pnl-chip--loading" />
          ) : Number.isFinite(Number(pnl.total)) || Number.isFinite(Number(pnl.realized)) ? (
            <>
              <span className={`pv-ig-pnl-chip ${Number(pnl.total ?? pnl.realized) >= 0 ? 'up' : 'down'}`}>
                {formatCurrency(pnl.total ?? pnl.realized)}
                <small>all-time</small>
              </span>
              <span className="pv-ig-pnl-detail">
                <b className={Number(pnl.realized) >= 0 ? 'up' : 'down'}>{formatCurrency(pnl.realized)}</b> realized
                {Number.isFinite(Number(pnl.unrealized)) && Number(pnl.unrealized) !== 0 && (
                  <> · <b className={Number(pnl.unrealized) >= 0 ? 'up' : 'down'}>{formatCurrency(pnl.unrealized)}</b> open</>
                )}
              </span>
            </>
          ) : (
            <span className="pv-ig-pnl-detail">{statsError ? 'Analytics unavailable' : 'No PnL history yet'}</span>
          )}
        </div>

        {/* Actions row */}
        <div className="pv-ig-actions">
          <button
            className={`pv-ig-btn ${tracked ? 'pv-ig-btn--edit' : 'pv-ig-btn--primary'} wpv-track-action ${tracked ? 'wpv-track-action--on' : ''}`}
            onClick={handleTrackToggle}
          >
            {tracked ? 'Following' : 'Follow'}
          </button>
          <button
            className="pv-ig-btn pv-ig-btn--edit"
            onClick={() => latestCoin && onOpenPosition?.(walletAddress, latestCoin.mint, { displayName: walletName })}
            disabled={!latestCoin}
            title={latestCoin ? `View their latest ${latestCoin.symbol} position on the chart` : 'No recent trades'}
          >
            Latest trade
          </button>
          <button
            type="button"
            className={`pv-ig-btn pv-ig-btn--icon wpv-bell-action-btn ${notificationsEnabled ? 'wpv-bell-action--on' : ''}`}
            onClick={handleBellClick}
            title={notificationsEnabled ? 'Notifications ON' : 'Turn on push notifications'}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
              <path d="M13.73 21a2 2 0 0 1-3.46 0" />
              {!notificationsEnabled && <line x1="2" y1="2" x2="22" y2="22" />}
            </svg>
          </button>
        </div>

        {tracked && !copyHintDismissed && (
          <div className="wpv-copy-hint">
            <span className="wpv-copy-hint-text">
              {copyEnabled
                ? "You'll get a prompt to mirror this trader's next Jupiter swap."
                : 'Copy trading paused — tap Resume to get prompts again.'}
            </span>
            <button
              className="wpv-copy-dismiss"
              onClick={() => setCopyHintDismissed(true)}
              title="Dismiss"
              aria-label="Dismiss copy trading message"
            >
              ×
            </button>
          </div>
        )}
      </div>

      {/* Coins feed — IG-style grid, PnL on every tile */}
      <div className="pct-section-label">
        <span><b>Coins traded</b>{positionsMeta.total ? ` · ${formatNumber(positionsMeta.total)}` : ''}</span>
        {positionsMeta.holding > 0 && <small>{positionsMeta.holding} open</small>}
      </div>
      <div className="wpv-feed">
        {coinsLoading ? (
          <div className="pct-grid">
            {Array.from({ length: 9 }, (_, i) => <ProfileCoinTileSkeleton key={i} />)}
          </div>
        ) : coins.length === 0 ? (
          <div className="wpv-empty">
            <span className="wpv-empty-icon">🪙</span>
            <p>No traded coins found</p>
          </div>
        ) : (
          <div className="pct-grid">
            {coins.map((c) => (
              <ProfileCoinTile
                key={c.tx}
                mint={c.mint}
                symbol={c.symbol}
                image={c.image}
                pnlUsd={Number.isFinite(c.pnl) ? c.pnl : null}
                holding={Boolean(c.holding)}
                badge={c.type}
                meta={c.time ? shortAgo(c.time) : null}
                onClick={() => onCoinClick?.({
                  mintAddress: c.mint,
                  address: c.mint,
                  symbol: c.symbol,
                  name: c.name || c.symbol,
                  image: c.image,
                })}
              />
            ))}
          </div>
        )}
      </div>

      <div className="wpv-footer">Data from Solana Tracker</div>

      {/* Full wallet analytics — opened by tapping the Trades/Tokens/Win Rate stats. */}
      {showAnalyticsModal && (
        <div className="wpv-analytics-backdrop" onClick={() => setShowAnalyticsModal(false)}>
          <div className="wpv-analytics-modal" onClick={(e) => e.stopPropagation()}>
            <div className="wpv-analytics-header">
              <span>Wallet Analytics</span>
              <button
                className="wpv-analytics-close"
                onClick={() => setShowAnalyticsModal(false)}
                title="Close"
                aria-label="Close"
              >
                ×
              </button>
            </div>
            {statsLoading ? (
              <div className="wpv-metrics-loading">
                <div className="wpv-spinner" />
                <span>Loading analytics…</span>
              </div>
            ) : stats ? (
              <div className="wpv-metrics">
                <div className="wpv-metric-group">
                  <div className="wpv-metric-group-title">Performance</div>
                  <div className="wpv-metric-grid">
                    <div className="wpv-metric">
                      <span className="wpv-metric-label">Realized PnL</span>
                      <span className={`wpv-metric-value ${(pnl.realized ?? 0) >= 0 ? 'pos' : 'neg'}`}>{formatCurrency(pnl.realized)}</span>
                    </div>
                    <div className="wpv-metric">
                      <span className="wpv-metric-label">Win Rate</span>
                      <span className="wpv-metric-value">{formatPercent(stats.winRate)}</span>
                    </div>
                    <div className="wpv-metric">
                      <span className="wpv-metric-label">ROI</span>
                      <span className={`wpv-metric-value ${(stats.roi ?? 0) >= 0 ? 'pos' : 'neg'}`}>{formatPercent(stats.roi)}</span>
                    </div>
                    <div className="wpv-metric">
                      <span className="wpv-metric-label">Avg Hold</span>
                      <span className="wpv-metric-value">{formatHold(stats.avgHoldTimeSecs)}</span>
                    </div>
                  </div>
                </div>

                <div className="wpv-metric-group">
                  <div className="wpv-metric-group-title">PnL Overview</div>
                  <div className="wpv-metric-grid">
                    <div className="wpv-metric">
                      <span className="wpv-metric-label">Invested</span>
                      <span className="wpv-metric-value">{formatCurrency(pnl.invested)}</span>
                    </div>
                    <div className="wpv-metric">
                      <span className="wpv-metric-label">Proceeds</span>
                      <span className="wpv-metric-value">{formatCurrency(pnl.proceeds)}</span>
                    </div>
                    <div className="wpv-metric">
                      <span className="wpv-metric-label">Unrealized</span>
                      <span className={`wpv-metric-value ${(pnl.unrealized ?? 0) >= 0 ? 'pos' : 'neg'}`}>{formatCurrency(pnl.unrealized)}</span>
                    </div>
                    <div className="wpv-metric">
                      <span className="wpv-metric-label">Open / Closed</span>
                      <span className="wpv-metric-value">{formatNumber(trading.activePositions)} / {formatNumber(trading.closedPositions)}</span>
                    </div>
                  </div>
                </div>
              </div>
            ) : null}

            {statsError && !statsLoading && (
              <div className="wpv-error">Couldn't load full analytics for this wallet.</div>
            )}
          </div>
        </div>
      )}

      {/* Toast popup */}
      {toastMsg && <div className="wpv-toast">{toastMsg}</div>}

      {/* Rename & Notifications Modal */}
      {showRenameModal && (
        <div className="wpv-modal-overlay" onClick={() => setShowRenameModal(false)}>
          <div className="wpv-modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="wpv-modal-header">
              <div className="wpv-modal-title-wrap">
                <span className="wpv-modal-icon"><BellIcon size={18} /></span>
                <h3>Wallet Notifications & Name</h3>
              </div>
              <button type="button" className="wpv-modal-close" onClick={() => setShowRenameModal(false)}>×</button>
            </div>

            <div className="wpv-modal-body">
              <div className="wpv-notif-status-box">
                <div className="wpv-notif-info">
                  <span className="wpv-notif-badge-icon"><BellIcon off={!notificationsEnabled} /></span>
                  <div>
                    <div className="wpv-notif-title">
                      Trade Notifications: <strong>{notificationsEnabled ? 'Active' : 'Disabled'}</strong>
                    </div>
                    <div className="wpv-notif-desc">
                      {notificationsEnabled
                        ? 'Push notifications are enabled for this wallet.'
                        : 'Enable notifications to receive trade alerts and rename.'}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  className={`wpv-notif-toggle-btn ${notificationsEnabled ? 'on' : 'off'}`}
                  onClick={async () => {
                    if (!tracked) {
                      setTracked(trackWallet(walletAddress));
                    }
                    const next = !notificationsEnabled;
                    toggleNotifications(walletAddress, next);
                    if (next) {
                      const perm = await maybeEnableNotifications();
                      if (perm === 'granted') {
                        await sendPushNotification(
                          '🔔 Wallet Notifications Enabled!',
                          `You will receive instant push notifications whenever ${renameInput || walletName} makes a trade.`
                        );
                        showToast('Push notifications enabled!');
                      } else {
                        showToast('Turn notifications on in Settings to get trade alerts');
                        openNotificationSettings();
                      }
                    } else {
                      showToast('Notifications disabled');
                    }
                  }}
                >
                  {notificationsEnabled ? 'Disable' : 'Enable'}
                </button>
              </div>

              {notificationsEnabled && (
                <button
                  type="button"
                  className="wpv-test-push-btn"
                  onClick={async () => {
                    await sendPushNotification(
                      '🔔 Test Trade Alert',
                      `Push notifications active for ${renameInput || walletName}!`
                    );
                    showToast('Test push notification sent!');
                  }}
                >
                  <SendIcon /> Send Test Push Notification
                </button>
              )}

              <div className="wpv-rename-section">
                <label className="wpv-rename-label">
                  Custom Wallet Name
                </label>
                {!notificationsEnabled ? (
                  <div className="wpv-rename-locked-hint">
                    <LockIcon /> Renaming is only allowed when push notifications are turned ON for this wallet.
                  </div>
                ) : (
                  <div className="wpv-rename-unlocked-hint">
                    <PencilIcon size={12} /> Name saves with your profile & syncs across devices.
                  </div>
                )}
                <input
                  type="text"
                  className="wpv-rename-input"
                  value={renameInput}
                  onChange={(e) => setRenameInput(e.target.value)}
                  placeholder="e.g. Whale Trader #1"
                  disabled={!notificationsEnabled}
                />
              </div>
            </div>

            <div className="wpv-modal-footer">
              <button
                type="button"
                className="wpv-modal-save-btn"
                disabled={!notificationsEnabled || !renameInput.trim()}
                onClick={() => {
                  if (renameInput.trim()) {
                    updateWalletLabel(walletAddress, renameInput.trim());
                    showToast('✅ Wallet name saved!');
                    setShowRenameModal(false);
                  }
                }}
              >
                Save Wallet Name
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default WalletProfileView;
