/**
 * Wallet Tracker Routes
 * Handles wallet information and analytics from Solana Tracker API
 * 
 * Available Endpoints:
 * - GET /api/wallet/:owner - Full wallet data (portfolio, PnL, stats)
 * - GET /api/wallet/:owner/basic - Basic info only (faster, lighter)
 * - GET /api/wallet/:owner/chart - Historical portfolio value chart data
 * - GET /api/wallet/:owner/trades - Recent trades list
 * - GET /api/wallet/:owner/page/:page - Paginated holdings/trades
 */

const express = require('express');
const fetch = require('node-fetch');
const BirdeyeWalletService = require('../services/birdeyeWalletService');
const SolscanWalletService = require('../services/solscanWalletService');
const HeliusWalletService = require('../services/heliusWalletService');
const DexCheckWalletService = require('../services/dexcheckWalletService');
const WalletCacheStore = require('../services/walletCacheStore');
const { normalizeIndexedTrade, mergeWalletTrades } = require('../utils/walletTradeHistory');
const router = express.Router();

// Initialize services
const birdeyeService = new BirdeyeWalletService();
const solscanService = new SolscanWalletService();
const heliusService = new HeliusWalletService();
const dexcheckService = new DexCheckWalletService();

// Wallet data cache to prevent duplicate API calls
const walletCache = new Map();
const WALLET_CACHE_TTL = 3 * 60 * 1000; // 3 minutes
const WALLET_STALE_CACHE_MAX = 24 * 60 * 60 * 1000;
const walletCacheStore = new WalletCacheStore();

walletCacheStore.initialize()
  .then((persisted) => {
    for (const [key, value] of persisted.entries()) walletCache.set(key, value);
  })
  .catch((error) => console.warn('⚠️ Wallet cache hydrate failed:', error.message));

const setWalletCache = (key, value) => {
  walletCache.set(key, value);
  walletCacheStore.scheduleSave(walletCache);
};

const getFreshWalletCache = (key, ttl = WALLET_CACHE_TTL) => {
  const cached = walletCache.get(key);
  if (!cached || (Date.now() - cached.timestamp) >= ttl) return null;
  return cached;
};

const getUsableWalletCache = (key) => {
  const cached = walletCache.get(key);
  if (!cached || !cached.timestamp || (Date.now() - cached.timestamp) >= WALLET_STALE_CACHE_MAX) return null;
  return cached;
};

// Upstream calls must never hang the request indefinitely — bound every fetch.
const FETCH_TIMEOUT_MS = 5000;
const fetchWithTimeout = (url, options = {}, ms = FETCH_TIMEOUT_MS) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return fetch(url, { ...options, signal: controller.signal }).finally(() => clearTimeout(timer));
};

const pendingWalletAnalytics = new Map();
const pendingTrackerRequests = new Map();
const pendingPositionDetails = new Map();
const warmQueue = [];
const warmingWallets = new Set();
let warmQueueActive = false;

const buildHeliusAnalyticsResponse = (owner, heliusData) => {
  const trading = heliusData.trading || {};
  const solActivity = heliusData.solActivity || {};
  const tokens = heliusData.tokens || [];
  const closedPositions = trading.closedTrades ?? 0;
  const totalTrades = trading.totalTrades ?? 0;

  return {
    success: true,
    wallet: owner,
    timestamp: new Date().toISOString(),
    isHeliusData: true,
    hasData: heliusData.hasData !== false,
    winRate: 0,
    totalProfit: 0,
    roi: 0,
    avgHoldTimeSecs: null,
    trading: {
      totalTrades,
      uniqueTokens: trading.uniqueTokens ?? tokens.length,
      activePositions: trading.activeTrades ?? 0,
      closedPositions,
      winningPositions: 0,
      losingPositions: 0
    },
    pnl: {
      realized: 0,
      unrealized: 0,
      total: 0,
      invested: Number(solActivity.totalSpent) || 0,
      proceeds: Number(solActivity.totalReceived) || 0
    },
    recentActivity: heliusData.recentActivity || [],
    dataSources: { solanaTracker: false, helius: true },
    partial: true,
    partialReason: 'Solana Tracker analytics unavailable; PnL and win rate require a price-valued history.'
  };
};

const fetchWalletAnalyticsData = async (owner, { allowStale = true } = {}) => {
  const SOLANA_TRACKER_API_KEY = process.env.SOLANA_TRACKER_API_KEY;
  const cacheKey = `wallet-pnlv2-${owner}`;
  const freshCached = getFreshWalletCache(cacheKey);
  if (freshCached) return freshCached.data;

  const staleCached = allowStale ? getUsableWalletCache(cacheKey) : null;
  if (staleCached) {
    setTimeout(() => {
      fetchWalletAnalyticsData(owner, { allowStale: false }).catch((error) => {
        console.warn(`⚠️ Stale wallet refresh failed for ${owner.slice(0, 4)}...: ${error.details || error.message}`);
      });
    }, 0);
    return { ...staleCached.data, cached: true, stale: true };
  }

  const existing = pendingWalletAnalytics.get(owner);
  if (existing) return existing;

  const promise = (async () => {
    console.log(`🔍 Fetching wallet analytics for: ${owner.slice(0, 4)}...${owner.slice(-4)}`);

    const stData = SOLANA_TRACKER_API_KEY
      ? await fetchWithTimeout(`https://data.solanatracker.io/v2/pnl/wallets/${owner}`, {
          headers: { 'x-api-key': SOLANA_TRACKER_API_KEY, 'Content-Type': 'application/json' }
        }).then(r => r.ok ? r.json() : null).catch(() => null)
      : null;

    if (!stData) {
      console.warn(`⚠️ Solana Tracker unavailable; using Helius fallback for wallet ${owner.slice(0, 4)}...`);
      const heliusData = await heliusService.getWalletAnalytics(owner);
      if (!heliusData.success) {
        const error = new Error('Failed to fetch wallet analytics');
        error.details = heliusData.error;
        throw error;
      }

      const fallbackData = buildHeliusAnalyticsResponse(owner, heliusData);
      setWalletCache(cacheKey, { data: fallbackData, timestamp: Date.now() });
      return fallbackData;
    }

    const summary = stData.summary || {};
    const analysis = stData.analysis || {};
    const stats = stData.stats || {};

    const combinedData = {
      success: true,
      wallet: owner,
      timestamp: new Date().toISOString(),
      isSolanaTrackerData: true,
      isHeliusData: true,
      hasData: true,
      identity: stData.identity || null,
      winRate: analysis.winRate ?? 0,
      totalProfit: summary.pnl?.realized ?? 0,
      roi: summary.roi ?? 0,
      avgHoldTimeSecs: summary.timing?.avgHoldTimeSecs ?? null,
      trading: {
        totalTrades: summary.counts?.trades ?? 0,
        uniqueTokens: summary.counts?.tokensTraded ?? 0,
        activePositions: stats.holding ?? 0,
        closedPositions: stats.sold ?? 0,
        winningPositions: analysis.tokens?.winning ?? 0,
        losingPositions: analysis.tokens?.losing ?? 0,
      },
      pnl: {
        realized: summary.pnl?.realized ?? 0,
        unrealized: summary.pnl?.unrealized ?? 0,
        total: summary.pnl?.total ?? 0,
        invested: summary.invested ?? 0,
        proceeds: summary.proceeds ?? 0,
      },
      dexcheck: null,
      dataSources: {
        solanaTracker: true,
        dexcheck: false
      }
    };

    setWalletCache(cacheKey, { data: combinedData, timestamp: Date.now() });
    console.log(`✅ Wallet analytics ready — winRate: ${combinedData.winRate}%, trades: ${combinedData.trading.totalTrades}`);
    return combinedData;
  })();

  pendingWalletAnalytics.set(owner, promise);
  promise.catch(() => {}).finally(() => pendingWalletAnalytics.delete(owner));
  return promise;
};

const processWarmQueue = async () => {
  if (warmQueueActive) return;
  warmQueueActive = true;

  while (warmQueue.length) {
    const item = warmQueue.shift();
    const owner = item?.address;
    if (!owner || warmingWallets.has(owner)) continue;

    warmingWallets.add(owner);
    try {
      const jobs = [fetchWalletAnalyticsData(owner, { allowStale: false })];
      if (item.includeTrades !== false) {
        jobs.push(callSolanaTrackerAPI(`/wallet/${owner}/trades`, `wallet-trades-${owner}`));
      }
      if (item.includePositions !== false) {
        jobs.push(fetchWalletPositions(owner, 200));
      }
      const results = await Promise.allSettled(jobs);
      for (const result of results) {
        if (result.status === 'rejected') {
          console.warn(`⚠️ Warm wallet data failed for ${owner.slice(0, 4)}...: ${result.reason?.message}`);
        }
      }
    } catch (error) {
      console.warn(`⚠️ Warm wallet analytics failed for ${owner.slice(0, 4)}...: ${error.details || error.message}`);
    } finally {
      warmingWallets.delete(owner);
    }
    // Space out upstream calls when draining a large batch (e.g. whale-list stats warm).
    if (warmQueue.length) await new Promise((r) => setTimeout(r, 300));
  }

  warmQueueActive = false;
};

// Helper function to call Solana Tracker API
const callSolanaTrackerAPI = async (endpoint, cacheKey) => {
  const SOLANA_TRACKER_API_KEY = process.env.SOLANA_TRACKER_API_KEY;
  const SOLANA_TRACKER_BASE_URL = 'https://data.solanatracker.io';

  if (!SOLANA_TRACKER_API_KEY) {
    throw new Error('SOLANA_TRACKER_API_KEY not configured');
  }

  // Check cache first
  const cached = walletCache.get(cacheKey);
  const freshCached = getFreshWalletCache(cacheKey);
  if (freshCached) {
    console.log(`💾 Returning cached data for: ${cacheKey} (age: ${Math.round((Date.now() - freshCached.timestamp) / 1000)}s)`);
    return { data: freshCached.data, cached: true, timestamp: new Date(freshCached.timestamp).toISOString() };
  }

  const refresh = () => {
    const pending = pendingTrackerRequests.get(cacheKey);
    if (pending) return pending;
    const request = fetchSolanaTrackerData(endpoint, cacheKey)
      .finally(() => pendingTrackerRequests.delete(cacheKey));
    pendingTrackerRequests.set(cacheKey, request);
    return request;
  };

  if (cached && Date.now() - cached.timestamp < WALLET_STALE_CACHE_MAX) {
    refresh().catch(() => {});
    return {
      data: cached.data,
      cached: true,
      stale: true,
      timestamp: new Date(cached.timestamp).toISOString(),
    };
  }
  return refresh();
};

const fetchSolanaTrackerData = async (endpoint, cacheKey) => {
  const SOLANA_TRACKER_API_KEY = process.env.SOLANA_TRACKER_API_KEY;
  const SOLANA_TRACKER_BASE_URL = 'https://data.solanatracker.io';
  const apiUrl = `${SOLANA_TRACKER_BASE_URL}${endpoint}`;
  console.log(`📡 API URL: ${apiUrl}`);

  const response = await fetchWithTimeout(apiUrl, {
    method: 'GET',
    headers: {
      'x-api-key': SOLANA_TRACKER_API_KEY,
      'Content-Type': 'application/json'
    }
  });

  if (!response.ok) {
    const errorText = await response.text();
    console.error(`❌ Solana Tracker API error: ${response.status} ${response.statusText}`);
    console.error(`❌ Response body: ${errorText}`);
    throw new Error(`API error: ${response.status} - ${errorText}`);
  }

  const data = await response.json();
  
  console.log(`✅ API Response status: ${response.status}`);
  console.log(`📊 Response data preview:`, JSON.stringify(data).substring(0, 300));
  console.log(`📊 Response keys:`, data ? Object.keys(data) : 'no data');
  
  // Cache the result
  setWalletCache(cacheKey, {
    data: data,
    timestamp: Date.now()
  });

  return { data, cached: false, timestamp: new Date().toISOString() };
};

const POSITION_CACHE_TTL = 60 * 1000; // 1 minute — position value moves with live price

/**
 * POST /api/wallet/warm
 * Background-warm tracked wallets so repeat profile/trade loads come from the
 * persistent cache instead of cold upstream wallet history calls.
 */
router.post('/warm', (req, res) => {
  const wallets = Array.isArray(req.body?.wallets) ? req.body.wallets : [];
  const includeTrades = req.body?.includeTrades !== false;
  const includePositions = req.body?.includePositions === true;
  const priority = req.body?.priority === true;

  const queued = [];
  for (const wallet of wallets.slice(0, 20)) {
    const address = typeof wallet === 'string' ? wallet : wallet?.address;
    if (!address || address.length < 32 || address.length > 60) continue;
    const queuedIndex = warmQueue.findIndex((item) => item.address === address);
    if (warmingWallets.has(address)) continue;
    if (queuedIndex >= 0 && !priority) continue;
    if (queuedIndex >= 0) warmQueue.splice(queuedIndex, 1);

    const analyticsFresh = getFreshWalletCache(`wallet-pnlv2-${address}`);
    const tradesFresh = getFreshWalletCache(`wallet-trades-${address}`);
    const positionsFresh = getFreshWalletCache(`wallet-positions-${address}-200`, POSITIONS_CACHE_TTL);
    if (analyticsFresh && (!includeTrades || tradesFresh) && (!includePositions || positionsFresh)) continue;

    const item = { address, includeTrades, includePositions };
    if (priority) warmQueue.unshift(item);
    else warmQueue.push(item);
    queued.push(address);
  }

  processWarmQueue();
  res.json({ success: true, queued: queued.length, pending: warmQueue.length, warming: warmingWallets.size });
});

/**
 * GET /api/wallet/whale-leaderboard
 * Solana Tracker top-traders leaderboard — the wallets moving the biggest money
 * right now, with win percentages. Cached 30 minutes.
 */
const LEADERBOARD_CACHE_TTL = 30 * 60 * 1000;
router.get('/whale-leaderboard', async (req, res) => {
  try {
    const cached = walletCache.get('whale-leaderboard');
    let data;
    if (cached?.data && (Date.now() - cached.timestamp) < LEADERBOARD_CACHE_TTL) {
      data = cached.data;
    } else {
      const result = await callSolanaTrackerAPI(
        '/top-traders/all?expandPnl=false&sortBy=total',
        'whale-leaderboard'
      );
      data = result.data;
    }

    const wallets = (data?.wallets || []).map((w) => ({
      address: w.wallet,
      winRate: w.summary?.winPercentage ?? null,
      totalPnl: w.summary?.total ?? null,
      realizedPnl: w.summary?.realized ?? null,
      totalInvested: w.summary?.totalInvested ?? null,
      wins: w.summary?.totalWins ?? null,
      losses: w.summary?.totalLosses ?? null,
    })).filter((w) => w.address);

    res.json({ success: true, wallets });
  } catch (error) {
    console.error('❌ whale-leaderboard error:', error.message);
    res.status(502).json({ success: false, error: 'Leaderboard unavailable' });
  }
});

/**
 * POST /api/wallet/stats-batch
 * Cached-only win rate / PnL for a list of wallets (curated whale list).
 * Serves whatever is in the persistent wallet cache (up to 7 days old — fine
 * for a list display) and background-warms the misses via the existing queue,
 * so this never fans out into a burst of upstream calls.
 */
const STATS_BATCH_MAX_AGE = 7 * 24 * 60 * 60 * 1000;
const STATS_BATCH_WARM_CAP = 60;
const lastTradeAtFromCache = (address) => {
  const cached = walletCache.get(`wallet-trades-${address}`);
  const firstTrade = cached?.data?.trades?.[0];
  return firstTrade?.time ?? null;
};

router.post('/stats-batch', (req, res) => {
  const addresses = Array.isArray(req.body?.addresses) ? req.body.addresses.slice(0, 200) : [];
  const stats = {};
  let warmed = 0;

  for (const address of addresses) {
    if (typeof address !== 'string' || address.length < 32 || address.length > 60) continue;
    const cached = walletCache.get(`wallet-pnlv2-${address}`);
    const hasAnalytics = cached?.data && (Date.now() - cached.timestamp) < STATS_BATCH_MAX_AGE;
    const lastTradeAt = lastTradeAtFromCache(address);

    if (hasAnalytics) {
      stats[address] = {
        winRate: cached.data.winRate ?? null,
        realizedPnl: cached.data.pnl?.realized ?? null,
        totalTrades: cached.data.trading?.totalTrades ?? null,
        lastTradeAt,
      };
    } else {
      stats[address] = lastTradeAt ? { winRate: null, realizedPnl: null, totalTrades: null, lastTradeAt } : null;
    }

    if ((!hasAnalytics || lastTradeAt == null)
      && warmed < STATS_BATCH_WARM_CAP
      && !warmingWallets.has(address)
      && !warmQueue.some((item) => item.address === address)) {
      warmQueue.push({ address, includeTrades: true });
      warmed++;
    }
  }

  if (warmed) processWarmQueue();
  res.json({ success: true, stats, warming: warmed });
});

/**
 * GET /api/wallet/token-decimals/:mint
 * Authoritative mint decimals via Helius. Exists because the client-side
 * fallbacks (tokens.jup.ag misses fresh mints; public RPC 403s from devices)
 * silently guessed 6 — a 9-decimal mint then corrupts every local amount 1000x.
 */
const tokenDecimalsCache = new Map(); // mint -> decimals (immutable on-chain)
router.get('/token-decimals/:mint', async (req, res) => {
  try {
    const { mint } = req.params;
    if (!mint || mint.length < 32) {
      return res.status(400).json({ success: false, error: 'Invalid mint' });
    }
    if (tokenDecimalsCache.has(mint)) {
      return res.json({ success: true, mint, decimals: tokenDecimalsCache.get(mint), cached: true });
    }
    const { Connection, PublicKey } = require('@solana/web3.js');
    const { HELIUS_RPC_URL } = require('../solanaRpcConfig');
    const connection = new Connection(HELIUS_RPC_URL, 'confirmed');
    const supply = await connection.getTokenSupply(new PublicKey(mint));
    const decimals = supply?.value?.decimals;
    if (typeof decimals !== 'number') throw new Error('No decimals in supply response');
    tokenDecimalsCache.set(mint, decimals);
    if (tokenDecimalsCache.size > 2000) {
      tokenDecimalsCache.delete(tokenDecimalsCache.keys().next().value);
    }
    res.json({ success: true, mint, decimals });
  } catch (error) {
    console.error('❌ Error fetching token decimals:', error.message);
    res.status(500).json({ success: false, error: 'Failed to fetch token decimals', details: error.message });
  }
});

/**
 * GET /api/wallet/:owner/balance?mint=<mint>
 * On-chain SOL balance (no mint) or SPL/Token-2022 balance for a specific mint,
 * read via Helius RPC. Exists so the browser never has to hit the public
 * mainnet-beta RPC directly (heavily rate-limited / flaky from client-side).
 */
router.get('/:owner/balance', async (req, res) => {
  try {
    const { owner } = req.params;
    const { mint } = req.query;
    if (!owner) {
      return res.status(400).json({ success: false, error: 'Wallet address is required' });
    }

    const { Connection, PublicKey } = require('@solana/web3.js');
    const { HELIUS_RPC_URL } = require('../solanaRpcConfig');
    const connection = new Connection(HELIUS_RPC_URL, 'confirmed');
    const ownerKey = new PublicKey(owner);

    if (!mint) {
      const lamports = await connection.getBalance(ownerKey);
      return res.json({ success: true, owner, sol: lamports / 1e9 });
    }

    const mintKey = new PublicKey(mint);
    const accounts = await connection.getParsedTokenAccountsByOwner(ownerKey, { mint: mintKey });
    let amount = 0;
    let amountRaw = 0n;
    let decimals = null;
    for (const acc of accounts.value) {
      const tokenAmount = acc.account.data.parsed?.info?.tokenAmount;
      if (!tokenAmount) continue;
      amount += Number(tokenAmount.uiAmountString ?? tokenAmount.uiAmount) || 0;
      try { amountRaw += BigInt(tokenAmount.amount || '0'); } catch (_) { /* non-numeric */ }
      if (typeof tokenAmount.decimals === 'number') decimals = tokenAmount.decimals;
    }
    // amountRaw + decimals are the on-chain truth — clients must prefer them over
    // reconstructing raw amounts from the UI amount with guessed decimals.
    res.json({ success: true, owner, mint, amount, amountRaw: amountRaw.toString(), decimals });
  } catch (error) {
    console.error('❌ Error fetching wallet balance:', error.message);
    res.status(500).json({ success: false, error: 'Failed to fetch wallet balance', details: error.message });
  }
});

/**
 * GET /api/wallet/:owner/position/:mint
 * Single wallet+token position (entry/exit price & market cap, PnL) — used for the
 * FOMO-style "most recent trade" detail view. One lightweight upstream call, no
 * need to fetch/parse the wallet's whole trade history.
 */
router.get('/:owner/position/:mint', async (req, res) => {
  try {
    const { owner, mint } = req.params;
    if (!owner || !mint) {
      return res.status(400).json({ success: false, error: 'Wallet address and token mint are required' });
    }

    const cacheKey = `wallet-position-${owner}-${mint}`;
    const cached = walletCache.get(cacheKey);
    const freshCached = getFreshWalletCache(cacheKey, POSITION_CACHE_TTL);
    if (freshCached) {
      return res.json(freshCached.data);
    }

    if (cached && Date.now() - cached.timestamp < WALLET_STALE_CACHE_MAX) {
      if (!pendingPositionDetails.has(cacheKey)) {
        const refresh = fetchAndNormalizePosition(owner, mint, cacheKey)
          .catch((error) => console.warn(`⚠️ Wallet position refresh failed for ${owner.slice(0, 4)}...: ${error.message}`))
          .finally(() => pendingPositionDetails.delete(cacheKey));
        pendingPositionDetails.set(cacheKey, refresh);
      }
      return res.json({ ...cached.data, cached: true, stale: true });
    }

    if (pendingPositionDetails.has(cacheKey)) {
      return res.json(await pendingPositionDetails.get(cacheKey));
    }
    const pending = fetchAndNormalizePosition(owner, mint, cacheKey)
      .finally(() => pendingPositionDetails.delete(cacheKey));
    pendingPositionDetails.set(cacheKey, pending);
    res.json(await pending);
  } catch (error) {
    console.error('❌ Error fetching wallet position:', error.message);
    res.status(error.status || 500).json({ success: false, error: 'Failed to fetch wallet position', details: error.message });
  }
});

async function fetchAndNormalizePosition(owner, mint, cacheKey) {
  const SOLANA_TRACKER_API_KEY = process.env.SOLANA_TRACKER_API_KEY;
  if (!SOLANA_TRACKER_API_KEY) {
    const error = new Error('SOLANA_TRACKER_API_KEY not configured');
    error.status = 502;
    throw error;
  }

  const response = await fetchWithTimeout(
    `https://data.solanatracker.io/v2/pnl/wallets/${owner}/tokens/${mint}`,
    { headers: { 'x-api-key': SOLANA_TRACKER_API_KEY, 'Content-Type': 'application/json' } }
  );

  if (!response.ok) {
    const error = new Error(response.status === 404 ? 'No position found for this wallet/token' : 'Failed to fetch position data');
    error.status = response.status === 404 ? 404 : 502;
    throw error;
  }

  const d = await response.json();
  const data = normalizePositionDetail(owner, { ...d, token: mint });
  setWalletCache(cacheKey, { data, timestamp: Date.now() });
  return data;
}

const normalizePositionDetail = (owner, d) => {
  const meta = d.meta || {};
  const volume = d.volume || {};
  const timing = d.timing || {};
  const current = d.current || {};
  const avgEntryPrice = volume.tokensBought ? volume.buyUsd / volume.tokensBought : null;
  const avgExitPrice = volume.tokensSold ? volume.sellUsd / volume.tokensSold : null;
  const supply = current.price ? meta.marketCap / current.price : null;
  const avgEntryMarketCap = supply && avgEntryPrice ? avgEntryPrice * supply : null;
  const avgExitMarketCap = supply && avgExitPrice ? avgExitPrice * supply : null;

  return {
    success: true,
    wallet: owner,
    mint: d.token,
    symbol: meta.symbol || 'Unknown',
    name: meta.name || meta.symbol || 'Unknown',
    image: meta.image || null,
    currentPrice: current.price ?? meta.price ?? null,
    currentMarketCap: meta.marketCap ?? null,
    pnl: d.pnl || { realized: 0, unrealized: 0, total: 0 },
    invested: d.invested ?? 0,
    proceeds: d.proceeds ?? 0,
    roi: d.roi ?? 0,
    avgEntryPrice,
    avgExitPrice,
    avgEntryMarketCap,
    avgExitMarketCap,
    counts: d.counts || { buys: 0, sells: 0, total: 0 },
    timing,
    timestamp: new Date().toISOString()
  };
};

/**
 * GET /api/wallet/:owner/positions?limit=
 * Every token this wallet has traded, newest first, each with realized +
 * unrealized PnL, cost basis, current value and token meta — ONE upstream
 * call. Powers the profile coin grids (PnL on every tile) so the client never
 * has to fan out per-mint /position/:mint requests. Fresh for 60s, and a
 * stale copy (≤24h) is served instantly while a refresh runs in the background.
 */
const POSITIONS_CACHE_TTL = 60 * 1000;
const pendingPositions = new Map();
const normalizePosition = (p) => {
  const pnl = p.pnl || {};
  const current = p.current || {};
  const meta = p.meta || {};
  const timing = p.timing || {};
  const holding = Number(current.balance) > 0;
  return {
    mint: p.token,
    symbol: meta.symbol || 'Unknown',
    name: meta.name || meta.symbol || 'Unknown',
    image: meta.image || null,
    marketCap: meta.marketCap ?? null,
    price: current.price ?? meta.price ?? null,
    holding,
    balance: Number(current.balance) || 0,
    currentValue: Number(current.value) || 0,
    // Average cost per token (USD) — lets the client show Entry/PnL for coins
    // bought outside Moonfeed where no local buy record exists.
    avgCostUsd: Number(current.avgCost) > 0
      ? Number(current.avgCost)
      : (Number(p.volume?.tokensBought) > 0 ? Number(p.volume.buyUsd) / Number(p.volume.tokensBought) : null),
    invested: Number(p.invested) || 0,
    proceeds: Number(p.proceeds) || 0,
    roi: Number(p.roi) || 0,
    pnl: {
      realized: Number(pnl.realized) || 0,
      unrealized: Number(pnl.unrealized) || 0,
      total: Number(pnl.total) || 0,
    },
    counts: p.counts || { buys: 0, sells: 0, total: 0 },
    firstTrade: timing.firstTrade ?? null,
    lastTrade: timing.lastTrade ?? null,
    lastBuy: timing.lastBuy ?? null,
    lastSell: timing.lastSell ?? null,
  };
};

const fetchWalletPositions = async (owner, limit) => {
  const cacheKey = `wallet-positions-${owner}-${limit}`;
  const fresh = getFreshWalletCache(cacheKey, POSITIONS_CACHE_TTL);
  if (fresh) return fresh.data;

  const refresh = async () => {
    const SOLANA_TRACKER_API_KEY = process.env.SOLANA_TRACKER_API_KEY;
    if (!SOLANA_TRACKER_API_KEY) {
      const error = new Error('SOLANA_TRACKER_API_KEY not configured');
      error.status = 502;
      throw error;
    }
    const response = await fetchWithTimeout(
      `https://data.solanatracker.io/v2/pnl/wallets/${owner}/positions?limit=${limit}&sortBy=lastTrade`,
      { headers: { 'x-api-key': SOLANA_TRACKER_API_KEY, 'Content-Type': 'application/json' } },
      8000
    );
    if (!response.ok) {
      const error = new Error(response.status === 404 ? 'No positions found' : 'Failed to fetch positions');
      error.status = response.status === 404 ? 404 : 502;
      throw error;
    }
    const d = await response.json();
    const rawPositions = d.positions || [];
    const positions = rawPositions.map(normalizePosition)
      .sort((a, b) => (b.lastTrade || 0) - (a.lastTrade || 0));
    const positionTimestamp = Date.now();
    for (const raw of rawPositions.slice(0, 40)) {
      if (!raw?.token) continue;
      const detail = normalizePositionDetail(owner, raw);
      setWalletCache(`wallet-position-${owner}-${raw.token}`, {
        data: detail,
        timestamp: positionTimestamp,
      });
    }
    const data = {
      success: true,
      wallet: owner,
      positions,
      stats: d.stats || null,
      total: d.pagination?.total ?? positions.length,
      hasMore: Boolean(d.pagination?.hasMore),
      complete: d.complete !== false,
      timestamp: new Date().toISOString(),
    };
    setWalletCache(cacheKey, { data, timestamp: positionTimestamp });
    return data;
  };

  const stale = getUsableWalletCache(cacheKey);
  if (stale) {
    if (!pendingPositions.has(cacheKey)) {
      const p = refresh().catch(() => {}).finally(() => pendingPositions.delete(cacheKey));
      pendingPositions.set(cacheKey, p);
    }
    return { ...stale.data, cached: true, stale: true };
  }
  if (pendingPositions.has(cacheKey)) return pendingPositions.get(cacheKey);
  const promise = refresh().finally(() => pendingPositions.delete(cacheKey));
  pendingPositions.set(cacheKey, promise);
  return promise;
};

router.get('/:owner/positions', async (req, res) => {
  try {
    const { owner } = req.params;
    if (!owner) return res.status(400).json({ success: false, error: 'Wallet address is required' });
    const limit = Math.min(200, Math.max(20, parseInt(req.query.limit) || 100));
    res.json(await fetchWalletPositions(owner, limit));
  } catch (error) {
    if (error.status === 404) return res.json({ success: true, positions: [], stats: null, total: 0, hasMore: false });
    console.error('❌ Error fetching wallet positions:', error.message);
    res.status(error.status || 500).json({ success: false, error: error.message || 'Failed to fetch wallet positions' });
  }
});

/**
 * GET /api/wallet/:owner
 * Fetch wallet analytics using Solana Tracker PnL V2 API (single HTTP call, all-time accurate data)
 */
router.get('/:owner', async (req, res) => {
  try {
    const { owner } = req.params;

    if (!owner) {
      return res.status(400).json({ success: false, error: 'Wallet address is required' });
    }
    res.json(await fetchWalletAnalyticsData(owner));

  } catch (error) {
    console.error('❌ Error fetching wallet data:', error.message);
    res.status(500).json({ success: false, error: 'Failed to fetch wallet data', details: error.message });
  }
});

/**
 * GET /api/wallet/:owner/basic
 * Fetch basic wallet information (lighter/faster than full endpoint)
 * Returns: Essential stats without detailed holdings
 */
router.get('/:owner/basic', async (req, res) => {
  try {
    const { owner } = req.params;
    
    if (!owner) {
      return res.status(400).json({
        success: false,
        error: 'Wallet address is required'
      });
    }

    console.log(`🔍 Fetching basic wallet data for: ${owner.slice(0, 4)}...${owner.slice(-4)}`);

    const result = await callSolanaTrackerAPI(`/wallet/${owner}/basic`, `wallet-basic-${owner}`);
    
    console.log(`✅ Successfully fetched basic wallet data`);

    res.json({
      success: true,
      ...result
    });

  } catch (error) {
    console.error('❌ Error fetching basic wallet data:', error.message);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch basic wallet data',
      details: error.message
    });
  }
});

/**
 * GET /api/wallet/:owner/chart
 * Fetch historical portfolio value chart data
 * Returns: Time-series data of portfolio value for charting
 */
router.get('/:owner/chart', async (req, res) => {
  try {
    const { owner } = req.params;
    
    if (!owner) {
      return res.status(400).json({
        success: false,
        error: 'Wallet address is required'
      });
    }

    console.log(`🔍 Fetching wallet chart data for: ${owner.slice(0, 4)}...${owner.slice(-4)}`);

    const result = await callSolanaTrackerAPI(`/wallet/${owner}/chart`, `wallet-chart-${owner}`);
    
    console.log(`✅ Successfully fetched wallet chart data`);

    res.json({
      success: true,
      ...result
    });

  } catch (error) {
    console.error('❌ Error fetching wallet chart data:', error.message);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch wallet chart data',
      details: error.message
    });
  }
});

/**
 * GET /api/wallet/:owner/trades
 * Fetch recent trades for a wallet
 * Returns: List of recent buy/sell transactions with details
 */
router.get('/:owner/trades', async (req, res) => {
  try {
    const { owner } = req.params;
    
    if (!owner) {
      return res.status(400).json({
        success: false,
        error: 'Wallet address is required'
      });
    }

    console.log(`🔍 Fetching wallet trades for: ${owner.slice(0, 4)}...${owner.slice(-4)}`);

    try {
      const result = await callSolanaTrackerAPI(`/wallet/${owner}/trades`, `wallet-trades-${owner}`);
      console.log(`✅ Successfully fetched wallet trades from Solana Tracker`);
      return res.json({ success: true, ...result });
    } catch (trackerError) {
      console.warn(`⚠️ Solana Tracker trades unavailable; using Helius fallback: ${trackerError.message}`);
      const heliusResult = await heliusService.getSwapTransactions(owner, 50);
      if (!heliusResult.success) {
        return res.status(502).json({ success: false, error: 'Failed to fetch wallet trades', details: heliusResult.error });
      }

      const trades = (heliusResult.transactions || []).map((swap) => ({
        tx: swap.signature || swap.id,
        type: swap.type,
        mint: swap.tokenMint,
        symbol: swap.tokenSymbol || 'Unknown',
        name: swap.tokenName || swap.tokenSymbol || 'Unknown',
        image: swap.tokenImage || null,
        solAmount: swap.type === 'buy' ? swap.inputAmount : swap.outputAmount,
        time: swap.timestamp
      }));

      return res.json({
        success: true,
        data: { trades },
        trades,
        count: trades.length,
        cached: heliusResult.cached || false,
        fallback: 'helius'
      });
    }

  } catch (error) {
    console.error('❌ Error fetching wallet trades:', error.message);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch wallet trades',
      details: error.message
    });
  }
});

/**
 * GET /api/wallet/:owner/swaps
 * Fetch swap/trade transaction history for a wallet
 * Returns: List of swap transactions (buys/sells) from Helius
 */
router.get('/:owner/swaps', async (req, res) => {
  try {
    const { owner } = req.params;
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 50));
    
    if (!owner) {
      return res.status(400).json({
        success: false,
        error: 'Wallet address is required'
      });
    }

    console.log(`🔍 Fetching swap transactions for: ${owner.slice(0, 4)}...${owner.slice(-4)}`);

    // A SWAP-only enhanced index can omit newer Jupiter trades despite HTTP 200.
    // Merge the independent recent-trades index, including cloud-executed exits.
    const [helius, tracker] = await Promise.allSettled([
      heliusService.getSwapTransactions(owner, limit),
      callSolanaTrackerAPI(`/wallet/${owner}/trades`, `wallet-trades-${owner}`),
    ]);
    const warnings = [];
    const sources = [];
    let heliusTrades = [];
    let indexedTrades = [];
    if (helius.status === 'fulfilled' && helius.value.success) {
      heliusTrades = helius.value.transactions || [];
      sources.push('helius');
    } else {
      warnings.push('Enhanced swap history is unavailable.');
      console.warn('[wallet-history] Helius unavailable:', helius.status === 'rejected' ? helius.reason.message : helius.value.error);
    }
    const rows = tracker.status === 'fulfilled' ? (tracker.value.data?.trades || tracker.value.trades) : null;
    if (Array.isArray(rows)) {
      sources.push('solana-tracker');
      for (const row of rows) {
        try {
          const trade = normalizeIndexedTrade(row, owner);
          if (trade) indexedTrades.push(trade);
        } catch (error) {
          console.warn('[wallet-history] invalid indexed trade:', row?.tx, error.message);
          warnings.push('An indexed trade could not be decoded.');
        }
      }
    } else {
      warnings.push('Recent trade index is unavailable.');
      console.warn('[wallet-history] recent index unavailable:', tracker.status === 'rejected' ? tracker.reason.message : 'Invalid trade response');
    }
    if (!sources.length) {
      return res.status(502).json({ success: false, error: 'Wallet trade history is unavailable', warnings });
    }
    const transactions = mergeWalletTrades(heliusTrades, indexedTrades).slice(0, limit);
    res.json({ success: true, wallet: owner, transactions, count: transactions.length, sources, partial: warnings.length > 0, warnings });

  } catch (error) {
    console.error('❌ Error fetching swap transactions:', error.message);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch swap transactions',
      details: error.message
    });
  }
});

/**
 * GET /api/wallet/:owner/page/:page
 * Fetch paginated wallet data (holdings/trades)
 * Returns: Paginated list of positions or transactions
 */
router.get('/:owner/page/:page', async (req, res) => {
  try {
    const { owner, page } = req.params;
    
    if (!owner) {
      return res.status(400).json({
        success: false,
        error: 'Wallet address is required'
      });
    }

    const pageNum = parseInt(page) || 1;
    
    if (pageNum < 1) {
      return res.status(400).json({
        success: false,
        error: 'Page number must be >= 1'
      });
    }

    console.log(`🔍 Fetching wallet page ${pageNum} for: ${owner.slice(0, 4)}...${owner.slice(-4)}`);

    const result = await callSolanaTrackerAPI(
      `/wallet/${owner}/page/${pageNum}`, 
      `wallet-page-${owner}-${pageNum}`
    );
    
    console.log(`✅ Successfully fetched wallet page ${pageNum}`);

    res.json({
      success: true,
      page: pageNum,
      ...result
    });

  } catch (error) {
    console.error('❌ Error fetching wallet page:', error.message);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch wallet page',
      details: error.message
    });
  }
});

/**
 * GET /api/wallet/:owner/analytics
 * Fetch comprehensive wallet analytics using Birdeye API
 * Returns: PnL, net worth, trading stats, transaction history
 */
router.get('/:owner/analytics', async (req, res) => {
  try {
    const { owner } = req.params;
    
    if (!owner) {
      return res.status(400).json({
        success: false,
        error: 'Wallet address is required'
      });
    }

    console.log(`🔍 Fetching Birdeye analytics for: ${owner.slice(0, 4)}...${owner.slice(-4)}`);

    const analyticsData = await birdeyeService.getComprehensiveWalletData(owner);
    
    if (!analyticsData.success) {
      return res.status(500).json({
        success: false,
        error: 'Failed to fetch wallet analytics',
        details: analyticsData.error
      });
    }

    console.log(`✅ Successfully fetched Birdeye analytics`);

    res.json(analyticsData);

  } catch (error) {
    console.error('❌ Error fetching wallet analytics:', error.message);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch wallet analytics',
      details: error.message
    });
  }
});

module.exports = router;
