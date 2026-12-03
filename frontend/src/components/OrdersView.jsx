import React, { useState, useEffect, useMemo } from 'react';
import { useWallet as useJupiterWallet } from '@jup-ag/wallet-adapter';
import { UnifiedWalletButton } from '@jup-ag/wallet-adapter';
import WalletConnectOnboarding, { useWalletConnectOnboarding } from './WalletConnectOnboarding';
import WalletSwitcher from './WalletSwitcher';
import TradePnlBar, { formatPct } from './TradePnlBar';
import { fetchWalletPositions } from '../utils/walletPositions';
import { useActiveWalletIdentity } from '../hooks/useWalletView';
import { getFullApiUrl } from '../config/api';
import { calculateOpenPosition, getTransactions, deleteTransaction, storeTransaction, clearTransactions, rescaleTokenTransactions } from '../utils/transactionStorage';
import { useDemoMode } from '../contexts/DemoModeContext';
import { computeFillStats, getSolUsdPrice } from '../utils/orderFillTracking';
import { fetchTriggerOrdersV2, cancelTriggerOrderV2, ensureTriggerAuth } from '../utils/triggerOrdersV2';
import { fetchSoftOrders, cancelSoftOrder } from '../utils/softOrders';
import { executeInstantSell } from '../utils/instantTrade';
import { useSolanaTransactions } from '../hooks/useSolanaTransactions.jsx';
import OrderDetailView from './OrderDetailView';
import CautionTapeBanner from './CautionTapeBanner';
import { getOrderSwaps, getHistorySeenTs, markHistorySeen, countUnseenOrderSwaps, timeAgo, ORDER_SWAPS_CHANGED } from '../utils/orderSwapLog';
import './OrdersView.css';

// Per-wallet holdings cache (stale-while-revalidate) so the Holdings tab
// renders instantly on revisit instead of showing a spinner every time.
// localStorage (not sessionStorage) so it also survives app cold starts.
const HOLDINGS_CACHE_PREFIX = 'ordersView.holdings.v4.';
const HOLDINGS_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const toTimestampMs = (value) => {
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) return numeric < 1e12 ? numeric * 1000 : numeric;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
};
const readHoldingsCache = (walletAddress) => {
  try {
    const raw = localStorage.getItem(HOLDINGS_CACHE_PREFIX + walletAddress);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.list)) return null;
    if (Date.now() - (parsed.ts || 0) > HOLDINGS_CACHE_MAX_AGE_MS) return null;
    return parsed.list;
  } catch {
    return null;
  }
};
const writeHoldingsCache = (walletAddress, list) => {
  try {
    localStorage.setItem(HOLDINGS_CACHE_PREFIX + walletAddress, JSON.stringify({ ts: Date.now(), list }));
  } catch { /* storage full / private mode — non-fatal */ }
};

// Token program IDs whose accounts hold the wallet's balances
const SPL_TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const HOLDINGS_RPC_ENDPOINTS = [
  'https://mainnet.helius-rpc.com/?api-key=05a97104-cba1-4284-aed6-e0ad21af8b33',
  'https://rpc.ankr.com/solana',
  'https://api.mainnet-beta.solana.com'
];
const RPC_TIMEOUT_MS = 8000;
const RPC_HEDGE_DELAY_MS = 1800;

// One batched JSON-RPC POST for both token programs. Avoids pulling in the
// heavy @solana/web3.js chunk and gives us a hard timeout via AbortController.
const fetchTokenAccountsViaRpc = async (rpcUrl, owner, signal) => {
  const body = [SPL_TOKEN_PROGRAM, TOKEN_2022_PROGRAM].map((programId, i) => ({
    jsonrpc: '2.0',
    id: i,
    method: 'getTokenAccountsByOwner',
    params: [owner, { programId }, { encoding: 'jsonParsed' }]
  }));
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), RPC_TIMEOUT_MS);
  if (signal) signal.addEventListener('abort', () => controller.abort(), { once: true });
  try {
    const res = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    if (!res.ok) throw new Error(`RPC ${res.status}`);
    const json = await res.json();
    const responses = Array.isArray(json) ? json : [json];
    const accounts = [];
    let sawResult = false;
    for (const entry of responses) {
      if (!entry?.result?.value) continue;
      sawResult = true;
      accounts.push(...entry.result.value);
    }
    if (!sawResult) throw new Error('RPC returned no result');
    return accounts;
  } finally {
    clearTimeout(timeout);
  }
};

// Hedged request: try the primary endpoint, and only if it is slow start the
// fallbacks alongside it. First success wins instead of waiting out a stall.
const loadTokenAccounts = async (owner) => {
  const controller = new AbortController();
  const attempts = HOLDINGS_RPC_ENDPOINTS.map((url, i) => (
    new Promise((resolve, reject) => {
      const start = () => fetchTokenAccountsViaRpc(url, owner, controller.signal).then(resolve, reject);
      if (i === 0) start();
      else setTimeout(start, RPC_HEDGE_DELAY_MS * i);
    })
  ));
  try {
    const accounts = await Promise.any(attempts);
    return accounts;
  } finally {
    controller.abort();
  }
};

const holdingFormatNumber = (num) => {
  if (!num) return '0';
  if (num >= 1e6) return `${(num / 1e6).toFixed(2)}M`;
  if (num >= 1e3) return `${(num / 1e3).toFixed(2)}K`;
  return num < 1 ? num.toFixed(4) : num.toFixed(2);
};

const holdingFormatUsd = (num) => {
  if (num === null || num === undefined) return '—';
  const v = Number(num);
  if (!isFinite(v)) return '—';
  if (v === 0) return '$0.00';
  if (Math.abs(v) < 0.000001) return `$${v.toExponential(2)}`;
  if (Math.abs(v) < 0.0001) return `$${v.toFixed(7)}`;
  if (Math.abs(v) < 0.01) return `$${v.toFixed(6)}`;
  if (Math.abs(v) < 1) return `$${v.toFixed(4)}`;
  return `$${v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

const holdingFormatSol = (num) => {
  const v = Number(num);
  if (!(v > 0)) return null;
  return v >= 1 ? v.toFixed(3) : Number(v.toPrecision(3)).toString();
};

// Per-transaction PnL for the history list. Walks each mint's swaps in time
// order keeping a running average cost (SOL per token):
//   • sell → realized % = proceeds vs the average cost of the tokens sold
//   • buy  → still holding: unrealized % vs the live price of that holding;
//            position closed: the mint's overall realized % (status 'closed')
// Returns Map<signature, { pct, usd, status }>.
const computeHistoryPnl = (transactions, holdings, solUsdPrice) => {
  const out = new Map();
  const byMint = new Map();
  for (const tx of transactions || []) {
    const mint = tx.tokenMint || tx.outputMint;
    if (!mint) continue;
    if (!byMint.has(mint)) byMint.set(mint, []);
    byMint.get(mint).push(tx);
  }
  const holdingByMint = new Map((holdings || []).map((h) => [h.mint, h]));
  const sortTs = (tx) => Number(tx.timestamp < 1e12 ? tx.timestamp * 1000 : tx.timestamp) || 0;

  for (const [mint, list] of byMint) {
    const ordered = [...list].sort((a, b) => sortTs(a) - sortTs(b));
    let qty = 0;
    let costSol = 0;
    let totalCostSol = 0;
    let totalProceedsSol = 0;
    const buys = [];
    for (const tx of ordered) {
      const key = tx.signature || tx.id;
      if (tx.type === 'sell') {
        const sold = Number(tx.inputAmount) || 0;
        const proceeds = Number(tx.outputAmount) || 0;
        totalProceedsSol += proceeds;
        const avg = qty > 0 ? costSol / qty : 0;
        const costOfSold = avg > 0 ? Math.min(sold, qty) * avg : 0;
        if (costOfSold > 0) {
          out.set(key, { pct: ((proceeds - costOfSold) / costOfSold) * 100, usd: (proceeds - costOfSold) * solUsdPrice, status: 'closed' });
        } else {
          out.set(key, { pct: null, usd: null, status: 'closed' });
        }
        qty = Math.max(0, qty - sold);
        costSol = Math.max(0, costSol - costOfSold);
      } else {
        const got = Number(tx.outputAmount) || 0;
        const paid = Number(tx.inputAmount) || 0;
        qty += got;
        costSol += paid;
        totalCostSol += paid;
        buys.push(tx);
      }
    }
    const holding = holdingByMint.get(mint);
    const stillHolding = holding && Number(holding.amount) > 0 && Number(holding.currentValueUsd) >= 1;
    for (const tx of buys) {
      const key = tx.signature || tx.id;
      const got = Number(tx.outputAmount) || 0;
      const paid = Number(tx.inputAmount) || 0;
      if (stillHolding) {
        const entryUsd = Number(tx.pricePerTokenUsd) > 0 ? Number(tx.pricePerTokenUsd) : (got > 0 ? (paid / got) * solUsdPrice : 0);
        const now = Number(holding.priceUsd) || 0;
        if (entryUsd > 0 && now > 0) {
          out.set(key, { pct: ((now - entryUsd) / entryUsd) * 100, usd: (now - entryUsd) * got, status: 'open' });
        } else {
          out.set(key, { pct: null, usd: null, status: 'open' });
        }
      } else if (totalCostSol > 0 && totalProceedsSol > 0) {
        out.set(key, { pct: ((totalProceedsSol - totalCostSol) / totalCostSol) * 100, usd: (totalProceedsSol - totalCostSol) * solUsdPrice, status: 'closed' });
      } else {
        out.set(key, { pct: null, usd: null, status: totalProceedsSol > 0 ? 'closed' : 'open' });
      }
    }
  }
  return out;
};

// One holding row. Split out so each row can run the same live price reader the
// collapsed coin card uses (server-pushed 'price' mode, no Helius credits) —
// value, PnL and the sell-target progress bar all tick in real time.
const HoldingCard = ({ item, live, stopOrder, takeProfitOrder, viewingInstant, cashingOut, cashoutError, solUsdPrice, onOpen, onCashout, isDust = false, hidden = false, onToggleHidden }) => {
  const { livePrice } = useSolanaTransactions(item.mint, live, 'price');
  const priceNow = Number(livePrice) > 0 ? Number(livePrice) : (Number(item.priceUsd) || 0);

  const entryPrice = Number(item.costBasisUsd) || 0;
  const currentValueUsd = item.amount * priceNow;
  const investedUsd = Number(item.totalBoughtUsd) || 0;
  const pnlUsd = investedUsd > 0 ? currentValueUsd - investedUsd : null;
  const pnlPct = investedUsd > 0 ? ((currentValueUsd - investedUsd) / investedUsd) * 100 : null;
  const entrySol = holdingFormatSol(item.costBasisSol || (solUsdPrice > 0 ? entryPrice / solUsdPrice : 0));
  const nowSol = holdingFormatSol(solUsdPrice > 0 ? priceNow / solUsdPrice : 0);

  const crashDrop = (Number.isFinite(item.priceChangeM5) && item.priceChangeM5 <= -15)
    ? { pct: item.priceChangeM5, window: '5m' }
    : (Number.isFinite(item.priceChangeH1) && item.priceChangeH1 <= -30)
      ? { pct: item.priceChangeH1, window: '1h' }
      : null;

  // Universal PnL bar: entry at the centre, gains fill right, losses left.
  // Stop / take-profit orders (when set) appear as ticks at their % from entry.
  const stopPrice = Number(stopOrder?.triggerPriceUsd) || 0;
  const takeProfitPrice = Number(takeProfitOrder?.triggerPriceUsd) || 0;
  const pctFromEntry = (price) => (entryPrice > 0 && price > 0 ? ((price - entryPrice) / entryPrice) * 100 : null);
  const stopPct = stopPrice > 0 ? pctFromEntry(stopPrice) : null;
  const takeProfitPct = takeProfitPrice > 0 ? pctFromEntry(takeProfitPrice) : null;
  const maxed = Number.isFinite(pnlPct) && pnlPct >= Math.max(100, takeProfitPct || 0);

  return (
    <div
      className={`holding-card${crashDrop ? ' crashing' : ''}${item.banner ? ' has-banner' : ''}${isDust ? ' is-dust' : ''}`}
      onClick={onOpen}
    >
      {item.banner && (
        <>
          <img src={item.banner} alt="" className="holding-card-bg" onError={(e) => { e.target.style.display = 'none'; }} />
          <div className="holding-card-bg-overlay" />
        </>
      )}
      <div className="holding-card-body">
        <div className="holding-card-main">
          <div className="holding-card-left">
            {item.image ? (
              <img src={item.image} alt={item.symbol} className="holding-token-img" onError={(e) => { e.target.style.display = 'none'; }} />
            ) : (
              <div className="holding-token-img-ph">{(item.symbol || '?').slice(0, 2).toUpperCase()}</div>
            )}
            <div className="holding-token-info">
              <div className="holding-token-symbol">${item.symbol}</div>
              <div className="holding-token-name">{item.name}</div>
              {crashDrop && (
                <div className="holding-crash-badge">
                  Crashing {crashDrop.pct.toFixed(1)}% ({crashDrop.window})
                </div>
              )}
            </div>
          </div>
          <div className="holding-card-right">
            <div className="holding-value-usd">{holdingFormatUsd(currentValueUsd)}</div>
            {pnlPct !== null && (
              <div className={`holding-pnl ${pnlPct >= 0 ? 'pos' : 'neg'}`}>
                {pnlPct >= 0 ? '+' : ''}{pnlPct.toFixed(1)}%
                {pnlUsd !== null && (
                  <span className="holding-pnl-usd">{pnlUsd >= 0 ? '+' : '−'}{holdingFormatUsd(Math.abs(pnlUsd))}</span>
                )}
              </div>
            )}
          </div>
        </div>

        <div className="holding-detail-grid">
          <div className="holding-detail-cell">
            <span className="holding-detail-label" title={item.entrySource === 'chain' ? 'Average cost from this wallet\'s on-chain buys' : undefined}>Entry{item.entrySource === 'chain' ? ' · avg' : ''}</span>
            <span className="holding-detail-val">
              {entryPrice > 0 ? holdingFormatUsd(entryPrice) : '—'}
              {entrySol && <span className="holding-detail-paren">({entrySol} SOL)</span>}
            </span>
          </div>
          <div className="holding-detail-cell">
            <span className="holding-detail-label">Now</span>
            <span className={`holding-detail-val${entryPrice > 0 && priceNow > 0 ? (priceNow >= entryPrice ? ' pos' : ' neg') : ''}`}>
              {holdingFormatUsd(priceNow)}
              {nowSol && <span className="holding-detail-paren">({nowSol} SOL)</span>}
            </span>
          </div>
          <div className="holding-detail-cell">
            <span className="holding-detail-label">Invested</span>
            <span className="holding-detail-val">
              {investedUsd > 0 ? holdingFormatUsd(investedUsd) : '—'}
              {item.totalCostSol > 0 && <span className="holding-detail-sub">{item.totalCostSol.toFixed(3)} SOL</span>}
            </span>
          </div>
          <div className="holding-detail-cell">
            <span className="holding-detail-label">Holding</span>
            <span className="holding-detail-val">
              {holdingFormatNumber(item.amount)}
              <span className="holding-detail-sub">{item.symbol}</span>
            </span>
          </div>
        </div>

        <div className="holding-pnl-block">
          <div className="holding-pnl-headline-row">
            <span className={`tpb-headline tpb-headline--${pnlPct === null ? 'flat' : pnlPct > 0 ? 'up' : pnlPct < 0 ? 'down' : 'flat'}`}>
              <span className="tpb-headline-pct">{pnlPct === null ? '—' : formatPct(pnlPct)}</span>
              {pnlUsd !== null && <span className="tpb-headline-usd">{pnlUsd >= 0 ? '+' : '−'}{holdingFormatUsd(Math.abs(pnlUsd))}</span>}
              {maxed && <span className="tpb-headline-tag maxed">🚀 Maxed</span>}
            </span>
            <span className="holding-pnl-targets">
              {stopOrder && <span className="holding-pnl-target stop">Stop {formatPct(stopPct)} · {holdingFormatUsd(stopPrice)}</span>}
              {takeProfitOrder && <span className="holding-pnl-target tp">Target {formatPct(takeProfitPct)} · {holdingFormatUsd(takeProfitPrice)}</span>}
            </span>
          </div>
          <TradePnlBar pnlPct={pnlPct} stopPct={stopPct} takeProfitPct={takeProfitPct} status="open" />
        </div>

        <div className="holding-actions-row">
          <button
            type="button"
            className="holding-cashout-btn"
            disabled={cashingOut === item.mint || !(currentValueUsd > 0) || isDust}
            onClick={(e) => {
              e.stopPropagation();
              onCashout();
            }}
            title={isDust ? 'Too small to sell — the swap would cost more than it returns' : undefined}
          >
            {cashingOut === item.mint
              ? 'Selling…'
              : isDust
                ? 'Dust — nothing to cash out'
                : viewingInstant
                  ? `Cash out ${holdingFormatUsd(currentValueUsd)}`
                  : `Sell ${item.symbol}`}
          </button>
          {onToggleHidden && (
            <button
              type="button"
              className={`holding-hide-btn${hidden ? ' holding-hide-btn--on' : ''}`}
              onClick={(e) => { e.stopPropagation(); onToggleHidden(); }}
              title={hidden ? 'Show this coin again' : 'Hide this coin from Holdings'}
              aria-label={hidden ? 'Unhide holding' : 'Hide holding'}
            >
              {hidden ? (
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" /><circle cx="12" cy="12" r="3" /></svg>
              ) : (
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24" /><line x1="1" y1="1" x2="23" y2="23" /></svg>
              )}
            </button>
          )}
        </div>
        {cashoutError?.mint === item.mint && (
          <div className="holding-cashout-error">{cashoutError.message}</div>
        )}
      </div>
    </div>
  );
};

const OrdersView = ({ onCoinClick, onTradeClick }) => {
  // Use Jupiter Wallet Kit adapter for universal wallet connection
  const jupiterWallet = useJupiterWallet();
  const { isDemoMode, demoPublicKey, disableDemoMode } = useDemoMode();
  // Wallet identity (main connected wallet vs the ⚡ trading wallet) comes from
  // the single shared resolver so this page, Profile and the feed never
  // disagree about who is signed in. `identityReady === false` while the
  // adapter auto-reconnects or the trading wallet is still loading.
  const identity = useActiveWalletIdentity({ demoPublicKey: isDemoMode ? demoPublicKey : null });
  const { viewingInstant, publicKey, connected, ready: identityReady, instantWallet, mainAddress, mainConnecting, setMode: setWalletViewMode } = identity;
  const basePublicKey = isDemoMode ? demoPublicKey : jupiterWallet.publicKey;
  const signTransaction = jupiterWallet.signTransaction;
  const { openWalletConnect } = useWalletConnectOnboarding();

  // Switching to "main": reconnect the remembered adapter silently; only open
  // onboarding when there is genuinely nothing to reconnect.
  const handleWalletViewChange = (next) => {
    if (isDemoMode) { setWalletViewMode(next); return; }
    identity.switchTo(next, { onNeedsConnect: openWalletConnect });
  };
  const [orders, setOrders] = useState([]);
  const [transactions, setTransactions] = useState([]);
  const [loadingOrders, setLoadingOrders] = useState(false);
  const [loadingTransactions, setLoadingTransactions] = useState(false);
  const [ordersError, setOrdersError] = useState(null);
  const [statusFilter, setStatusFilter] = useState('holdings'); // 'holdings' | 'active' | 'history'
  const [orderSwapLog, setOrderSwapLog] = useState(() => getOrderSwaps());
  const [unseenSwapCount, setUnseenSwapCount] = useState(() => countUnseenOrderSwaps());
  const [historySeenAtOpen, setHistorySeenAtOpen] = useState(() => getHistorySeenTs());
  const statusFilterRef = React.useRef(statusFilter);
  statusFilterRef.current = statusFilter;
  const [holdings, setHoldings] = useState([]);
  // Dust (< $1 or unpriced) is folded away by default; users can also hide
  // individual coins — persisted per wallet so liquidated positions stay gone.
  const [showDust, setShowDust] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
  const [hiddenMints, setHiddenMints] = useState(() => new Set());
  const [loadingHoldings, setLoadingHoldings] = useState(false);
  const [holdingsError, setHoldingsError] = useState(null);
  const [activeSoftOrders, setActiveSoftOrders] = useState([]);
  const [cashingOut, setCashingOut] = useState(null); // mint of the holding being instant-sold
  const [cashoutError, setCashoutError] = useState(null); // { mint, message }
  const [cancellingOrder, setCancellingOrder] = useState(null);
  const [showLimitOrderInfo, setShowLimitOrderInfo] = useState(false);
  const [activeSection, setActiveSection] = useState('orders'); // 'orders' or 'transactions'
  const [selectedOrder, setSelectedOrder] = useState(null); // history order clicked for action popup
  const [orderDetailOrder, setOrderDetailOrder] = useState(null); // active order clicked -> full chart+cancel page
  // Map of tokenMint -> banner URL fetched directly from Dexscreener
  const [coinBanners, setCoinBanners] = useState(new Map());
  // Map of tokenMint -> { symbol, name } for client-side enrichment of address-like symbols
  const [enrichedTokenMeta, setEnrichedTokenMeta] = useState(new Map());
  const [solUsdPrice, setSolUsdPrice] = useState(150);
  // Trigger V2 orders are wallet-private: they need a one-time wallet signature
  // (24h JWT). Never prompted automatically — the user taps "Sign in".
  const [needsV2Auth, setNeedsV2Auth] = useState(false);
  const [unlockingV2, setUnlockingV2] = useState(false);

  // Keep a live-ish SOL/USD price around for converting filled-order values to USD
  useEffect(() => {
    getSolUsdPrice().then(setSolUsdPrice);
  }, []);

  const historyPnl = useMemo(() => computeHistoryPnl(transactions, holdings, solUsdPrice), [transactions, holdings, solUsdPrice]);


  // Horizontal swipe moves between the Holdings / Orders / History tabs, with the
  // page following the finger and sliding out/in on commit.
  const TAB_ORDER = ['holdings', 'active', 'history'];
  const SLIDE_MS = 190;
  const pagesRef = React.useRef(null);
  const swipeRef = React.useRef(null);
  const slideTimersRef = React.useRef([]);
  const [dragX, setDragX] = useState(0);
  const [slidePhase, setSlidePhase] = useState('idle'); // idle | drag | settle | jump

  const pushTimer = (fn, ms) => {
    const id = setTimeout(fn, ms);
    slideTimersRef.current.push(id);
    return id;
  };

  useEffect(() => () => slideTimersRef.current.forEach(clearTimeout), []);

  const pageWidth = () => pagesRef.current?.offsetWidth || window.innerWidth || 1;

  const settleBack = () => {
    setSlidePhase('settle');
    setDragX(0);
    pushTimer(() => setSlidePhase('idle'), SLIDE_MS);
  };

  // Slide the current page out in `dir`, swap tabs, then slide the new one in.
  const animateToTab = (target, dir) => {
    const width = pageWidth();
    setSlidePhase('settle');
    setDragX(-dir * width);
    pushTimer(() => {
      setStatusFilter(target);
      setSlidePhase('jump');
      setDragX(dir * width);
      pushTimer(() => {
        setSlidePhase('settle');
        setDragX(0);
        pushTimer(() => setSlidePhase('idle'), SLIDE_MS);
      }, 20);
    }, SLIDE_MS);
  };

  const selectTab = (target) => {
    if (target === statusFilter) return;
    const dir = TAB_ORDER.indexOf(target) > TAB_ORDER.indexOf(statusFilter) ? 1 : -1;
    animateToTab(target, dir);
  };

  const handlePageTouchStart = (e) => {
    if (slidePhase === 'settle' || slidePhase === 'jump') return;
    const t = e.touches?.[0];
    swipeRef.current = t ? { x: t.clientX, y: t.clientY, axis: null } : null;
  };

  const handlePageTouchMove = (e) => {
    const start = swipeRef.current;
    const t = e.touches?.[0];
    if (!start || !t) return;
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;
    if (!start.axis) {
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      start.axis = Math.abs(dx) > Math.abs(dy) * 1.2 ? 'x' : 'y';
      if (start.axis === 'x') setSlidePhase('drag');
    }
    if (start.axis !== 'x') return;
    const idx = TAB_ORDER.indexOf(statusFilter);
    const atEdge = (dx < 0 && idx === TAB_ORDER.length - 1) || (dx > 0 && idx === 0);
    setDragX(atEdge ? dx * 0.28 : dx);
  };

  const handlePageTouchEnd = () => {
    const start = swipeRef.current;
    swipeRef.current = null;
    if (!start || start.axis !== 'x') return;
    const idx = TAB_ORDER.indexOf(statusFilter);
    const dir = dragX < 0 ? 1 : -1;
    const target = TAB_ORDER[idx + dir];
    if (target && Math.abs(dragX) > Math.min(90, pageWidth() * 0.25)) {
      animateToTab(target, dir);
    } else {
      settleBack();
    }
  };


  // Fetch orders or holdings when wallet connects or filter changes
  useEffect(() => {
    const setupOrders = async () => {
      if (connected && publicKey) {
        if (statusFilter === 'holdings') {
          await fetchHoldings();
          await fetchTransactions();
          await fetchHoldings(true);
        } else {
          fetchOrders();
          fetchTransactions();
        }
      } else {
        setOrders([]);
        setTransactions([]);
        setHoldings([]);
        
        // Clear order caches on disconnect
        const { clearAllOrderCaches } = await import('../utils/orderCache.js');
        clearAllOrderCaches();
      }
    };
    
    setupOrders();
  }, [connected, publicKey, statusFilter]);

  // Opening History marks order-driven swaps as seen; cards newer than the previous visit stay highlighted.
  useEffect(() => {
    if (statusFilter !== 'history') return;
    setHistorySeenAtOpen(getHistorySeenTs());
    markHistorySeen();
  }, [statusFilter]);

  useEffect(() => {
    const onChange = () => {
      setOrderSwapLog(getOrderSwaps());
      setUnseenSwapCount(countUnseenOrderSwaps());
    };
    const onNewSwap = () => {
      onChange();
      if (statusFilterRef.current === 'history') {
        markHistorySeen();
        fetchOrders();
      }
    };
    window.addEventListener(ORDER_SWAPS_CHANGED, onChange);
    window.addEventListener('moonfeed:auto-trade-executed', onNewSwap);
    return () => {
      window.removeEventListener(ORDER_SWAPS_CHANGED, onChange);
      window.removeEventListener('moonfeed:auto-trade-executed', onNewSwap);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!connected || !publicKey || statusFilter !== 'holdings') {
      setActiveSoftOrders([]);
      return undefined;
    }

    let alive = true;
    const refreshProtectionOrders = async () => {
      try {
        const list = await fetchSoftOrders(publicKey.toString(), 'active');
        if (alive) setActiveSoftOrders(list);
      } catch (err) {
        console.warn('[Orders] Active soft sells unavailable:', err?.message);
      }
    };

    refreshProtectionOrders();
    const interval = setInterval(refreshProtectionOrders, 45000);
    window.addEventListener('focus', refreshProtectionOrders);
    window.addEventListener('moonfeed:instant-trade', refreshProtectionOrders);
    return () => {
      alive = false;
      clearInterval(interval);
      window.removeEventListener('focus', refreshProtectionOrders);
      window.removeEventListener('moonfeed:instant-trade', refreshProtectionOrders);
    };
  }, [connected, publicKey, statusFilter]);

  useEffect(() => {
    if (!connected || !publicKey || !['holdings', 'history'].includes(statusFilter)) return undefined;
    const refresh = async () => {
      await fetchTransactions();
      if (statusFilter === 'holdings') await fetchHoldings(true);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    window.addEventListener('focus', refresh);
    window.addEventListener('moonfeed:swap-success', refresh);
    window.addEventListener('moonfeed:instant-trade', refresh);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('focus', refresh);
      window.removeEventListener('moonfeed:swap-success', refresh);
      window.removeEventListener('moonfeed:instant-trade', refresh);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [connected, publicKey, statusFilter]);

  // Fetch transactions from localStorage AND blockchain (Helius API)
  const fetchTransactions = async () => {
    if (!publicKey) return;
    
    setLoadingTransactions(true);
    try {
      const walletAddress = publicKey.toString();
      
      // Get locally stored transactions first (instant)
      const storedTransactions = getTransactions(walletAddress);
      
      // Show local storage transactions immediately while we fetch from API
      if (storedTransactions.length > 0) {
        setTransactions(storedTransactions);
      }
      
      // Fetch blockchain transactions from backend
      try {
        const response = await fetch(getFullApiUrl(`/api/wallet/${walletAddress}/swaps?limit=50`));
        
        if (response.ok) {
          const result = await response.json();
          if (result.partial) console.warn('[orders] trade history is partial:', result.warnings);
          
          if (result.success && result.transactions && result.transactions.length > 0) {
            console.log(`📡 Fetched ${result.transactions.length} swap transactions from blockchain`);
            
            // Merge blockchain transactions with local storage
            // Update existing ones if they have "Unknown" data, add new ones
            for (const tx of result.transactions) {
              const existing = storedTransactions.find(st => st.signature === tx.signature);
              
              if (!existing) {
                // New transaction - add it
                storeTransaction({
                  walletAddress,
                  signature: tx.signature,
                  type: tx.type,
                  tokenMint: tx.tokenMint,
                  tokenSymbol: tx.tokenSymbol,
                  tokenName: tx.tokenName,
                  tokenImage: tx.tokenImage,
                  inputAmount: tx.inputAmount,
                  outputAmount: tx.outputAmount,
                  inputMint: tx.inputMint,
                  outputMint: tx.outputMint,
                  pricePerToken: tx.pricePerToken,
                  pricePerTokenUsd: tx.pricePerTokenUsd,
                  timestamp: tx.timestamp,
                });
              } else {
                // On-chain data is authoritative for side AND amounts — older app versions
                // mis-recorded sells as buys and stored wrong units. Keep richer local metadata.
                const amountsDiffer = (a, b) => {
                  const x = Number(a) || 0;
                  const y = Number(b) || 0;
                  if (y <= 0) return false;
                  return Math.abs(x - y) / y > 0.02;
                };
                const needsRepair =
                  existing.type !== tx.type ||
                  amountsDiffer(existing.inputAmount, tx.inputAmount) ||
                  amountsDiffer(existing.outputAmount, tx.outputAmount) ||
                  (existing.tokenSymbol === 'Unknown' && tx.tokenSymbol !== 'Unknown');
                if (needsRepair) {
                  deleteTransaction(walletAddress, tx.signature);
                  storeTransaction({
                    walletAddress,
                    signature: tx.signature,
                    type: tx.type,
                    tokenMint: tx.tokenMint,
                    tokenSymbol: (tx.tokenSymbol && tx.tokenSymbol !== 'Unknown') ? tx.tokenSymbol : existing.tokenSymbol,
                    tokenName: (tx.tokenName && tx.tokenName !== 'Unknown') ? tx.tokenName : existing.tokenName,
                    tokenImage: tx.tokenImage || existing.tokenImage,
                    inputAmount: tx.inputAmount,
                    outputAmount: tx.outputAmount,
                    inputMint: tx.inputMint,
                    outputMint: tx.outputMint,
                    pricePerToken: tx.pricePerToken || existing.pricePerToken,
                    pricePerTokenUsd: tx.pricePerTokenUsd || existing.pricePerTokenUsd,
                    timestamp: tx.timestamp || existing.timestamp,
                  });
                }
              }
            }
            
            // Refresh from localStorage (now includes blockchain txs)
            const updatedTransactions = getTransactions(walletAddress);
            setTransactions(updatedTransactions);
          } else if (storedTransactions.length === 0) {
            // No blockchain transactions and no local storage
            setTransactions([]);
          }
        } else {
          // API failed, use local storage only
          console.warn('Failed to fetch blockchain transactions, using local storage only');
          if (storedTransactions.length === 0) {
            setTransactions([]);
          }
        }
      } catch (apiError) {
        console.error('Error fetching blockchain transactions:', apiError);
        // Fallback to local storage (already set above)
        if (storedTransactions.length === 0) {
          setTransactions([]);
        }
      }
    } catch (err) {
      console.error('Error fetching transactions:', err);
      setTransactions([]);
    } finally {
      setLoadingTransactions(false);
    }
  };

  // Handle clearing cache and re-fetching fresh data
  const handleClearAndRefresh = async () => {
    if (!publicKey) return;
    
    const walletAddress = publicKey.toString();
    clearTransactions(walletAddress);
    setTransactions([]);
    
    // Fetch fresh from blockchain
    await fetchTransactions();
  };

  // Handle delete transaction
  const handleDeleteTransaction = (signature) => {
    if (!publicKey) return;
    
    const walletAddress = publicKey.toString();
    const deleted = deleteTransaction(walletAddress, signature);
    
    if (deleted) {
      // Refresh transactions list
      fetchTransactions();
    }
  };

  const handleOpenSwapHistoryCoin = (transaction) => {
    const mint = transaction.tokenMint || transaction.outputMint;
    if (!mint) return;
    const tokenTransactions = transactions
      .filter((item) => (item.tokenMint || item.outputMint) === mint)
      .map((item, index) => {
        const timeMs = toTimestampMs(item.timestamp);
        if (!timeMs) return null;
        const side = item.type === 'sell' ? 'sell' : 'buy';
        const price = Number(item.pricePerTokenUsd)
          || ((Number(item.pricePerToken) || 0) * solUsdPrice);
        return {
          id: String(item.signature || `trade-${timeMs}-${index}`),
          timeMs,
          price,
          kind: side === 'sell' ? 'exit' : 'entry',
          label: side === 'sell' ? 'Sell' : 'Buy',
        };
      })
      .filter(Boolean)
      .sort((a, b) => a.timeMs - b.timeMs);
    const focusTimeMs = toTimestampMs(transaction.timestamp);
    onCoinClick?.({
      mintAddress: mint,
      address: mint,
      symbol: transaction.tokenSymbol || 'TOKEN',
      name: transaction.tokenName || transaction.tokenSymbol || 'Token',
      image: transaction.tokenImage || null,
      pairAddress: coinBanners.get(mint)?.pairAddress || null,
      banner: coinBanners.get(mint)?.banner || null,
      userTradePins: tokenTransactions,
      historyFocusTimeMs: focusTimeMs || null,
      historyFocusPinId: transaction.signature || null,
    });
  };

  // Fetch token holdings (on-chain balances) for connected wallet
  const holdingsFetchRef = React.useRef({ inFlight: false, lastAt: 0, wallet: null });
  const HOLDINGS_REFRESH_MS = 20000;

  const fetchHoldings = async (force = false) => {
    if (!publicKey) return;
    const walletAddress = publicKey.toString();

    // Don't re-run on every tab switch — recent data is good enough
    const meta = holdingsFetchRef.current;
    if (meta.wallet === walletAddress) {
      if (meta.inFlight) return;
      if (force !== true && Date.now() - meta.lastAt < HOLDINGS_REFRESH_MS) return;
    } else if (meta.wallet) {
      // Wallet switched — never leave the previous wallet's rows on screen
      // while this wallet's balances load.
      setHoldings([]);
      setHoldingsError(null);
    }
    holdingsFetchRef.current = { inFlight: true, lastAt: meta.lastAt, wallet: walletAddress };

    // Stale-while-revalidate: show cached holdings instantly, refresh silently
    const cachedHoldings = readHoldingsCache(walletAddress);
    const hasCached = Array.isArray(cachedHoldings) && cachedHoldings.length > 0;
    if (hasCached) {
      setHoldings(cachedHoldings);
    }
    setLoadingHoldings(!hasCached);
    setHoldingsError(null);
    try {
      const storedTxs = getTransactions(walletAddress);
      const mintsMap = new Map(); // mint -> { mint, amount, decimals, symbol, name, image }
      // On-chain average cost per mint (Solana Tracker) — fallback Entry for
      // coins bought outside Moonfeed. Kicked off now, awaited before the final paint.
      const positionsPromise = fetchWalletPositions(walletAddress).then((r) => r.byMint).catch(() => new Map());

      // 1. Fetch on-chain balances (batched JSON-RPC, hedged across endpoints)
      const accounts = await loadTokenAccounts(walletAddress);
      for (const item of accounts) {
        const info = item.account?.data?.parsed?.info;
        const amount = Number(info?.tokenAmount?.uiAmountString ?? info?.tokenAmount?.uiAmount) || 0;
        const mint = info?.mint;
        if (amount > 0 && mint) {
          const existing = mintsMap.get(mint);
          mintsMap.set(mint, {
            mint,
            amount: (existing?.amount || 0) + amount,
            decimals: info?.tokenAmount?.decimals ?? existing?.decimals ?? 6
          });
        }
      }

      const mintsToFetch = Array.from(mintsMap.values());

      if (mintsToFetch.length === 0) {
        setHoldings([]);
        writeHoldingsCache(walletAddress, []);
        setLoadingHoldings(false);
        return;
      }

      // 3. Fetch Dexscreener market data for current USD prices & token names/images
      const mintAddrs = mintsToFetch.map(m => m.mint).slice(0, 30).join(',');
      const cachedByMint = new Map((cachedHoldings || []).map(h => [h.mint, h]));
      const deepestPairByMint = (pairs) => {
        const result = new Map();
        for (const pair of pairs) {
          const mint = pair.baseToken?.address;
          if (!mint || !mintsMap.has(mint)) continue;
          const current = result.get(mint);
          const liquidity = Number(pair.liquidity?.usd) || 0;
          if (!current || liquidity > (Number(current.liquidity?.usd) || 0)) result.set(mint, pair);
        }
        return result;
      };

      const buildList = (dexPairs, positionsByMint = new Map()) => {
        const pairByMint = deepestPairByMint(dexPairs);
        return mintsToFetch.map(item => {
        const cached = cachedByMint.get(item.mint);
        const chainPos = positionsByMint.get(item.mint);
        const pair = pairByMint.get(item.mint);
        const buys = storedTxs.filter(tx => tx.tokenMint === item.mint && (!tx.type || tx.type === 'buy'));
        const latestTx = buys[buys.length - 1] || storedTxs.find(tx => tx.tokenMint === item.mint);

        const symbol = pair?.baseToken?.symbol || item.symbol || latestTx?.tokenSymbol || cached?.symbol || item.mint.slice(0, 6);
        const name = pair?.baseToken?.name || item.name || latestTx?.tokenName || cached?.name || symbol;
        const image = pair?.info?.imageUrl || pair?.baseToken?.image || item.image || latestTx?.tokenImage || cached?.image || null;
        const banner = pair?.info?.header || cached?.banner || null;
        const priceUsd = parseFloat(pair?.priceUsd || latestTx?.pricePerTokenUsd || cached?.priceUsd || 0);

        const position = calculateOpenPosition(storedTxs, item.mint, solUsdPrice);
        let costBasisUsd = position.averagePriceUsd;
        let costBasisSol = position.averageCostSol || 0;
        // Decimals-corrupted local buys (token qty recorded 10^k off vs the
        // on-chain amount) poison Entry/Invested/PnL and hide the sell-target
        // bar. The chain amount is truth: detect the near-exact power-of-10
        // mismatch, correct this render, and repair the stored records.
        if (position.quantity > 0 && item.amount > 0) {
          const ratio = position.quantity / item.amount;
          const k = Math.round(Math.log10(ratio));
          if (k !== 0 && Math.abs(k) <= 12 && Math.abs(ratio / 10 ** k - 1) < 0.02) {
            costBasisUsd *= 10 ** k;
            costBasisSol *= 10 ** k;
            rescaleTokenTransactions(walletAddress, item.mint, 10 ** k);
          }
        }
        // No local buy record → use the on-chain average cost so Entry / PnL
        // still render instead of "—".
        let entrySource = costBasisUsd > 0 ? 'local' : null;
        if (!(costBasisUsd > 0) && Number(chainPos?.avgCostUsd) > 0) {
          costBasisUsd = Number(chainPos.avgCostUsd);
          costBasisSol = solUsdPrice > 0 ? costBasisUsd / solUsdPrice : 0;
          entrySource = 'chain';
        } else if (!(costBasisUsd > 0) && Number(cached?.costBasisUsd) > 0 && cached?.entrySource === 'chain') {
          costBasisUsd = Number(cached.costBasisUsd);
          costBasisSol = Number(cached.costBasisSol) || 0;
          entrySource = 'chain';
        }
        const effectiveTotalBoughtUsd = costBasisUsd > 0 ? item.amount * costBasisUsd : 0;
        const totalCostSol = costBasisSol > 0 ? item.amount * costBasisSol : 0;
        const currentValueUsd = item.amount * priceUsd;
        const pnlUsd = effectiveTotalBoughtUsd > 0 ? currentValueUsd - effectiveTotalBoughtUsd : null;
        const pnlPct = effectiveTotalBoughtUsd > 0 ? ((currentValueUsd - effectiveTotalBoughtUsd) / effectiveTotalBoughtUsd) * 100 : null;

        return {
          mint: item.mint,
          amount: item.amount,
          symbol,
          name,
          image,
          banner,
          priceUsd,
          costBasisSol,
          priceChangeM5: Number(pair?.priceChange?.m5),
          priceChangeH1: Number(pair?.priceChange?.h1),
          costBasisUsd,
          entrySource,
          totalBoughtUsd: effectiveTotalBoughtUsd,
          totalCostSol,
          currentValueUsd,
          pnlUsd,
          pnlPct,
        };
        });
      };

      const sortByValue = (rows) => rows.sort((a, b) => (b.currentValueUsd || 0) - (a.currentValueUsd || 0));

      // Paint the balances right away (using last known prices) so the spinner
      // clears before the market-data round trip finishes.
      if (!hasCached) {
        setHoldings(sortByValue(buildList([])));
        setLoadingHoldings(false);
      }

      let dexPairs = [];
      try {
        const dexRes = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${mintAddrs}`);
        if (dexRes.ok) {
          const dexData = await dexRes.json();
          dexPairs = dexData.pairs || [];
        }
      } catch (e) {
        console.warn('Dexscreener holdings fetch warning:', e);
      }

      const positionsByMint = await positionsPromise;
      const list = sortByValue(buildList(dexPairs, positionsByMint));
      setHoldings(list);
      writeHoldingsCache(walletAddress, list);
    } catch (err) {
      console.error('Error fetching holdings:', err);
      // Never turn local trade history into holdings. If chain balances cannot
      // be verified, hide stale rows rather than showing coins already sold.
      setHoldings([]);
      setHoldingsError('Could not verify on-chain holdings. Tap Retry.');
    } finally {
      holdingsFetchRef.current = { inFlight: false, lastAt: Date.now(), wallet: walletAddress };
      setLoadingHoldings(false);
    }
  };
  const HOLDING_DUST_USD = 1;
  const isDustHolding = (h) => !(Number(h.currentValueUsd) > 0) || Number(h.currentValueUsd) < HOLDING_DUST_USD;
  const hiddenHoldingsKey = (wallet) => `moonfeed_hidden_holdings_${wallet}`;
  useEffect(() => {
    if (!publicKey) { setHiddenMints(new Set()); return; }
    try {
      const stored = JSON.parse(localStorage.getItem(hiddenHoldingsKey(publicKey.toString())) || '[]');
      setHiddenMints(new Set(Array.isArray(stored) ? stored : []));
    } catch (_) { setHiddenMints(new Set()); }
    setShowDust(false);
    setShowHidden(false);
  }, [publicKey]);
  const toggleHiddenHolding = (mint) => {
    if (!publicKey) return;
    setHiddenMints((prev) => {
      const next = new Set(prev);
      if (next.has(mint)) next.delete(mint); else next.add(mint);
      try { localStorage.setItem(hiddenHoldingsKey(publicKey.toString()), JSON.stringify([...next])); } catch (_) { /* quota */ }
      return next;
    });
  };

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

  // Fetch banners directly from Dexscreener for each unique token in orders
  const fetchCoinBanners = async (orderList) => {
    const uniqueMints = [...new Set(orderList.map(o => o.tokenMint).filter(Boolean))];
    if (!uniqueMints.length) return;
    const updates = new Map();
    await Promise.all(uniqueMints.map(async (mint) => {
      try {
        const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${mint}`);
        const data = await res.json();
        const pair = data?.pairs?.[0];
        if (pair) {
          const banner = pair.info?.header || pair.info?.imageUrl || null;
          const pairAddress = pair.pairAddress || null;
          const symbol = pair.baseToken?.symbol || null;
          const name = pair.baseToken?.name || null;
          const image = pair.info?.imageUrl || null;
          updates.set(mint, { banner, pairAddress, symbol, name, image });
        }
      } catch (_) { /* silent */ }
    }));
    if (updates.size) setCoinBanners(prev => new Map([...prev, ...updates]));

    // Client-side enrichment: for tokens whose symbol still looks like a truncated address,
    // try Pump.fun to get the real name
    const addressLikeMints = orderList
      .filter(o => o.tokenMint && /^[A-Za-z0-9]{3,6}\.\.\./.test(o.tokenSymbol || ''))
      .map(o => o.tokenMint);
    const uniqueAddressLike = [...new Set(addressLikeMints)];
    if (!uniqueAddressLike.length) return;

    const metaUpdates = new Map();
    await Promise.all(uniqueAddressLike.map(async (mint) => {
      // Try Pump.fun first
      try {
        const res = await fetch(`https://frontend-api.pump.fun/coins/${mint}`);
        if (res.ok) {
          const data = await res.json();
          if (data?.symbol) {
            metaUpdates.set(mint, { symbol: data.symbol, name: data.name || data.symbol });
            return;
          }
        }
      } catch (_) { /* silent */ }
      // Fallback: Jupiter token list
      try {
        const res = await fetch(`https://tokens.jup.ag/token/${mint}`);
        if (res.ok) {
          const data = await res.json();
          if (data?.symbol) {
            metaUpdates.set(mint, { symbol: data.symbol, name: data.name || data.symbol });
          }
        }
      } catch (_) { /* silent */ }
    }));
    if (metaUpdates.size) setEnrichedTokenMeta(prev => new Map([...prev, ...metaUpdates]));
  };

  // Fetch active orders — merges legacy V1 orders (public endpoint) with
  // Trigger V2 orders (JWT-gated; skipped silently until the user signs in).
  const fetchOrders = async () => {
    if (!publicKey) return;
    
    const walletAddress = publicKey.toString();
    setLoadingOrders(true);
    setOrdersError(null);

    try {
      const { getCachedOrders, setCachedOrders } = await import('../utils/orderCache.js');
      const { enrichOrderWithStoredSignatures } = await import('../utils/orderStorage.js');

      // Legacy V1 orders (created before the V2 migration)
      const v1Promise = (async () => {
        const cached = getCachedOrders(walletAddress, statusFilter);
        if (cached) return cached;
        const url = getFullApiUrl(`/api/trigger/orders?wallet=${walletAddress}&status=${statusFilter}`);
        const response = await fetch(url);
        if (!response.ok) throw new Error('Failed to fetch orders');
        const result = await response.json();
        if (!result.success) throw new Error(result.error || 'Unknown error');
        const list = (result.orders || []).map((order) => enrichOrderWithStoredSignatures(order));
        setCachedOrders(walletAddress, statusFilter, list);
        return list;
      })();

      // V2 orders are private to Jupiter. Read them silently when a valid JWT
      // is cached, but never open the wallet merely because a tab was selected.
      const v2Promise = (async () => {
        if (isDemoMode) return [];
        const v2Args = {
          walletAddress,
          signMessage: jupiterWallet.signMessage || null,
          signTransaction: jupiterWallet.signTransaction || null,
          state: statusFilter === 'active' ? 'active' : 'past',
        };
        const list = await fetchTriggerOrdersV2({ ...v2Args, interactive: false });
        if (list !== null) {
          setNeedsV2Auth(false);
          return list;
        }
        setNeedsV2Auth(true);
        return [];
      })();

      const [v1Result, v2Result, softResult] = await Promise.allSettled([
        v1Promise,
        v2Promise,
        fetchSoftOrders(walletAddress, statusFilter === 'active' ? 'active' : 'past'),
      ]);
      const v1Orders = v1Result.status === 'fulfilled' ? v1Result.value : [];
      const v2Orders = v2Result.status === 'fulfilled' ? v2Result.value : [];
      const softOrders = softResult.status === 'fulfilled' ? softResult.value : [];
      if (v1Result.status === 'rejected' && v2Result.status === 'rejected' && softResult.status === 'rejected') {
        throw v1Result.reason;
      }
      if (v2Result.status === 'rejected') {
        console.warn('[Orders] V2 fetch failed:', v2Result.reason?.message);
      }
      if (softResult.status === 'rejected') {
        console.warn('[Orders] Soft-order fetch failed:', softResult.reason?.message);
      }

      let merged = [
        ...softOrders,
        ...v2Orders,
        ...v1Orders.map((o) => ({ ...o, source: o.source || 'v1' })),
      ].sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

      if (statusFilter === 'active') {
        const activeOrders = merged.filter((order) => !isOrderExpired(order));
        const expiredCount = merged.length - activeOrders.length;
        if (expiredCount > 0) {
          console.warn(`[Orders] Filtered ${expiredCount} expired order(s) out of active tab`);
        }
        setOrders(activeOrders);
        fetchCoinBanners(activeOrders);
      } else {
        // Newest outcome first: when the order actually swapped/filled/closed, not when it was placed.
        const swaps = getOrderSwaps();
        const toMs = (v) => (v ? new Date(typeof v === 'number' && v < 1e12 ? v * 1000 : v).getTime() || 0 : 0);
        const doneAt = (o) => {
          const swap = swaps[o.orderId || o.id];
          if (swap && !swap.error) return swap.ts;
          return toMs(o.executedAt) || toMs(o.triggeredAt) || toMs(o.updatedAt) || toMs(o.cancelledAt) || toMs(o.createdAt);
        };
        merged = merged
          .map((order) => ({ ...order, isExpired: isOrderExpired(order) }))
          .sort((a, b) => doneAt(b) - doneAt(a));
        setOrders(merged);
        fetchCoinBanners(merged);
      }
    } catch (err) {
      console.error('Error fetching orders:', err);
      setOrdersError(err.message);
      setOrders([]);
    } finally {
      setLoadingOrders(false);
    }
  };

  // One-time wallet sign-in that unlocks the (private) V2 order list.
  const handleUnlockV2Orders = async () => {
    if (!publicKey || isDemoMode) return;
    setUnlockingV2(true);
    try {
      const walletAddress = publicKey.toString();
      await ensureTriggerAuth({
        walletAddress,
        signMessage: jupiterWallet.signMessage || null,
        signTransaction: jupiterWallet.signTransaction || null,
      });
      setNeedsV2Auth(false);
      await fetchOrders();
    } catch (err) {
      console.warn('[Orders] V2 sign-in failed:', err.message);
      alert(err.message || 'Wallet sign-in failed — try again');
    } finally {
      setUnlockingV2(false);
    }
  };

  // Handle cancel order
  const handleCancelOrder = async (orderId) => {
    const orderToCancel = orders.find((o) => (o.orderId || o.id) === orderId);

    // Soft orders: plain API delete — nothing escrowed, no signing needed.
    if (orderToCancel?.source === 'soft') {
      if (!publicKey) { alert('Please connect your wallet first'); return; }
      setCancellingOrder(orderId);
      try {
        await cancelSoftOrder(orderId, publicKey.toString());
        await fetchOrders();
      } catch (err) {
        console.error('[Cancel Soft Order] ❌ Error:', err);
        alert('Failed to cancel order: ' + (err.message || err));
      } finally {
        setCancellingOrder(null);
      }
      return;
    }

    if (!publicKey || !signTransaction) {
      alert('Please connect your wallet first');
      return;
    }

    // V2 orders use the two-step cancel: initiate → sign withdrawal → confirm.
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
            legacyError: legacyError.message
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

  const formatPrice = (price) => {
    if (!price) return '0';
    const num = parseFloat(price);
    if (num < 0.01) return num.toFixed(6);
    if (num < 1) return num.toFixed(4);
    return num.toFixed(2);
  };

  // Meme-coin USD prices get vanishingly small — keep enough precision to be meaningful.
  const formatUsdPrice = (usd) => {
    const num = Number(usd) || 0;
    if (num === 0) return '$0';
    if (num < 0.000001) return `$${num.toExponential(2)}`;
    if (num < 0.01) return `$${num.toFixed(8).replace(/0+$/, '').replace(/\.$/, '')}`;
    if (num < 1) return `$${num.toFixed(4)}`;
    return `$${num.toFixed(2)}`;
  };

  // Token balances span huge ranges — keep them readable without losing small holdings.
  const formatTokenAmount = (value) => {
    const num = Number(value) || 0;
    if (num >= 1000) return num.toLocaleString('en-US', { maximumFractionDigits: 0 });
    if (num >= 1) return num.toFixed(2);
    return num.toPrecision(3);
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

  const formatTimeAgo = (timestamp) => {
    if (!timestamp) return 'Unknown';
    
    try {
      const date = new Date(timestamp);
      if (isNaN(date.getTime())) return 'Invalid date';
      
      const now = new Date();
      const diffMs = now - date;
      const diffMins = Math.floor(diffMs / (1000 * 60));
      const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
      const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
      
      if (diffMins < 1) return 'Just now';
      if (diffMins < 60) return `${diffMins}m ago`;
      if (diffHours < 24) return `${diffHours}h ago`;
      if (diffDays < 7) return `${diffDays}d ago`;
      
      return date.toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric'
      });
    } catch (err) {
      return 'Unknown';
    }
  };

  if (!connected && !identityReady) {
    // Adapter auto-reconnecting / trading wallet loading: hold a neutral state
    // instead of flashing the connect screen or the other wallet's data.
    return (
      <div className="orders-view">
        <div className="orders-container">
          <div className="orders-loading orders-loading--identity">
            <div className="loading-spinner"></div>
            <p>{mainConnecting ? 'Reconnecting your wallet…' : 'Loading wallet…'}</p>
            {instantWallet && mainConnecting && (
              <button type="button" className="orders-view-instant-link" onClick={() => setWalletViewMode('instant')}>
                Use trading wallet instead
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (!connected) {
    return (
      <div className="orders-view">
        <div className="orders-container">
          {/* Wallet Connection Section */}
          <div className="wallet-connection-section">
            <div className="connection-card">
              <h3>{mainAddress ? 'Reconnect wallet' : 'Connect Wallet'}</h3>
              <p>Connect your Solana wallet to view limit orders and your recent meme coin purchases.</p>
              <div className="wallet-button-container">
                <WalletConnectOnboarding>
                  <UnifiedWalletButton />
                </WalletConnectOnboarding>
              </div>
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
          </div>
        </div>
      </div>
    );
  }

  // Cash out a holding: instant sell for the trading wallet, otherwise the trade modal.
  const handleCashout = async (item) => {
    const coin = { mintAddress: item.mint, address: item.mint, symbol: item.symbol, name: item.name, image: item.image, banner: item.banner };
    if (!viewingInstant) {
      onTradeClick?.(coin);
      return;
    }
    if (cashingOut) return;
    setCashingOut(item.mint);
    setCashoutError(null);
    try {
      await executeInstantSell(coin, 100);
      fetchHoldings(true);
    } catch (err) {
      setCashoutError({ mint: item.mint, message: err?.message || 'Sell failed' });
    } finally {
      setCashingOut(null);
    }
  };

  return (
    <div className="orders-view">
      <div className="orders-container">
        {/* Demo Mode banner */}
        {isDemoMode && (
          <div style={{
            background: 'rgba(255,215,0,0.15)',
            border: '1px solid rgba(255,215,0,0.5)',
            borderRadius: '8px',
            padding: '8px 14px',
            marginBottom: '12px',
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
        {/* Limit Orders Section */}
        <div className="orders-section">
          <WalletSwitcher
            mode={viewingInstant ? 'instant' : 'main'}
            onChange={handleWalletViewChange}
            onAddWallet={() => openWalletConnect({ addWallet: true })}
            onSelectExternal={(address) => identity.switchToExternal(address, { onNeedsConnect: openWalletConnect })}
            mainAddress={basePublicKey?.toString() || null}
            instantAddress={instantWallet?.publicKey || null}
            externalWallets={identity.externalWallets}
          />
          <div className="orders-filter">
            <button
              className={`filter-btn ${statusFilter === 'holdings' ? 'active' : ''}`}
              onClick={() => selectTab('holdings')}
            >
              Holdings
            </button>
            <button
              className={`filter-btn ${statusFilter === 'active' ? 'active' : ''}`}
              onClick={() => selectTab('active')}
            >
              Orders <span className="caution-tape-badge">PRICE ALERT</span>
            </button>
            <button
              className={`filter-btn ${statusFilter === 'history' ? 'active' : ''}`}
              onClick={() => selectTab('history')}
            >
              History
              {unseenSwapCount > 0 && statusFilter !== 'history' && (
                <span className="orders-tab-swap-badge" aria-label={`${unseenSwapCount} new swap${unseenSwapCount === 1 ? '' : 's'} from your orders`}>
                  {unseenSwapCount}
                </span>
              )}
            </button>
          </div>

          {statusFilter === 'active' && (
            <CautionTapeBanner />
          )}

          {statusFilter !== 'holdings' && needsV2Auth && !isDemoMode && connected && !viewingInstant && (
            <div className="orders-v2-unlock">
              <span>Unlock legacy private Jupiter order history</span>
              <button onClick={handleUnlockV2Orders} disabled={unlockingV2}>
                {unlockingV2 ? 'Waiting for wallet…' : 'Sign in'}
              </button>
            </div>
          )}

          <div
            className="orders-pages"
            ref={pagesRef}
            onTouchStart={handlePageTouchStart}
            onTouchMove={handlePageTouchMove}
            onTouchEnd={handlePageTouchEnd}
            onTouchCancel={handlePageTouchEnd}
          >
          <div
            className={`orders-page${slidePhase === 'drag' || slidePhase === 'jump' ? ' no-anim' : ''}`}
            style={{
              transform: `translate3d(${dragX}px, 0, 0)`,
              opacity: 1 - Math.min(0.4, Math.abs(dragX) / 420),
            }}
          >
          {statusFilter === 'history' && (
            <section className="swap-history">
              <div className="swap-history-heading">
                <h3>Swap history</h3>
                {transactions.length > 0 && <span>{transactions.length}</span>}
              </div>
              {loadingTransactions && transactions.length === 0 ? (
                <div className="swap-history-empty">Loading buys and sells…</div>
              ) : transactions.length === 0 ? (
                <div className="swap-history-empty">No buys or sells recorded for this wallet yet.</div>
              ) : (
                <div className="swap-history-list">
                  {transactions.map((transaction) => {
                    const mint = transaction.tokenMint || transaction.outputMint;
                    const isSell = transaction.type === 'sell';
                    const symbol = transaction.tokenSymbol || 'TOKEN';
                    const image = transaction.tokenImage || coinBanners.get(mint)?.image;
                    const tokenAmount = Number(isSell ? transaction.inputAmount : transaction.outputAmount) || 0;
                    const solAmount = Number(isSell ? transaction.outputAmount : transaction.inputAmount) || 0;
                    const timestampMs = toTimestampMs(transaction.timestamp);
                    const pnl = historyPnl.get(transaction.signature || transaction.id) || { pct: null, usd: null, status: isSell ? 'closed' : 'open' };
                    const dir = !Number.isFinite(pnl.pct) ? 'flat' : pnl.pct > 0 ? 'up' : pnl.pct < 0 ? 'down' : 'flat';
                    const maxed = Number.isFinite(pnl.pct) && pnl.pct >= 100;
                    return (
                      <button
                        key={transaction.signature || transaction.id}
                        type="button"
                        className={`swap-history-row swap-history-card${isSell ? ' swap-history-row--sell' : ' swap-history-row--buy'} swap-history-card--${dir}`}
                        onClick={() => handleOpenSwapHistoryCoin(transaction)}
                        disabled={!mint}
                        aria-label={`${isSell ? 'Open sell' : 'Open buy'} of ${symbol} on chart`}
                      >
                        <span className="swap-history-card-top">
                          {image ? (
                            <img className="swap-history-avatar" src={image} alt="" onError={(event) => { event.currentTarget.style.visibility = 'hidden'; }} />
                          ) : (
                            <span className="swap-history-avatar swap-history-avatar--placeholder">{symbol.slice(0, 2)}</span>
                          )}
                          <span className="swap-history-main">
                            <span className="swap-history-title"><strong>{isSell ? 'Sold' : 'Bought'} {symbol}</strong><span>{formatTokenAmount(tokenAmount)} tokens</span></span>
                            <span className="swap-history-time">{timestampMs ? formatDate(timestampMs) : 'Time unavailable'}</span>
                          </span>
                          <span className="swap-history-value">
                            <strong>{formatUsdPrice(solAmount * solUsdPrice)}</strong>
                            <span>{solAmount.toFixed(4)} SOL</span>
                          </span>
                        </span>
                        <span className="swap-history-card-pnl">
                          <span className={`tpb-headline tpb-headline--${dir}`}>
                            <span className="tpb-headline-pct">{Number.isFinite(pnl.pct) ? formatPct(pnl.pct) : '—'}</span>
                            {Number.isFinite(pnl.usd) && <span className="tpb-headline-usd">{pnl.usd >= 0 ? '+' : '−'}{holdingFormatUsd(Math.abs(pnl.usd))}</span>}
                            <span className={`tpb-headline-tag${maxed ? ' maxed' : ''}`}>
                              {maxed ? '🚀 Maxed' : pnl.status === 'closed' ? (isSell ? 'Realized' : 'Closed') : 'Open'}
                            </span>
                          </span>
                          <span className="swap-history-chart">Chart ›</span>
                        </span>
                        <TradePnlBar pnlPct={pnl.pct} status={pnl.status} size="sm" showLabels={false} />
                      </button>
                    );
                  })}
                </div>
              )}
            </section>
          )}
          {statusFilter === 'history' && orders.length > 0 && (
            <div className="swap-history-heading swap-history-order-heading"><h3>Price alert history</h3></div>
          )}
          {statusFilter === 'holdings' ? (
            loadingHoldings ? (
              <div className="orders-loading">
                <div className="loading-spinner"></div>
                <p>Loading holdings...</p>
              </div>
            ) : holdingsError ? (
              <div className="orders-error">
                <p>⚠️ {holdingsError}</p>
                <button onClick={() => fetchHoldings(true)} className="retry-btn">Retry</button>
              </div>
            ) : holdings.length === 0 ? (
              <div className="orders-empty">
                <p>No token holdings found</p>
                <span className="empty-hint">Buy meme coins on Moonfeed to track them here — we'll notify you if one starts crashing</span>
              </div>
            ) : (
              <div className="holdings-list">
                {(() => {
                  const visible = holdings.filter((h) => !hiddenMints.has(h.mint) && !isDustHolding(h));
                  const dust = holdings.filter((h) => !hiddenMints.has(h.mint) && isDustHolding(h));
                  const hiddenRows = holdings.filter((h) => hiddenMints.has(h.mint));
                  const renderCard = (item, index, flags = {}) => {
                    const coinSellOrders = activeSoftOrders.filter((order) =>
                      order.source === 'soft'
                      && order.tokenMint === item.mint
                      && order.type === 'sell'
                      && Number(order.triggerPriceUsd) > 0
                    );
                    const stopOrder = coinSellOrders
                      .filter((order) => order.triggerCondition === 'below')
                      .sort((a, b) => Number(b.triggerPriceUsd) - Number(a.triggerPriceUsd))[0];
                    const takeProfitOrder = coinSellOrders
                      .filter((order) => order.triggerCondition === 'above')
                      .sort((a, b) => Number(a.triggerPriceUsd) - Number(b.triggerPriceUsd))[0];
                    return (
                      <HoldingCard
                        key={item.mint}
                        item={item}
                        live={!flags.isDust && !flags.hidden && index < 8}
                        stopOrder={stopOrder}
                        takeProfitOrder={takeProfitOrder}
                        viewingInstant={viewingInstant}
                        cashingOut={cashingOut}
                        cashoutError={cashoutError}
                        solUsdPrice={solUsdPrice}
                        isDust={Boolean(flags.isDust)}
                        hidden={Boolean(flags.hidden)}
                        onToggleHidden={() => toggleHiddenHolding(item.mint)}
                        onOpen={() => onCoinClick?.({
                          mintAddress: item.mint,
                          symbol: item.symbol,
                          name: item.name,
                          image: item.image,
                          banner: item.banner,
                        })}
                        onCashout={() => handleCashout(item)}
                      />
                    );
                  };
                  return (
                    <>
                      {visible.map((item, index) => renderCard(item, index))}
                      {visible.length === 0 && (dust.length > 0 || hiddenRows.length > 0) && (
                        <div className="orders-empty holdings-empty--inline">
                          <p>No active positions</p>
                          <span className="empty-hint">Everything left in this wallet is dust or hidden — see below.</span>
                        </div>
                      )}
                      {dust.length > 0 && (
                        <button type="button" className="holdings-group-toggle" onClick={() => setShowDust((v) => !v)} aria-expanded={showDust}>
                          <span>
                            <strong>{dust.length} dust position{dust.length === 1 ? '' : 's'}</strong>
                            <small>Under $1 or unpriced — liquidated or worthless remnants</small>
                          </span>
                          <span className="holdings-group-chevron">{showDust ? 'Hide' : 'Show'}</span>
                        </button>
                      )}
                      {showDust && dust.map((item, index) => renderCard(item, index, { isDust: true }))}
                      {hiddenRows.length > 0 && (
                        <button type="button" className="holdings-group-toggle" onClick={() => setShowHidden((v) => !v)} aria-expanded={showHidden}>
                          <span>
                            <strong>{hiddenRows.length} hidden</strong>
                            <small>Coins you chose to hide from Holdings</small>
                          </span>
                          <span className="holdings-group-chevron">{showHidden ? 'Hide' : 'Show'}</span>
                        </button>
                      )}
                      {showHidden && hiddenRows.map((item, index) => renderCard(item, index, { hidden: true, isDust: isDustHolding(item) }))}
                    </>
                  );
                })()}
              </div>
            )
          ) : loadingOrders ? (
            <div className="orders-loading">
              <div className="loading-spinner"></div>
              <p>Loading orders...</p>
            </div>
          ) : ordersError ? (
            <div className="orders-error">
              <p>⚠️ {ordersError}</p>
              <button onClick={fetchOrders} className="retry-btn">Retry</button>
            </div>
          ) : orders.length === 0 ? (
            statusFilter === 'history' ? null : (
            <div className="orders-empty">
              <p>No {statusFilter} orders</p>
              <span className="empty-hint">
                {statusFilter === 'active' 
                  ? 'Create limit orders from any coin card' 
                  : 'Your order history will appear here'}
              </span>
            </div>
            )
          ) : (
            <div className="orders-list">
              {orders.map((order) => {
                // Safely extract order data with defaults and validation
                // Use client-side enriched metadata if backend returned an address-like symbol
                const enriched = enrichedTokenMeta.get(order.tokenMint);
                const dexMeta = coinBanners.get(order.tokenMint);
                const tokenSymbol = enriched?.symbol || dexMeta?.symbol || order.tokenSymbol || order.symbol || 'TOKEN';
                const tokenName = enriched?.name || dexMeta?.name || order.tokenName || order.name || tokenSymbol;
                const resolvedImage = order.tokenImage || dexMeta?.image || null;
                const orderType = order.type || 'buy';
                const status = order.status || 'active';
                const triggerPrice = order.triggerPrice || 0;
                const currentPrice = order.currentPrice || triggerPrice;
                const amount = order.amount || 0;
                
                // Safe timestamp handling
                let createdAt = order.createdAt;
                let expiresAt = order.expiresAt;
                let expiresAtRaw = order.expiresAt;
                
                // Validate createdAt
                try {
                  if (!createdAt) {
                    createdAt = new Date().toISOString();
                  } else {
                    const testDate = new Date(createdAt);
                    if (isNaN(testDate.getTime())) {
                      createdAt = new Date().toISOString();
                    } else {
                      createdAt = testDate.toISOString();
                    }
                  }
                } catch (err) {
                  createdAt = new Date().toISOString();
                }
                
                // Validate expiresAt
                if (expiresAt) {
                  try {
                    let parsedDate;
                    parsedDate = new Date(expiresAt);
                    
                    if (isNaN(parsedDate.getTime()) && typeof expiresAt === 'number') {
                      parsedDate = new Date(expiresAt * 1000);
                    }
                    
                    if (isNaN(parsedDate.getTime()) && typeof expiresAt === 'number') {
                      parsedDate = new Date(expiresAt);
                    }
                    
                    if (isNaN(parsedDate.getTime())) {
                      expiresAt = expiresAtRaw;
                    } else {
                      expiresAt = parsedDate.toISOString();
                    }
                  } catch (err) {
                    expiresAt = expiresAtRaw;
                  }
                }
                
                const orderId = order.orderId || order.id || 'unknown';
                const estimatedValue = order.estimatedValue || 0;
                
                // How far the price still has to move from where it is now to hit the target
                const priceDiffPercent = currentPrice > 0
                  ? ((currentPrice - triggerPrice) / currentPrice * 100).toFixed(2)
                  : 0;
                // Which way this order fires: V2 orders carry triggerCondition
                // ('below' = stop-loss / dip-buy); legacy V1 sells only fill on a
                // rise, V1 buys only on a drop.
                const fireCondition = order.triggerCondition && order.triggerCondition !== 'oco'
                  ? order.triggerCondition
                  : (orderType === 'buy' ? 'below' : 'above');
                const isPriceAboveTrigger = currentPrice > triggerPrice;
                const targetReached = fireCondition === 'below'
                  ? currentPrice <= triggerPrice
                  : currentPrice >= triggerPrice;
                
                // Calculate time since order creation
                const createdDate = new Date(createdAt);
                const now = new Date();
                const timeDiff = now - createdDate;
                const hours = Math.floor(timeDiff / (1000 * 60 * 60));
                const minutes = Math.floor((timeDiff % (1000 * 60 * 60)) / (1000 * 60));
                // ⚠️ must NOT be named `timeAgo` — that shadows the imported timeAgo()
                // used further down this map and crashes with "not a function".
                const createdAgo = hours > 0 ? `${hours}h ${minutes}m ago` : `${minutes}m ago`;
                
                // Calculate expiration time
                let expiresAtDate = null;
                let expiryParseError = false;
                
                if (expiresAt) {
                  try {
                    expiresAtDate = new Date(expiresAt);
                    
                    if (isNaN(expiresAtDate.getTime())) {
                      expiryParseError = true;
                      expiresAtDate = null;
                    } else {
                      const yearsDiff = Math.abs(expiresAtDate.getFullYear() - now.getFullYear());
                      if (yearsDiff > 10) {
                        expiryParseError = true;
                        expiresAtDate = null;
                      }
                    }
                  } catch (err) {
                    expiryParseError = true;
                    expiresAtDate = null;
                  }
                }
                
                const isExpired = order.isExpired || isOrderExpired(order);
                const timeUntilExpiry = expiresAtDate && expiresAtDate > now && !isExpired ? expiresAtDate - now : null;
                const hoursUntilExpiry = timeUntilExpiry ? Math.floor(timeUntilExpiry / (1000 * 60 * 60)) : null;
                const minutesUntilExpiry = timeUntilExpiry ? Math.floor((timeUntilExpiry % (1000 * 60 * 60)) / (1000 * 60)) : null;
                const daysUntilExpiry = timeUntilExpiry ? Math.floor(timeUntilExpiry / (1000 * 60 * 60 * 24)) : null;
                
                let expiryText = 'No expiry';
                let expiryWarning = false;
                
                if (expiryParseError && expiresAtRaw) {
                  expiryText = '⚠️ Invalid format';
                  expiryWarning = true;
                } else if (isExpired) {
                  expiryText = '⚠️ EXPIRED';
                  expiryWarning = true;
                } else if (daysUntilExpiry !== null && daysUntilExpiry > 0) {
                  const remainingHours = hoursUntilExpiry % 24;
                  expiryText = remainingHours > 0 
                    ? `${daysUntilExpiry}d ${remainingHours}h` 
                    : `${daysUntilExpiry}d`;
                  expiryWarning = daysUntilExpiry === 0;
                } else if (hoursUntilExpiry !== null) {
                  expiryText = hoursUntilExpiry > 0 
                    ? `${hoursUntilExpiry}h ${minutesUntilExpiry}m` 
                    : `${minutesUntilExpiry}m`;
                  expiryWarning = hoursUntilExpiry === 0 && minutesUntilExpiry < 60;
                } else if (expiresAt && !expiresAtDate) {
                  expiryText = '⚠️ Parse error';
                  expiryWarning = true;
                }

                // ── New visual card for active orders ──────────────────────
                if (status === 'active') {
                  const progressPct = fireCondition === 'below'
                    ? (currentPrice > 0
                      ? Math.min(100, Math.max(0, (triggerPrice / currentPrice) * 100))
                      : 0)
                    : (triggerPrice > 0
                      ? Math.min(100, Math.max(0, (currentPrice / triggerPrice) * 100))
                      : 0);
                  const isCancelling = cancellingOrder === orderId;
                  // What a cashout returns: the locked SOL for a buy, the tokens' current value for a sell.
                  const cashoutSol = orderType === 'sell' ? amount * currentPrice : estimatedValue;
                  const cashoutUsd = cashoutSol * solUsdPrice;
                  const dexBanner = coinBanners.get(order.tokenMint);
                  const bannerSrc = dexBanner?.banner || order.tokenBannerImage || order.tokenImage || null;
                  const resolvedPairAddress = dexBanner?.pairAddress || order.tokenPairAddress || null;

                  // Wallet's buy history for this coin — cost basis + performance since entry.
                  const buys = transactions.filter((t) =>
                    t.tokenMint === order.tokenMint && t.type === 'buy' &&
                    Number(t.inputAmount) > 0 && Number(t.outputAmount) > 0);
                  const buySol = buys.reduce((s, t) => s + Number(t.inputAmount), 0);
                  const buyTokens = buys.reduce((s, t) => s + Number(t.outputAmount), 0);
                  const avgBuyPriceSol = buyTokens > 0 ? buySol / buyTokens : 0;
                  const sinceBuyPct = avgBuyPriceSol > 0 && currentPrice > 0
                    ? ((currentPrice - avgBuyPriceSol) / avgBuyPriceSol) * 100
                    : null;
                  // The order's intent, relative to the live price (e.g. "sells if it drops 10%").
                  const triggerPct = currentPrice > 0 && triggerPrice > 0
                    ? ((triggerPrice - currentPrice) / currentPrice) * 100
                    : null;

                  return (
                    <div
                      key={orderId}
                      className={`order-card-visual${isExpired ? ' order-card-expired' : ''}`}
                      onClick={() => {
                        // Open the standard coin card with the order target + buy-in
                        // drawn on its chart; fall back to the old detail sheet.
                        if (onCoinClick) {
                          onCoinClick({
                            mintAddress: order.tokenMint,
                            address: order.tokenMint,
                            symbol: tokenSymbol,
                            name: tokenName,
                            image: resolvedImage,
                            banner: bannerSrc,
                            pairAddress: resolvedPairAddress,
                            price_usd: currentPrice > 0 ? currentPrice * solUsdPrice : undefined,
                            activeOrder: {
                              orderId,
                              side: orderType,
                              triggerPriceUsd: Number(order.triggerPriceUsd) > 0
                                ? Number(order.triggerPriceUsd)
                                : triggerPrice * solUsdPrice,
                            },
                          });
                          return;
                        }
                        setOrderDetailOrder({
                        orderId,
                        tokenSymbol,
                        tokenName,
                        tokenImage: order.tokenImage,
                        tokenMint: order.tokenMint,
                        orderType,
                        triggerPrice,
                        currentPrice,
                        amount,
                        expiresAt,
                        isExpired,
                        bannerSrc,
                        resolvedPairAddress,
                        dexBanner,
                        rawOrder: order,
                        });
                      }}
                    >
                      {/* Blurred banner background — prefer wide Dexscreener banner */}
                      {bannerSrc && (
                        <img
                          src={bannerSrc}
                          alt=""
                          className="order-card-bg"
                          onError={(e) => { e.target.style.display = 'none'; }}
                        />
                      )}
                      <div className="order-card-bg-overlay" />

                      {/* Top row: profile pic + name + badge + cancel */}
                      <div className="order-card-top-row">
                        <div className="order-card-left">
                          <img
                            src={resolvedImage || ''}
                            alt={tokenSymbol}
                            className="order-card-coin-avatar"
                            style={{ display: resolvedImage ? 'block' : 'none' }}
                            onError={(e) => {
                              e.target.style.display = 'none';
                              e.target.nextElementSibling.style.display = 'flex';
                            }}
                          />
                          <div
                            className="order-card-coin-avatar order-card-coin-avatar-placeholder"
                            style={{ display: resolvedImage ? 'none' : 'flex' }}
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
                          <button
                            className="order-card-cancel-x"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleCancelOrder(orderId);
                            }}
                            disabled={isCancelling}
                            title="Cancel order"
                          >
                            {isCancelling ? '…' : '×'}
                          </button>
                        </div>
                      </div>

                      {/* Progress section */}
                      <div className="order-card-progress-section">
                        <div className="order-card-price-row">
                          <span className="order-card-price-label">Now</span>
                          <span className="order-card-price-val">{formatUsdPrice(currentPrice * solUsdPrice)}</span>
                          <span className="order-card-price-arrow">›</span>
                          <span className="order-card-price-val order-card-price-target">{formatUsdPrice(triggerPrice * solUsdPrice)}</span>
                          <span className="order-card-price-label">Target</span>
                        </div>

                        <div className="order-card-progress-track">
                          <div
                            className={`order-card-progress-fill${progressPct >= 100 ? ' complete' : ''}`}
                            style={{ width: `${progressPct}%` }}
                          />
                        </div>

                        <div className="order-card-progress-footer">
                          <span className={`order-card-diff${(targetReached || parseFloat(priceDiffPercent) === 0) ? ' above' : ''}`}>
                            {(targetReached || parseFloat(priceDiffPercent) === 0) ? '✓ Target reached' : `${Math.abs(priceDiffPercent)}% to go`}
                          </span>
                          <span className={`order-card-expiry-pill${expiryWarning ? ' warn' : ''}`}>
                            ⏱ {expiryText}
                          </span>
                        </div>
                      </div>

                      {/* Order intent + position stats */}
                      <div className="order-card-stats">
                        {Number.isFinite(triggerPct) && (
                          <div className="order-card-stats-row">
                            <span className="order-card-stats-label">
                              {orderType === 'sell'
                                ? (triggerPct < 0 ? 'SELLS IF PRICE DROPS' : 'SELLS IF PRICE RISES')
                                : (triggerPct < 0 ? 'BUYS IF PRICE DROPS' : 'BUYS IF PRICE RISES')}
                            </span>
                            <span className="order-card-stats-val">
                              {Math.abs(triggerPct).toFixed(1)}%
                              <span className="order-card-stats-sub"> ({formatUsdPrice(triggerPrice * solUsdPrice)})</span>
                            </span>
                          </div>
                        )}
                        {Number(order.stopLossPriceUsd) > 0 && (
                          <div className="order-card-stats-row">
                            <span className="order-card-stats-label">STOP LOSS AT</span>
                            <span className="order-card-stats-val">{formatUsdPrice(order.stopLossPriceUsd)}</span>
                          </div>
                        )}
                        {buySol > 0 && (
                          <div className="order-card-stats-row">
                            <span className="order-card-stats-label">BOUGHT FOR</span>
                            <span className="order-card-stats-val">
                              ${(buySol * solUsdPrice).toFixed(2)}
                              <span className="order-card-stats-sub"> ({buySol.toFixed(4)} SOL)</span>
                            </span>
                          </div>
                        )}
                        {Number.isFinite(sinceBuyPct) && (
                          <div className="order-card-stats-row">
                            <span className="order-card-stats-label">SINCE BUY</span>
                            <span className={`order-card-stats-val ${sinceBuyPct >= 0 ? 'order-card-stats-up' : 'order-card-stats-down'}`}>
                              {sinceBuyPct >= 0 ? '+' : ''}{sinceBuyPct.toFixed(1)}%
                            </span>
                          </div>
                        )}
                      </div>

                      {(targetReached || parseFloat(priceDiffPercent) === 0) && (
                        <div className="order-card-executing-banner">
                          <span className="order-card-executing-dot" />
                          {order.source === 'soft' ? 'Target reached — your trade is ready' : 'Target reached — pending fill'}
                          <span className="order-card-executing-sub">
                            {order.source === 'soft' ? 'Open the notification and approve the trade' : 'Will appear in History once sold'}
                          </span>
                        </div>
                      )}

                      {/* Cashout — cancels the limit order and returns funds to the wallet */}
                      <button
                        className="order-card-cashout-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleCancelOrder(orderId);
                        }}
                        disabled={isCancelling}
                      >
                        {isCancelling
                          ? (order.source === 'soft' ? 'Removing…' : 'Cashing out…')
                          : order.source === 'soft'
                            ? 'Remove order'
                            : (
                          <>
                            Cashout
                            {cashoutUsd > 0 && (
                              <span className="order-card-cashout-amount">${cashoutUsd.toFixed(2)}</span>
                            )}
                          </>
                        )}
                      </button>
                    </div>
                  );
                }
                // ── End visual card ─────────────────────────────────────────

                // ── History visual card ────────────────────────────────────
                const histDexBanner = coinBanners.get(order.tokenMint);
                const histBannerSrc = histDexBanner?.banner || order.tokenBannerImage || order.tokenImage || null;
                const histTxLink = order.cancelTxSignature || order.createTxSignature || null;
                // Server-recorded execution (cloud executor, or device run that the
                // backend saw) stands in when this device has no local swap log entry.
                const serverSwap = order.executionStatus === 'executed' || order.executionStatus === 'failed'
                  ? {
                    side: orderType,
                    solAmount: Number(order.executionSolAmount) || 0,
                    signature: order.executionSignature || null,
                    ts: Date.parse(order.executedAt || order.triggeredAt || '') || Date.now(),
                    error: order.executionStatus === 'failed' ? (order.executionError || 'Swap failed') : null,
                    cloud: order.executedBy === 'cloud',
                  }
                  : null;
                const orderSwap = orderSwapLog[orderId] || serverSwap;
                const swapped = !!orderSwap && !orderSwap.error;
                const swapFailed = !!orderSwap?.error;
                const swapIsNew = swapped && orderSwap.ts > historySeenAtOpen;
                const swapSide = orderSwap?.side || orderType;

                return (
                  <div
                    key={orderId}
                    className={`order-card-visual order-hist-card order-hist-${
                      swapped || status === 'completed' ? 'executed' : status
                    }${swapIsNew ? ' order-hist-new' : ''}`}
                    onClick={() => setSelectedOrder({
                      isHistory: true,
                      orderId,
                      tokenSymbol: order.tokenSymbol,
                      tokenName: order.tokenName,
                      tokenImage: order.tokenImage,
                      tokenMint: order.tokenMint,
                      orderType,
                      triggerPrice,
                      currentPrice,
                      banner: histDexBanner?.banner || order.tokenBannerImage || null,
                      pairAddress: histDexBanner?.pairAddress || order.tokenPairAddress || null,
                      rawOrder: order,
                    })}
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
                        <span className={`order-hist-status-pill order-hist-status-${
                          swapped || status === 'executed' || status === 'completed' ? 'executed' :
                          status === 'cancelled' ? 'cancelled' :
                          status === 'expired' ? 'expired' : 'executed'
                        }`}>
                          {swapped ? (swapSide === 'buy' ? '✓ BOUGHT' : '✓ SOLD') :
                           status === 'executed' || status === 'completed' ? '✓ FILLED' :
                           status === 'cancelled' ? 'CANCELLED' :
                           status === 'expired' ? 'EXPIRED' :
                           status.toUpperCase()}
                        </span>
                      </div>
                    </div>

                    {swapped && (
                      <div className="order-hist-swap-row">
                        {swapIsNew && <span className="order-hist-swap-new">NEW</span>}
                        <span className="order-hist-swap-text">
                          {orderSwap.cloud ? 'Auto-executed (cloud)' : 'Swap executed'} · {swapSide === 'buy' ? 'spent' : 'received'} {Number(orderSwap.solAmount || 0).toFixed(4)} SOL
                          {solUsdPrice > 0 && orderSwap.solAmount > 0 ? ` ($${(orderSwap.solAmount * solUsdPrice).toFixed(2)})` : ''}
                        </span>
                        {orderSwap.signature ? (
                          <a
                            className="order-hist-swap-time"
                            href={`https://solscan.io/tx/${orderSwap.signature}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            onClick={(e) => e.stopPropagation()}
                          >
                            {timeAgo(orderSwap.ts)} ↗
                          </a>
                        ) : (
                          <span className="order-hist-swap-time">{timeAgo(orderSwap.ts)}</span>
                        )}
                      </div>
                    )}

                    {swapFailed && (
                      <div className="order-hist-swap-row order-hist-swap-row--failed">
                        <span className="order-hist-swap-text">
                          Auto-{swapSide} failed · {String(orderSwap.error).slice(0, 110)}
                        </span>
                        {orderSwap.signature ? (
                          <a
                            className="order-hist-swap-time"
                            href={`https://solscan.io/tx/${orderSwap.signature}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            onClick={(e) => e.stopPropagation()}
                          >
                            {timeAgo(orderSwap.ts)} ↗
                          </a>
                        ) : (
                          <span className="order-hist-swap-time">{timeAgo(orderSwap.ts)}</span>
                        )}
                      </div>
                    )}

                    {(() => {
                      const isExecuted = status === 'executed' || status === 'completed';
                      const { percent, usdAmount, costUsd, proceedsSol, costSol } = computeFillStats(order, transactions, solUsdPrice);
                      // Only show when there's a real round trip to report.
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

                    {/* (dead code — active orders return early above) */}
                    {status === 'active' && (
                      <>
                        {/* EXPIRED ORDER WARNING */}
                        {isExpired && (
                          <div className="expired-order-warning">
                            <div className="warning-header">
                              <span className="warning-icon">⚠️</span>
                              <strong>ORDER EXPIRED - FUNDS LOCKED IN ESCROW</strong>
                            </div>
                            <p className="warning-text">
                              This order expired on <strong>{formatDate(expiresAt)}</strong>. Your <strong>{estimatedValue > 0 ? `${estimatedValue.toFixed(4)} SOL` : 'funds'}</strong> are currently held in Jupiter's escrow program and will NOT be returned automatically.
                            </p>
                            <div className="escrow-info">
                              <div>
                                <strong>🔒 Escrow Program:</strong>
                                <br />
                                <a 
                                  href="https://solscan.io/account/jupoNjAxXgZ4rjzxzPMP4oxduvQsQtZzyknqvzYNrNu"
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="escrow-link"
                                >
                                  jupoNjAx...Nrnu ↗
                                </a>
                              </div>
                              {orderId && orderId !== 'unknown' && (
                                <div>
                                  <strong>📦 Order Account:</strong>
                                  <br />
                                  <a 
                                    href={`https://solscan.io/account/${orderId}`}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="escrow-link"
                                  >
                                    {orderId.slice(0, 8)}...{orderId.slice(-6)} ↗
                                  </a>
                                </div>
                              )}
                            </div>
                            <div className="recovery-instructions">
                              <div className="instructions-title">
                                🔧 TO RECOVER YOUR FUNDS:
                              </div>
                              <div className="instruction-item">
                                <strong>Option 1:</strong> Click the "Cancel Order" button below
                              </div>
                              <div className="instruction-item">
                                <strong>Option 2:</strong> Visit Jupiter's interface
                                <div className="jupiter-link-container">
                                  <a 
                                    href="https://jup.ag/limit"
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="jupiter-link"
                                  >
                                    🔗 Open Jupiter Limit Orders ↗
                                  </a>
                                </div>
                              </div>
                            </div>
                            <p className="warning-footer">
                              ⚡ Your {estimatedValue > 0 ? `${estimatedValue.toFixed(4)} SOL` : 'funds'} won't be returned automatically - you must cancel manually!
                            </p>
                          </div>
                        )}

                        {/* ESCROW INFO BADGE - Show for all active orders */}
                        {!isExpired && (
                          <div className="escrow-info-badge">
                            <div className="escrow-badge-icon">🔒</div>
                            <div className="escrow-badge-content">
                              <div className="escrow-badge-title">
                                Funds Held in Jupiter Escrow
                              </div>
                              <div className="escrow-badge-text">
                                Your <strong>{estimatedValue > 0 ? `${estimatedValue.toFixed(4)} SOL` : 'funds'}</strong> are securely held in a Program Derived Address (PDA) until the order executes or you cancel it.
                              </div>
                              <div className="escrow-badge-links">
                                <a 
                                  href="https://solscan.io/account/jupoNjAxXgZ4rjzxzPMP4oxduvQsQtZzyknqvzYNrNu"
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="badge-link"
                                >
                                  📋 View Escrow Program ↗
                                </a>
                                {orderId && orderId !== 'unknown' && (
                                  <a 
                                    href={`https://solscan.io/account/${orderId}`}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="badge-link"
                                  >
                                    📦 View Order Account ↗
                                  </a>
                                )}
                              </div>
                              <div className="escrow-badge-note">
                                <div>
                                  <strong>ℹ️ Important:</strong> If this order expires, your funds will remain in escrow. You must manually cancel the order to retrieve them.
                                </div>
                                <div className="cancel-options">
                                  <span>Cancel below or via</span>
                                  <a 
                                    href="https://jup.ag/limit"
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="jupiter-inline-link"
                                  >
                                    🔗 Jupiter Interface ↗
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
                                <div className="price-source-badge live">
                                  ✓ Live Price
                                </div>
                              )}
                              {order.currentPriceSource === 'fallback-trigger' && (
                                <div className="price-source-badge fallback" title="Price API unavailable - showing trigger price">
                                  ⚠️ Using Trigger
                                </div>
                              )}
                            </div>
                            <div className="price-arrow">
                              {orderType === 'buy' ? (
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
                            <div className="detail-icon">💰</div>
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
                            <div className="detail-icon">⏱️</div>
                            <div className="detail-content">
                              <div className="detail-label">Created</div>
                              <div className="detail-value-large">{createdAgo}</div>
                            </div>
                          </div>
                          
                          <div className="detail-card">
                            <div className="detail-icon">⏰</div>
                            <div className="detail-content">
                              <div className="detail-label">Expires In</div>
                              <div className={`detail-value-large ${expiryWarning ? 'expiry-warning' : ''}`}>
                                {expiryText}
                              </div>
                            </div>
                          </div>
                          
                          <div className="detail-card">
                            <div className="detail-icon">💵</div>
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
                            <span className="info-icon">📅</span>
                            <span className="info-text">Created on {formatDate(createdAt)}</span>
                          </div>
                          {orderId && orderId !== 'unknown' && (
                            <div className="info-row">
                              <span className="info-icon">🔑</span>
                              <span className="info-text">Order ID: {orderId.slice(0, 8)}...{orderId.slice(-6)}</span>
                            </div>
                          )}
                          {/* Transaction Signatures with Solscan Links */}
                          {order.createTxSignature && (
                            <div className="info-row">
                              <span className="info-icon">📝</span>
                              <span className="info-text">
                                Create TX:{' '}
                                <a 
                                  href={`https://solscan.io/tx/${order.createTxSignature}`}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="tx-link"
                                >
                                  {order.createTxSignature.slice(0, 8)}...{order.createTxSignature.slice(-6)} ↗
                                </a>
                              </span>
                            </div>
                          )}
                          {order.updateTxSignature && (
                            <div className="info-row">
                              <span className="info-icon">🔄</span>
                              <span className="info-text">
                                Update TX:{' '}
                                <a 
                                  href={`https://solscan.io/tx/${order.updateTxSignature}`}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="tx-link"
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
                          >
                            {cancellingOrder === orderId 
                              ? '⏳ Cancelling...' 
                              : isExpired 
                                ? '⚡ CANCEL & RETRIEVE FUNDS' 
                                : '🗑️ Cancel Order'}
                          </button>
                          
                          {/* Always show Jupiter link as backup option */}
                          <p className="cancel-note">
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
                              className="jupiter-cancel-link"
                            >
                              {isExpired ? 'manage on Jupiter ↗' : 'canceling on Jupiter ↗'}
                            </a>
                          </p>
                        </div>
                      </>
                    )}

                    {/* Price history */}
                    <div className="order-hist-price-section">
                      <div className="order-hist-divider" />
                      <div className="order-hist-row">
                        <span className="order-hist-label">{orderType === 'sell' ? 'SELL PRICE' : 'BUY PRICE'}</span>
                        <span className="order-hist-val order-hist-price">${formatPrice(triggerPrice * solUsdPrice)}</span>
                      </div>
                      {amount > 0 && (
                        <div className="order-hist-row">
                          <span className="order-hist-label">AMOUNT</span>
                          <span className="order-hist-val">{formatTokenAmount(amount)} {tokenSymbol}</span>
                        </div>
                      )}
                      {estimatedValue > 0 && (
                        <div className="order-hist-row">
                          <span className="order-hist-label">
                            {status === 'executed' || status === 'completed'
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
              })}
            </div>
          )}
          </div>
          </div>
        </div>
      </div>

      {/* Limit Order Info Modal */}
      {showLimitOrderInfo && (
        <div className="limit-order-info-modal" onClick={() => setShowLimitOrderInfo(false)}>
          <div className="limit-order-info-content" onClick={(e) => e.stopPropagation()}>
            <button 
              className="close-modal-btn"
              onClick={() => setShowLimitOrderInfo(false)}
            >
              ✕
            </button>
            
            <h2>What are Limit Orders?</h2>
            
            <div className="info-section">
              <h3>The Basics</h3>
              <p>
                A Moonfeed <strong>limit order</strong> monitors the token price you choose. When the
                market reaches that target, Moonfeed sends you a notification so you can open and approve
                the trade in your wallet.
              </p>
            </div>

            <div className="info-section">
              <h3>How It Works</h3>
              <ul>
                <li><strong>Set Your Price:</strong> Choose the exact price you want to buy or sell at</li>
                <li><strong>Price Monitoring:</strong> Moonfeed watches for the market to reach your target</li>
                <li><strong>Get Notified:</strong> Moonfeed alerts you when the trade is ready</li>
                <li><strong>You Approve:</strong> Open the alert and approve the swap in your wallet</li>
                <li><strong>Full Control:</strong> Remove the alert at any time</li>
              </ul>
            </div>

            <div className="info-section">
              <h3>Benefits</h3>
              <ul>
                <li><strong>Price Control:</strong> You decide the exact price, no surprises</li>
                <li><strong>No Constant Watching:</strong> Moonfeed watches the target and notifies you</li>
                <li><strong>Reduced Slippage:</strong> No more getting rekt by market orders</li>
                <li><strong>Self-Custody:</strong> Moonfeed cannot execute the trade for you</li>
              </ul>
            </div>

            <div className="info-section">
              <h3>Things to Know</h3>
              <ul>
                <li>Orders may not fill if the market doesn't reach your price</li>
                <li>You can set expiration times to auto-cancel orders</li>
                <li>Small fees apply for creating and canceling orders</li>
                <li>Orders are stored on-chain via Jupiter's DCA/Limit Order program</li>
              </ul>
            </div>

            <div className="info-section powered-by">
              <p>
                <strong>Powered by Jupiter Exchange</strong> - The leading DEX aggregator on Solana
              </p>
            </div>

            <button 
              className="got-it-btn"
              onClick={() => setShowLimitOrderInfo(false)}
            >
              Got it!
            </button>
          </div>
        </div>
      )}

      {/* Order Action Popup */}
      {selectedOrder && (
        <div className="order-action-overlay" onClick={() => setSelectedOrder(null)}>
          <div className="order-action-popup" onClick={(e) => e.stopPropagation()}>
            {/* Header */}
            <div className="order-action-header">
              <div className="order-action-token-row">
                {selectedOrder.tokenImage ? (
                  <img src={selectedOrder.tokenImage} alt={selectedOrder.tokenSymbol} className="order-action-avatar" />
                ) : (
                  <div className="order-action-avatar order-action-avatar-placeholder">
                    {selectedOrder.tokenSymbol?.slice(0, 2)}
                  </div>
                )}
                <div>
                  <div className="order-action-symbol">{selectedOrder.tokenSymbol}</div>
                  <div className="order-action-name">{selectedOrder.tokenName}</div>
                </div>
                <span className={`order-action-type-badge order-card-type-${selectedOrder.orderType}`}>
                  {selectedOrder.orderType === 'sell' ? '↑ SELL' : '↓ BUY'}
                </span>
              </div>
              <div className="order-action-prices">
                <span className="order-action-price-item">
                  <span className="order-action-price-label">Now</span>
                  <span className="order-action-price-val">{formatPrice(selectedOrder.currentPrice)} SOL</span>
                </span>
                <span className="order-action-arrow">›</span>
                <span className="order-action-price-item">
                  <span className="order-action-price-label">Target</span>
                  <span className="order-action-price-val order-card-price-target">{formatPrice(selectedOrder.triggerPrice)} SOL</span>
                </span>
              </div>
            </div>

            {/* Actions */}
            <div className="order-action-buttons">
              {selectedOrder.isHistory ? (
                <>
                  {/* History order actions: Chart, Buy */}
                  <button
                    className="order-action-btn order-action-btn-chart"
                    onClick={() => {
                      setSelectedOrder(null);
                      onCoinClick?.({
                        mintAddress: selectedOrder.tokenMint,
                        address: selectedOrder.tokenMint,
                        symbol: selectedOrder.tokenSymbol,
                        name: selectedOrder.tokenName,
                        image: selectedOrder.tokenImage,
                        banner: selectedOrder.banner,
                        pairAddress: selectedOrder.pairAddress,
                      });
                    }}
                  >
                    <span>Chart</span>
                  </button>

                  <button
                    className="order-action-btn order-action-btn-buy"
                    onClick={() => {
                      setSelectedOrder(null);
                      onTradeClick?.({
                        mintAddress: selectedOrder.tokenMint,
                        address: selectedOrder.tokenMint,
                        symbol: selectedOrder.tokenSymbol,
                        name: selectedOrder.tokenName,
                        image: selectedOrder.tokenImage,
                        banner: selectedOrder.banner,
                        pairAddress: selectedOrder.pairAddress,
                      });
                    }}
                  >
                    <span>Buy</span>
                  </button>
                </>
              ) : (
                <>
                  {/* Active order actions: View Chart, View on Jupiter, Cancel */}
                  <button
                    className="order-action-btn order-action-btn-chart"
                    onClick={() => {
                      setSelectedOrder(null);
                      onCoinClick?.({
                        mintAddress: selectedOrder.tokenMint,
                        address: selectedOrder.tokenMint,
                        symbol: selectedOrder.rawOrder?.tokenSymbol,
                        name: selectedOrder.rawOrder?.tokenName,
                        image: selectedOrder.tokenImage,
                        banner: selectedOrder.dexBanner?.banner || selectedOrder.rawOrder?.tokenBannerImage || null,
                        pairAddress: selectedOrder.resolvedPairAddress,
                      });
                    }}
                  >
                    <span>View Chart</span>
                  </button>

                  <a
                    className="order-action-btn order-action-btn-jupiter"
                    href={`https://jup.ag/limit/${publicKey?.toString() || ''}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={() => setSelectedOrder(null)}
                  >
                    <span>View on Jupiter</span>
                  </a>

                  <button
                    className="order-action-btn order-action-btn-cancel"
                    disabled={cancellingOrder === selectedOrder.orderId}
                    onClick={() => {
                      const id = selectedOrder.orderId;
                      setSelectedOrder(null);
                      handleCancelOrder(id);
                    }}
                  >
                    <span>{cancellingOrder === selectedOrder.orderId ? 'Cancelling…' : 'Cancel Order'}</span>
                  </button>
                </>
              )}
            </div>

            <button className="order-action-dismiss" onClick={() => setSelectedOrder(null)}>
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Active order detail: chart with buy/sell markers + primary cancel-and-cashout button */}
      {orderDetailOrder && (
        <OrderDetailView
          order={orderDetailOrder}
          walletAddress={publicKey?.toString()}
          solUsdPrice={solUsdPrice}
          cancelling={cancellingOrder === orderDetailOrder.orderId}
          onCancel={(id) => {
            setOrderDetailOrder(null);
            handleCancelOrder(id);
          }}
          onBack={() => setOrderDetailOrder(null)}
          onCoinClick={(coinData) => {
            setOrderDetailOrder(null);
            onCoinClick?.(coinData);
          }}
          jupiterLink={`https://jup.ag/limit/${publicKey?.toString() || ''}`}
        />
      )}
    </div>
  );
};

export default OrdersView;
