require('dotenv').config();
const express = require('express');
const v8 = require('v8');

// Safety net: never let a stray upstream rejection (e.g. GeckoTerminal 429) crash the
// whole server. Log and keep running — individual requests already handle their errors.
process.on('unhandledRejection', (reason) => {
  console.error('⚠️ [unhandledRejection]', reason?.message || reason);
});
process.on('uncaughtException', (err) => {
  console.error('⚠️ [uncaughtException]', err?.message || err);
});

const cors = require('cors');
const compression = require('compression'); // Add compression
const fetch = require('node-fetch');
const http = require('http');
const { connectDB } = require('./config/database'); // MongoDB connection
const CoinStorage = require('./coin-storage');
const NewCoinStorage = require('./new-coin-storage');
const priceEngine = require('./services/priceEngine');
const WebSocketServer = require('./services/websocketServer');
const BirdeyeWebSocketProxy = require('./birdeyeWebSocketProxy');
const PriceWebSocketServer = require('./priceWebSocketServer');
const WebSocketRouter = require('./websocketRouter');
const JupiterLivePriceService = require('./jupiterLivePriceService');
const SolanaNativePriceService = require('./solanaNativePriceService'); // ACCURATE real-time prices from DexScreener
const dexscreenerService = require('./dexscreenerService');
const rugcheckService = require('./rugcheckService');
const RugcheckAutoProcessor = require('./rugcheckAutoProcessor');
const rugcheckBatchProcessor = require('./services/RugcheckBatchProcessor'); // New batch processor
const dexscreenerAutoEnricher = require('./dexscreenerAutoEnricher');
const trendingAutoRefresher = require('./trendingAutoRefresher');
const newFeedAutoRefresher = require('./newFeedAutoRefresher');
const dextrendingAutoRefresher = require('./dextrendingAutoRefresher');
const solanaTransactionService = require('./solanaTransactionService');
const walletRoutes = require('./routes/walletRoutes');
const triggerRoutes = require('./routes/trigger');
const searchRoutes = require('./routes/search');
const affiliateRoutes = require('./routes/affiliates');
const commentsRoutes = require('./routes/comments');
const usersRoutes = require('./routes/users');
const copyTradeRoutes = require('./routes/copyTrade');
const pushRoutes = require('./routes/push');
const softOrderRoutes = require('./routes/softOrders');
const pushMonitors = require('./services/pushMonitors');
const onDemandEnrichment = require('./services/OnDemandEnrichmentService');
const xTrendsService = require('./services/xTrendsService');
const xFeedService = require('./services/xFeedService');
const geckoTerminalService = require('./geckoTerminalService');
const chartDataService = require('./chartDataService');
const { getJupiterReferralService } = require('./services/jupiterReferralService');

const app = express();
const PORT = process.env.PORT || 3001;
const coinStorage = new CoinStorage();
const newCoinStorage = new NewCoinStorage();
const CustomCoinStorage = require('./custom-coin-storage');
const customCoinStorage = new CustomCoinStorage();

function getMemoryMB() {
  const memory = process.memoryUsage();
  return {
    rss: Math.round(memory.rss / 1048576),
    heapUsed: Math.round(memory.heapUsed / 1048576),
    heapTotal: Math.round(memory.heapTotal / 1048576),
    heapLimit: Math.round(v8.getHeapStatistics().heap_size_limit / 1048576),
    external: Math.round(memory.external / 1048576),
    arrayBuffers: Math.round(memory.arrayBuffers / 1048576)
  };
}

// Middleware
// level 4 ≈ same wire size as the default (6) on JSON but ~40% less CPU per
// response — keeps the event loop free for feed building under load.
app.use(compression({ level: 4 }));
app.use(cors({
  origin: [
    'http://localhost:5173', 
    'http://localhost:5174', 
    'http://localhost:5175',  // Added for current frontend port
    'http://localhost:3000',
    'https://moonfeed.app',
    'https://www.moonfeed.app',
    'https://api.moonfeed.app',
    'https://moonfeed-frontend1.vercel.app',  // Vercel default domain
    'capacitor://localhost',  // Capacitor iOS
    'ionic://localhost',      // Capacitor Android/alt
    'http://localhost',       // Capacitor local WebView (http scheme)
    'https://localhost'       // Capacitor Android default WebView (https scheme)
  ],
  credentials: true
}));
app.use(express.json());

// Version endpoint to verify deployment
app.get('/api/version', (req, res) => {
  res.json({
    version: '2.0.0',
    deploymentDate: '2025-10-14T07:30:00Z',
    features: {
      walletTracker: true,
      topTraders: true,
      enrichedCoins: true,
      jupiterLivePrices: true
    },
    commit: '95ed14d',
    timestamp: new Date().toISOString()
  });
});

// Health check endpoint for Render deployment
app.get('/api/health', (req, res) => {
  res.status(200).json({
    status: 'healthy',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    memoryMB: getMemoryMB()
  });
});

setInterval(() => {
  const memory = getMemoryMB();
  const level = memory.rss >= 1600 ? '⚠️ ' : '';
  console.log(`${level}🧠 Memory: rss=${memory.rss}MB heap=${memory.heapUsed}/${memory.heapTotal}MB external=${memory.external}MB buffers=${memory.arrayBuffers}MB limit=${memory.heapLimit}MB`);
}, 60 * 1000).unref();

// Mount wallet routes
app.use('/api/wallet', walletRoutes);

// Mount Copy Trade routes
app.use('/api/copy-trade', copyTradeRoutes);

// Mount Jupiter Trigger routes
app.use('/api/trigger', triggerRoutes);

// Mount Jupiter Ultra Search routes
app.use('/api/search', searchRoutes);

// Mount Affiliate routes
app.use('/api/affiliates', affiliateRoutes);

// Admin dashboard for affiliate management (page is public, data requires ADMIN_API_KEY)
app.get('/admin/affiliates', (req, res) => {
  res.sendFile(require('path').join(__dirname, 'admin', 'affiliate-dashboard.html'));
});

// Influencer self-service portal (page is public, data requires the affiliate's own password)
app.get('/affiliate/portal', (req, res) => {
  res.sendFile(require('path').join(__dirname, 'admin', 'affiliate-portal.html'));
});

// Mount Comments routes
app.use('/api/comments', commentsRoutes);

// Mount User profile routes
app.use('/api/users', usersRoutes);

// Mount push-notification device registry
app.use('/api/push', pushRoutes);

// Mount generated wallet avatars (notification images for wallet alerts)
app.use('/api/avatar', require('./routes/avatar'));

// Helius enhanced-webhook receiver (tracked-wallet swaps, 1 credit/event)
app.use('/api/webhook/helius', require('./routes/heliusWebhook'));

// Mount soft (server-monitored) limit orders
app.use('/api/soft-orders', softOrderRoutes);

// Instant-trade swap builder/broadcaster for the in-app trading wallet
app.use('/api/instant-trade', require('./routes/instantTrade'));
app.use('/api/cloud-exec', require('./routes/cloudExec'));

// First-party product analytics (ingest is public, dashboard aggregations need ADMIN_API_KEY)
app.use('/api/analytics', require('./routes/analytics'));

// Translate non-English coin names/descriptions for display (public, no key required)
app.use('/api/translate', require('./routes/translate'));

// X (Twitter) trending events matched to coins (Grok Live Search, cached server-side)
app.get('/api/x-trends', async (req, res) => {
  try {
    const data = await xTrendsService.getTrends();
    res.json({ success: true, ...data });
  } catch (error) {
    console.error('❌ /api/x-trends error:', error.message);
    res.status(500).json({ success: false, error: 'Failed to load X trends' });
  }
});

// Live X feed: tracked accounts' tweets + the pump.fun coins launched off them
app.get('/api/x-feed', (req, res) => {
  res.json({ success: true, trendsEnabled: xTrendsService.isEnabled(), ...xFeedService.getFeed({ limit: Number(req.query.limit) || 80 }) });
});

app.get('/api/x-feed/stream', (req, res) => xFeedService.attachStream(req, res));

app.get('/api/x-feed/status', require('./middleware/adminAuth'), (req, res) => {
  res.json({ success: true, ...xFeedService.getStatus() });
});

// ═══════════════════════════════════════════════════════════════
// 🪐 JUPITER REFERRAL API ENDPOINTS
// ═══════════════════════════════════════════════════════════════

const jupiterReferral = getJupiterReferralService();

// Get referral configuration for a specific token
// Frontend can use this to get the feeAccount for Jupiter swaps
app.get('/api/jupiter/referral/config/:tokenMint', async (req, res) => {
  try {
    const { tokenMint } = req.params;
    
    if (!tokenMint || tokenMint.length < 32) {
      return res.status(400).json({
        success: false,
        error: 'Invalid token mint address'
      });
    }

    const config = await jupiterReferral.getReferralConfig(tokenMint);
    
    if (!config) {
      return res.status(500).json({
        success: false,
        error: 'Failed to generate referral config'
      });
    }

    res.json({
      success: true,
      referralAccount: config.referralAccount,
      feeAccount: config.feeAccount,
      feeBps: config.feeBps,
      feePercentage: (config.feeBps / 100).toFixed(2) + '%'
    });
  } catch (error) {
    console.error('❌ Error getting referral config:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Get referral account information
app.get('/api/jupiter/referral/info', async (req, res) => {
  try {
    const info = await jupiterReferral.getReferralAccountInfo();
    
    res.json({
      success: true,
      ...info
    });
  } catch (error) {
    console.error('❌ Error getting referral account info:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Check if fee token account exists for a mint
app.get('/api/jupiter/referral/token-account/:tokenMint', async (req, res) => {
  try {
    const { tokenMint } = req.params;
    
    if (!tokenMint || tokenMint.length < 32) {
      return res.status(400).json({
        success: false,
        error: 'Invalid token mint address'
      });
    }

    const accountInfo = await jupiterReferral.checkTokenAccountExists(tokenMint);
    
    res.json({
      success: true,
      ...accountInfo
    });
  } catch (error) {
    console.error('❌ Error checking token account:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Get accumulated fees for a token
app.get('/api/jupiter/referral/fees/:tokenMint', async (req, res) => {
  try {
    const { tokenMint } = req.params;
    
    if (!tokenMint || tokenMint.length < 32) {
      return res.status(400).json({
        success: false,
        error: 'Invalid token mint address'
      });
    }

    const fees = await jupiterReferral.getAccumulatedFees(tokenMint);
    
    res.json({
      success: true,
      ...fees
    });
  } catch (error) {
    console.error('❌ Error getting accumulated fees:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Get referral link for Jupiter swap UI
app.get('/api/jupiter/referral/link/:tokenMint', (req, res) => {
  try {
    const { tokenMint } = req.params;
    
    if (!tokenMint || tokenMint.length < 32) {
      return res.status(400).json({
        success: false,
        error: 'Invalid token mint address'
      });
    }

    const link = jupiterReferral.getReferralLink(tokenMint);
    
    res.json({
      success: true,
      referralLink: link,
      tokenMint
    });
  } catch (error) {
    console.error('❌ Error generating referral link:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// ═══════════════════════════════════════════════════════════════

// 📊 Unified Chart Data endpoint — Helius RPC (no GeckoTerminal dependency)
// Works for ANY token with a mint address, across ALL feeds
app.get('/api/chart-data/:mintAddress', async (req, res) => {
  try {
    const { mintAddress } = req.params;
    const { timeframe = '5m' } = req.query;

    if (!mintAddress || mintAddress.length < 30) {
      return res.status(400).json({ error: 'Invalid mint address' });
    }

    const result = await chartDataService.getChartData(mintAddress, timeframe);

    if (!result.data || result.data.length === 0) {
      return res.status(404).json({
        error: 'No chart data available yet',
        source: result.source,
        mintAddress,
        timeframe,
      });
    }

    res.json({
      success: true,
      data: result.data,
      source: result.source,
      pricePoints: result.pricePoints,
      solPriceUsd: result.solPriceUsd,
      candles: result.data.length,
      timeframe,
      mintAddress,
      timestamp: new Date().toISOString(),
    });

  } catch (error) {
    const rateLimited = error.response?.status === 429 || /429|max usage/i.test(error.message || '');
    if (rateLimited) {
      return res.status(503).json({
        error: 'Chart data temporarily unavailable',
        reason: 'upstream_rate_limited',
      });
    }
    console.error(`❌ [ChartData] Error for ${req.params.mintAddress}:`, error.message);
    res.status(500).json({
      error: 'Failed to fetch chart data',
      details: error.message,
    });
  }
});

// ═══════════════════════════════════════════════════════════════

// 📊 GeckoTerminal Historical Price Data endpoint
app.get('/api/coins/:tokenAddress/historical-prices', async (req, res) => {
  try {
    const { tokenAddress } = req.params;
    const { 
      timeframe = '5m', 
      limit = 100,
      network = 'solana' 
    } = req.query;

    console.log(`📊 [API] Historical prices requested for ${tokenAddress.substring(0, 8)}... (timeframe: ${timeframe}, limit: ${limit})`);

    // Validate token address
    if (!tokenAddress || tokenAddress.length < 32) {
      return res.status(400).json({
        success: false,
        error: 'Invalid token address'
      });
    }

    // Fetch historical data from GeckoTerminal
    const historicalData = await geckoTerminalService.getTokenHistoricalData(
      network, 
      tokenAddress, 
      { 
        timeframe: geckoTerminalService.mapTimeframe(timeframe), 
        limit: parseInt(limit) 
      }
    );

    // Format for chart consumption
    const formattedData = geckoTerminalService.formatChartData(historicalData);

    console.log(`✅ [API] Returning ${formattedData.length} historical price points`);

    res.json({
      success: true,
      tokenAddress,
      network,
      timeframe,
      dataPoints: formattedData.length,
      poolUsed: historicalData.pool_used,
      data: formattedData,
      source: 'GeckoTerminal',
      timestamp: new Date().toISOString()
    });

  } catch (error) {
    console.error(`❌ [API] Error fetching historical prices:`, error.message);
    
    // Return a more helpful error response
    res.status(error.message.includes('No pools found') ? 404 : 500).json({
      success: false,
      error: error.message,
      tokenAddress: req.params.tokenAddress,
      timestamp: new Date().toISOString()
    });
  }
});

// In-memory cache for GeckoTerminal data
const geckoCache = new Map();
const GECKO_CACHE_DURATION = 30 * 60 * 1000; // 30 minutes for OHLCV data (prevent rate limits)
const GECKO_POOL_CACHE_DURATION = 60 * 60 * 1000; // 60 minutes for pool info
const GECKO_STALE_CACHE_MAX = 24 * 60 * 60 * 1000; // On-ERROR fallback ceiling: serve cache up to 24h old only when the upstream API fails (rate limit / 5xx)

// Fresh window by timeframe. Intraday charts refresh quickly so candles stay near-live;
// higher timeframes barely move, so they stay cached longer to conserve the GeckoTerminal
// rate budget. After this window we actually re-fetch instead of serving stale on the happy path.
function geckoFreshTtl(timeframe) {
  if (timeframe === 'minute') return 90 * 1000;    // 1.5 min
  if (timeframe === 'hour') return 15 * 60 * 1000; // 15 min
  return GECKO_CACHE_DURATION;                      // day / other
}

// Request deduplication - prevent multiple simultaneous requests to same endpoint
const pendingGeckoRequests = new Map();

// CoinGecko Pro key (paid tier). When set, OHLCV goes through CoinGecko's onchain Pro API
// (300 req/min on Basic) instead of the keyless GeckoTerminal endpoint (~30 req/min).
// Same data + response shape, so it's a drop-in. Falls back to keyless when unset.
const COINGECKO_API_KEY = process.env.COINGECKO_API_KEY || '';
function geckoOhlcvRequest(network, poolAddress, timeframe, params) {
  if (COINGECKO_API_KEY) {
    return {
      url: `https://pro-api.coingecko.com/api/v3/onchain/networks/${network}/pools/${poolAddress}/ohlcv/${timeframe}?${params}`,
      headers: { 'Accept': 'application/json', 'x-cg-pro-api-key': COINGECKO_API_KEY },
    };
  }
  return {
    url: `https://api.geckoterminal.com/api/v2/networks/${network}/pools/${poolAddress}/ohlcv/${timeframe}?${params}`,
    headers: {
      'Accept': 'application/json',
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
    },
  };
}

function coingeckoOnchainRequest(path, params = '') {
  const cleanPath = path.startsWith('/') ? path.slice(1) : path;
  const query = params ? `?${params}` : '';
  if (COINGECKO_API_KEY) {
    return {
      url: `https://pro-api.coingecko.com/api/v3/onchain/${cleanPath}${query}`,
      headers: { 'Accept': 'application/json', 'x-cg-pro-api-key': COINGECKO_API_KEY },
    };
  }
  return {
    url: `https://api.geckoterminal.com/api/v2/${cleanPath}${query}`,
    headers: {
      'Accept': 'application/json',
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
    },
  };
}

// Global outbound throttle for GeckoTerminal/CoinGecko calls. The pendingGeckoRequests map
// dedupes concurrent requests for the SAME pool/timeframe (see the proxy handler, which
// now actually populates it). This limiter bounds how many DIFFERENT pools we hit at once
// so we stay under the provider's rate limit. Limits are relaxed when a paid key is present.
const GECKO_MAX_CONCURRENT = COINGECKO_API_KEY ? 8 : 2;
const GECKO_MIN_SPACING_MS = COINGECKO_API_KEY ? 90 : 350;
let geckoActive = 0;
let geckoLastStart = 0;
const geckoWaiters = [];
function runThrottledGecko(fn) {
  return new Promise((resolve, reject) => {
    geckoWaiters.push({ fn, resolve, reject });
    drainGeckoQueue();
  });
}
function drainGeckoQueue() {
  if (geckoActive >= GECKO_MAX_CONCURRENT || geckoWaiters.length === 0) return;
  const wait = Math.max(0, GECKO_MIN_SPACING_MS - (Date.now() - geckoLastStart));
  setTimeout(() => {
    if (geckoActive >= GECKO_MAX_CONCURRENT || geckoWaiters.length === 0) return;
    const { fn, resolve, reject } = geckoWaiters.shift();
    geckoActive++;
    geckoLastStart = Date.now();
    Promise.resolve()
      .then(fn)
      .then(resolve, reject)
      .finally(() => { geckoActive--; drainGeckoQueue(); });
    drainGeckoQueue(); // allow up to MAX_CONCURRENT to start (spaced)
  }, wait);
}

// ─── Pool Address Resolver ───────────────────────────────────────
// Many feeds (trending, new, graduating) only have a mintAddress but no
// pairAddress / poolAddress.  The chart needs a pool address to fetch OHLCV
// data from GeckoTerminal.  This resolver looks up the top pool for a mint
// via DexScreener's token endpoint and caches the result for 2 hours.
const poolAddressCache = new Map(); // mintAddress -> { poolAddress, pairs, timestamp }
const POOL_CACHE_TTL = 2 * 60 * 60 * 1000; // 2 hours
const pendingPoolLookups = new Map(); // dedup concurrent lookups
const { rankAlternatePools, isUsableOhlcv, intervalSeconds } = require('./utils/chartPoolFallback');

/**
 * Fetch + cache the Solana pairs DexScreener knows for a mint, sorted by liquidity
 * (highest first). Shared by the pool resolver and the OHLCV fallback so a chart
 * never costs a second DexScreener call. Resolves to [] on failure.
 */
async function fetchSolanaPairs(mintAddress) {
  if (!mintAddress) return [];

  const cached = poolAddressCache.get(mintAddress);
  if (cached && Date.now() - cached.timestamp < POOL_CACHE_TTL) {
    return cached.pairs || [];
  }

  // Dedup concurrent lookups for the same mint
  if (pendingPoolLookups.has(mintAddress)) {
    return pendingPoolLookups.get(mintAddress);
  }

  const lookupPromise = (async () => {
    try {
      const fetch = require('node-fetch');
      const resp = await fetch(
        `https://api.dexscreener.com/latest/dex/tokens/${mintAddress}`,
        { headers: { 'User-Agent': 'Moonfeed/1.0' }, timeout: 8000 }
      );
      if (!resp.ok) return [];

      const data = await resp.json();
      const solanaPairs = (data.pairs || [])
        .filter(p => p.chainId === 'solana' && p.pairAddress)
        .map(p => ({
          chainId: p.chainId,
          pairAddress: p.pairAddress,
          dexId: p.dexId,
          quoteSymbol: p.quoteToken?.symbol || null,
          liquidity: { usd: parseFloat(p.liquidity?.usd) || 0 },
          volumeH24: parseFloat(p.volume?.h24) || 0,
        }))
        .sort((a, b) => b.liquidity.usd - a.liquidity.usd);

      // Cache result (even an empty list to avoid re-fetching)
      poolAddressCache.set(mintAddress, {
        poolAddress: solanaPairs[0]?.pairAddress || null,
        pairs: solanaPairs,
        timestamp: Date.now(),
      });

      // Evict oldest entries if cache grows too large
      if (poolAddressCache.size > 6000) {
        const oldest = poolAddressCache.keys().next().value;
        poolAddressCache.delete(oldest);
      }

      return solanaPairs;
    } catch (err) {
      console.warn(`[PoolResolver] Failed for ${mintAddress.substring(0, 8)}:`, err.message);
      return [];
    } finally {
      pendingPoolLookups.delete(mintAddress);
    }
  })();

  pendingPoolLookups.set(mintAddress, lookupPromise);
  return lookupPromise;
}

/**
 * Resolve the best pool/pair address for a given mint address.
 * Returns the pairAddress of the highest-liquidity Solana pool, or null.
 */
async function resolvePoolAddress(mintAddress) {
  const pairs = await fetchSolanaPairs(mintAddress);
  return pairs[0]?.pairAddress || null;
}

// Token → pool that the chart provider actually has candles for, learned when the
// top-liquidity pool came back empty. Lets every later timeframe request for that
// coin skip straight to the working pool instead of re-discovering it.
const chartPoolOverride = new Map(); // mintAddress -> { poolAddress, timestamp }
const CHART_POOL_OVERRIDE_TTL = 60 * 60 * 1000;
const EMPTY_OHLCV_CACHE_MS = 20 * 1000; // a just-created pool gets indexed within seconds — never pin "no data" for long

/**
 * Batch-resolve pool addresses for an array of coins that are missing pairAddress.
 * Processes in batches of 5 with a 300ms delay to stay under DexScreener rate limits.
 * Mutates the coin objects in place (adds pairAddress + poolAddress).
 */
async function resolvePoolAddressesForCoins(coins) {
  const needsLookup = coins.filter(c => !c.pairAddress && !c.poolAddress && c.mintAddress);
  if (needsLookup.length === 0) return;

  const BATCH = 5;
  let resolved = 0;

  for (let i = 0; i < needsLookup.length; i += BATCH) {
    const batch = needsLookup.slice(i, i + BATCH);

    await Promise.all(batch.map(async (coin) => {
      const pool = await resolvePoolAddress(coin.mintAddress);
      if (pool) {
        coin.pairAddress = pool;
        coin.poolAddress = pool;
        resolved++;
      }
    }));

    // Small delay between batches
    if (i + BATCH < needsLookup.length) {
      await new Promise(r => setTimeout(r, 300));
    }
  }

  console.log(`[PoolResolver] Resolved ${resolved}/${needsLookup.length} pool addresses`);
}
// ─────────────────────────────────────────────────────────────────

/**
 * 📊 Preload chart data for multiple coins in batches
 * This eliminates frontend rate limiting by fetching all chart data upfront
 */
async function preloadChartData(coins, options = {}) {
  const {
    batchSize = 2, // Process 2 coins at a time to avoid rate limits
    batchDelay = 2000, // 2 seconds between batches to be more conservative
    timeframe = 'minute',
    aggregate = 1,
    limit = 100
  } = options;

  console.log(`📊 Preloading chart data for ${coins.length} coins (batches of ${batchSize}, ${batchDelay}ms delay)...`);
  
  const startTime = Date.now();
  let successCount = 0;
  let cacheHits = 0;
  let staleCacheHits = 0;
  let failCount = 0;

  // Process coins in batches
  for (let i = 0; i < coins.length; i += batchSize) {
    const batch = coins.slice(i, i + batchSize);
    
    // Fetch chart data for this batch in parallel
    await Promise.all(batch.map(async (coin) => {
      try {
        const poolAddress = coin.pairAddress || coin.poolAddress || coin.address;
        if (!poolAddress) {
          console.log(`⚠️ No pool address for ${coin.symbol}, skipping chart preload`);
          failCount++;
          return;
        }

        const cacheKey = `ohlcv_solana_${poolAddress}_${timeframe}_${aggregate}_${limit}`;
        
        // Check cache - use ANY cached data if available (even if stale)
        const cached = geckoCache.get(cacheKey);
        if (cached) {
          const cacheAge = Date.now() - cached.timestamp;
          const isFresh = cacheAge < GECKO_CACHE_DURATION;
          
          if (isFresh) {
            cacheHits++;
            console.log(`✅ Fresh cache for ${coin.symbol} (${Math.round(cacheAge / 1000)}s old)`);
          } else {
            staleCacheHits++;
            console.log(`📦 Using stale cache for ${coin.symbol} (${Math.round(cacheAge / 60000)}min old, skipping API call)`);
          }
          
          // Add chart data to coin object from cache (fresh or stale)
          coin.chartData = cached.data?.data?.attributes?.ohlcv_list;
          
          // If fresh cache, no need to fetch API
          if (isFresh) {
            return;
          }
          // If stale but exists, use it and skip API to avoid rate limits
          return;
        }

        // Only fetch from API if NO cache exists at all
        console.log(`🌐 Fetching fresh data for ${coin.symbol} (no cache)...`);
        const params = new URLSearchParams({
          aggregate: aggregate.toString(),
          limit: limit.toString(),
          currency: 'usd'
        });
        const { url, headers } = geckoOhlcvRequest('solana', poolAddress, timeframe, params);

        const fetch = require('node-fetch');
        const response = await runThrottledGecko(() => fetch(url, {
          method: 'GET',
          headers,
          timeout: 10000
        }));

        if (!response.ok) {
          console.warn(`⚠️ GeckoTerminal API error for ${coin.symbol}: ${response.status}`);
          failCount++;
          return;
        }

        const data = await response.json();
        
        // Cache the response
        geckoCache.set(cacheKey, {
          data,
          timestamp: Date.now()
        });

        // Add chart data to coin object
        coin.chartData = data?.data?.attributes?.ohlcv_list;
        successCount++;
        console.log(`✅ Successfully fetched and cached data for ${coin.symbol}`);
        
      } catch (error) {
        console.warn(`⚠️ Failed to preload chart for ${coin.symbol}:`, error.message);
        failCount++;
      }
    }));

    // Wait between batches to avoid rate limiting
    if (i + batchSize < coins.length) {
      console.log(`⏳ Waiting ${batchDelay}ms before next batch...`);
      await new Promise(resolve => setTimeout(resolve, batchDelay));
    }
  }

  const duration = Date.now() - startTime;
  console.log(`✅ Chart preload complete: ${successCount} API calls, ${cacheHits} fresh cache, ${staleCacheHits} stale cache, ${failCount} failed (${duration}ms)`);
  console.log(`📊 ${coins.filter(c => c.chartData).length}/${coins.length} coins have chart data embedded`);
  
  return coins;
}

// Fetch (or serve from cache) one pool's OHLCV. Dedupes concurrent callers for the
// same key and runs the upstream call through the provider throttle. Resolves to
// { data, cached } or throws an error carrying .status/.body from upstream.
async function fetchPoolOhlcv({ network, poolAddress, timeframe, aggregate, limit, token }) {
  const cacheKey = `ohlcv_${network}_${poolAddress}_${timeframe}_${aggregate}_${limit}${token ? `_${token}` : ''}`;

  const cached = geckoCache.get(cacheKey);
  // An empty list is only ever cached briefly: a pool created seconds ago gets
  // indexed by the provider within moments, and a long-lived "no data" entry is
  // exactly what pins "No chart data yet" on a coin that is actively trading.
  const freshTtl = cached?.empty ? EMPTY_OHLCV_CACHE_MS : geckoFreshTtl(timeframe);
  if (cached && Date.now() - cached.timestamp < freshTtl) {
    return { data: cached.data, cached: true };
  }

  if (pendingGeckoRequests.has(cacheKey)) {
    try {
      return { data: await pendingGeckoRequests.get(cacheKey), cached: false };
    } catch (error) {
      // The in-flight request failed — fall through and try again below.
    }
  }

  const params = new URLSearchParams({
    aggregate: aggregate.toString(),
    limit: limit.toString(),
    currency: 'usd'
  });
  if (token) params.set('token', token);
  const { url, headers } = geckoOhlcvRequest(network, poolAddress, timeframe, params);

  const fetchPromise = (async () => {
    const fetch = require('node-fetch');
    const doFetch = () => fetch(url, { method: 'GET', headers, timeout: 15000 });
    let response = await runThrottledGecko(doFetch);
    if (response.status === 429) {
      console.log(`⏳ [Proxy] 429 for ${poolAddress}/${timeframe}, retrying once after backoff...`);
      await new Promise((r) => setTimeout(r, 800));
      response = await runThrottledGecko(doFetch);
    }
    if (!response.ok) {
      const errorText = await response.text();
      const err = new Error(`GeckoTerminal API error: ${response.status} ${response.statusText}`);
      err.status = response.status;
      err.body = errorText.substring(0, 200);
      throw err;
    }
    const data = await response.json();
    if (!data?.data?.attributes?.ohlcv_list) {
      throw new Error('Invalid OHLCV data format from GeckoTerminal');
    }
    geckoCache.set(cacheKey, { data, timestamp: Date.now(), empty: data.data.attributes.ohlcv_list.length === 0 });
    if (geckoCache.size > 2000) {
      geckoCache.delete(geckoCache.keys().next().value);
    }
    return data;
  })();

  pendingGeckoRequests.set(cacheKey, fetchPromise);
  // Cleanup must not create a second unhandled rejection path (Node exits on those).
  fetchPromise.catch(() => {}).finally(() => pendingGeckoRequests.delete(cacheKey));

  try {
    return { data: await fetchPromise, cached: false };
  } catch (error) {
    // On any upstream error, serve ANY cached data we have (even old) rather than failing.
    if (cached) {
      console.log(`⚠️ [Proxy] Error, serving stale cache for ${poolAddress}/${timeframe} (age: ${Math.round((Date.now() - cached.timestamp) / 60000)}min)`);
      return { data: cached.data, cached: true, stale: true };
    }
    throw error;
  }
}

// 📊 GeckoTerminal OHLCV Proxy endpoint (for chart data)
app.get('/api/geckoterminal/ohlcv/:network/:poolAddress/:timeframe', async (req, res) => {
  const { network, poolAddress, timeframe } = req.params;
  const { aggregate = 1, limit = 100 } = req.query;
  // Which side of the pool to price; GeckoTerminal defaults to the pool's base token,
  // which for pairs like ZEC/MASK is NOT the coin being charted.
  const token = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(req.query.token || '')) ? String(req.query.token) : '';
  const intervalSec = intervalSeconds(timeframe, aggregate);
  const usable = (data) => isUsableOhlcv(data?.data?.attributes?.ohlcv_list, intervalSec);

  try {
    // A pool we already learned the provider can chart for this coin wins over the
    // requested one (the requested one is the top-liquidity pool, which may be unpriced).
    const override = token ? chartPoolOverride.get(token) : null;
    const overridePool = override && Date.now() - override.timestamp < CHART_POOL_OVERRIDE_TTL ? override.poolAddress : null;
    const primaryPool = overridePool || poolAddress;

    const primary = await fetchPoolOhlcv({ network, poolAddress: primaryPool, timeframe, aggregate, limit, token });
    if (usable(primary.data) || !token) {
      if (!primary.cached) console.log(`✅ [Proxy] Returning ${primary.data.data.attributes.ohlcv_list.length} OHLCV data points for ${primaryPool}`);
      return res.json(overridePool
        ? { ...primary.data, meta: { requestedPool: poolAddress, poolUsed: primaryPool, fallback: true } }
        : primary.data);
    }

    // No (recent) candles on this pool. DexScreener ranks pools by liquidity, but the
    // chart provider may have nothing for that pool (exotic quote token, not indexed).
    // Try the coin's other liquid pools before telling the client there is no data.
    const alternates = rankAlternatePools(await fetchSolanaPairs(token), primaryPool);
    for (const altPool of alternates) {
      try {
        const alt = await fetchPoolOhlcv({ network, poolAddress: altPool, timeframe, aggregate, limit, token });
        if (!usable(alt.data)) continue;
        chartPoolOverride.set(token, { poolAddress: altPool, timestamp: Date.now() });
        if (chartPoolOverride.size > 3000) chartPoolOverride.delete(chartPoolOverride.keys().next().value);
        console.log(`🔀 [Proxy] ${token.slice(0, 8)}: pool ${poolAddress.slice(0, 8)} had no candles — using ${altPool.slice(0, 8)} (${alt.data.data.attributes.ohlcv_list.length} points)`);
        return res.json({ ...alt.data, meta: { requestedPool: poolAddress, poolUsed: altPool, fallback: true } });
      } catch (error) {
        console.warn(`⚠️ [Proxy] alternate pool ${altPool.slice(0, 8)} failed: ${error.status || ''} ${error.message}`);
      }
    }

    // Genuinely nothing chartable on any liquid pool; the client falls back to swap history.
    return res.json({ ...primary.data, meta: { requestedPool: poolAddress, poolUsed: primaryPool, fallback: false, alternatesTried: alternates.length } });
  } catch (error) {
    const status = error.status;
    console.error(`❌ [Proxy] GeckoTerminal API error for ${poolAddress}/${timeframe}: ${status || ''} - ${error.body || error.message}`);
    if (status === 429 || status === 403) {
      return res.status(503).json({
        error: 'Chart data temporarily unavailable due to rate limiting. Please try again in a moment.',
        status,
        retryAfter: status === 403 ? 120 : 30
      });
    }
    res.status(500).json({
      success: false,
      error: error.message,
      details: 'Failed to fetch OHLCV data from GeckoTerminal',
      timestamp: new Date().toISOString()
    });
  }
});

// 📊 GeckoTerminal Pool Info Proxy endpoint
app.get('/api/geckoterminal/pool/:network/:poolAddress', async (req, res) => {
  try {
    const { network, poolAddress } = req.params;
    
    const cacheKey = `pool_${network}_${poolAddress}`;
    
    // Check cache first
    const cached = geckoCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < GECKO_POOL_CACHE_DURATION) {
      console.log(`📊 [Proxy] ✅ Cache hit for pool: ${poolAddress} (age: ${Math.round((Date.now() - cached.timestamp) / 1000)}s)`);
      return res.json(cached.data);
    }

    console.log(`📊 [Proxy] Pool info requested: ${network}/${poolAddress}`);

    // Construct GeckoTerminal API URL
    const url = `https://api.geckoterminal.com/api/v2/networks/${network}/pools/${poolAddress}`;

    // Fetch from GeckoTerminal with proper headers
    const fetch = require('node-fetch');
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36'
      }
    });

    if (!response.ok) {
      // If rate limited and we have stale cache, use it
      if (response.status === 429 && cached) {
        console.log(`⚠️ [Proxy] Rate limited, using stale cache (age: ${Math.round((Date.now() - cached.timestamp) / 60000)}min)`);
        return res.json(cached.data);
      }
      
      throw new Error(`GeckoTerminal API error: ${response.status} ${response.statusText}`);
    }

    const data = await response.json();
    
    // Cache the response
    geckoCache.set(cacheKey, {
      data,
      timestamp: Date.now()
    });
    
    console.log(`✅ [Proxy] Returning pool info for ${poolAddress}`);
    
    // Return the raw GeckoTerminal response
    res.json(data);

  } catch (error) {
    console.error(`❌ [Proxy] Error fetching pool info:`, error.message);
    res.status(500).json({
      error: error.message,
      timestamp: new Date().toISOString()
    });
  }
});

// ⭐ On-demand enrichment endpoint for single coins
app.post('/api/coins/enrich-single', async (req, res) => {
  try {
    const { mintAddress, coin } = req.body;
    
    if (!mintAddress && !coin?.mintAddress) {
      return res.status(400).json({
        success: false,
        error: 'mintAddress or coin object is required'
      });
    }

    const targetAddress = mintAddress || coin.mintAddress;
    console.log(`🎯 Fast enrichment requested for ${targetAddress}`);

    // Find coin in cache or use provided coin object
    let baseCoin = coin;
    if (!baseCoin) {
      baseCoin = currentCoins.find(c => c.mintAddress === targetAddress) ||
                 newCoins.find(c => c.mintAddress === targetAddress) ||
                 customCoins.find(c => c.mintAddress === targetAddress);

      // Not in any cached feed (e.g. a token only seen via a trader's position/
      // trade history) — enrichment can still fetch it from DexScreener etc.
      // using just the mint address, so build a minimal stub instead of 404ing.
      if (!baseCoin) {
        baseCoin = { mintAddress: targetAddress };
      }
    }

    // Use fast on-demand enrichment service
    const enrichedCoin = await onDemandEnrichment.enrichCoin(baseCoin, {
      skipCache: false, // Use cache if available
      timeout: 8000 // 8 second timeout for fast APIs + 5s rugcheck attempt
    });

    // 🔍 DEBUG: Log specific coin data
    if (targetAddress === 'BwbZ992sMqabbBYnEj4tfNBmtdYtjRkSqgAGCyCRpump') {
      console.log('🔍 DEBUG - Backend Enriched Data for BwbZ992s...:', {
        symbol: enrichedCoin.symbol,
        name: enrichedCoin.name,
        mintAddress: enrichedCoin.mintAddress,
        holders_data: {
          holders: enrichedCoin.holders,
          holderCount: enrichedCoin.holderCount,
          holder_count: enrichedCoin.holder_count,
          'dexscreener.holders': enrichedCoin.dexscreener?.holders
        },
        age_data: {
          age: enrichedCoin.age,
          ageHours: enrichedCoin.ageHours,
          created_timestamp: enrichedCoin.created_timestamp,
          createdAt: enrichedCoin.createdAt,
          'dexscreener.pairCreatedAt': enrichedCoin.dexscreener?.pairCreatedAt
        },
        full_enriched_coin: enrichedCoin
      });
    }

    console.log(`✅ Fast enrichment complete for ${enrichedCoin.symbol} in ${enrichedCoin.enrichmentTime}ms`);

    res.json({
      success: true,
      coin: enrichedCoin,
      enrichmentTime: enrichedCoin.enrichmentTime,
      cached: enrichedCoin.enrichmentTime < 100,
      timestamp: new Date().toISOString()
    });

  } catch (error) {
    console.error('❌ Error in fast enrichment:', error.message);
    res.status(500).json({
      success: false,
      error: 'Failed to enrich coin',
      details: error.message
    });
  }
});

const artworkBatchCache = new Map();
const ARTWORK_BATCH_CACHE_TTL = 10 * 60 * 1000;

app.post('/api/coins/artwork-batch', async (req, res) => {
  try {
    const suppliedCoins = Array.isArray(req.body?.coins) ? req.body.coins.slice(0, 24) : [];
    const coins = suppliedCoins
      .map((coin) => ({
        mintAddress: coin?.mintAddress || coin?.tokenAddress || coin?.address,
        symbol: coin?.symbol,
        image: coin?.profileImage || coin?.image || coin?.logo || coin?.icon,
        banner: coin?.banner || coin?.bannerImage || coin?.header || coin?.bannerUrl,
      }))
      .filter((coin) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(coin.mintAddress));
    const mints = [...new Set(coins.map((coin) => coin.mintAddress))];
    if (!mints.length) return res.status(400).json({ success: false, error: 'No valid coin mints supplied' });

    const fetch = require('node-fetch');
    const foundPairs = new Map();
    const misses = mints.filter((mint) => {
      const cached = artworkBatchCache.get(mint);
      return !cached || Date.now() - cached.timestamp >= ARTWORK_BATCH_CACHE_TTL;
    });
    for (let index = 0; index < misses.length; index += 24) {
      const batch = misses.slice(index, index + 24);
      const response = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${batch.join(',')}`, {
        headers: { 'User-Agent': 'Moonfeed/1.0' },
        timeout: 5000,
      });
      if (!response.ok) continue;
      const data = await response.json();
      for (const pair of data.pairs || []) {
        const addresses = [pair.baseToken?.address, pair.quoteToken?.address].filter(Boolean);
        for (const mint of addresses) {
          if (!misses.includes(mint)) continue;
          const current = foundPairs.get(mint);
          const liquidity = Number(pair.liquidity?.usd) || 0;
          if (!current || liquidity > current.liquidity) {
            foundPairs.set(mint, { pair, liquidity });
          }
        }
      }
    }

    const result = {};
    for (const coin of coins) {
      const cached = artworkBatchCache.get(coin.mintAddress);
      if (cached && Date.now() - cached.timestamp < ARTWORK_BATCH_CACHE_TTL) {
        result[coin.mintAddress] = cached.data;
        continue;
      }
      const pair = foundPairs.get(coin.mintAddress)?.pair;
      const image = pair?.info?.imageUrl || pair?.baseToken?.imageUrl || coin.image || cached?.data?.image || null;
      const banner = pair?.info?.header
        || pair?.info?.websites?.find((site) => site?.imageUrl)?.imageUrl
        || coin.banner
        || cached?.data?.banner
        || null;
      const artwork = {
        ...(image ? { image, profileImage: image } : {}),
        ...(banner ? { banner } : {}),
        ...((pair?.pairAddress || cached?.data?.pairAddress) ? {
          pairAddress: pair?.pairAddress || cached.data.pairAddress,
          poolAddress: pair?.pairAddress || cached.data.poolAddress || cached.data.pairAddress,
        } : {}),
        marketCap: pair?.fdv ?? pair?.marketCap ?? null,
        volume24h: pair?.volume?.h24 ?? null,
        priceUsd: pair?.priceUsd ?? null,
        priceChange24h: pair?.priceChange?.h24 ?? null,
      };
      artworkBatchCache.set(coin.mintAddress, { data: artwork, timestamp: Date.now() });
      result[coin.mintAddress] = artwork;
    }
    if (artworkBatchCache.size > 3000) {
      artworkBatchCache.delete(artworkBatchCache.keys().next().value);
    }

    res.json({
      success: true,
      coins: result,
      count: Object.keys(result).length,
      cached: mints.length - misses.length,
    });
  } catch (error) {
    console.error('❌ Artwork batch failed:', error.message);
    res.status(502).json({ success: false, error: 'Artwork lookup failed', details: error.message });
  }
});

// Get enrichment statistics
app.get('/api/enrichment/stats', (req, res) => {
  const stats = onDemandEnrichment.getStats();
  res.json({
    success: true,
    stats,
    timestamp: new Date().toISOString()
  });
});

// Get rugcheck data for a single coin (from batch processor cache)
app.get('/api/rugcheck/:mintAddress', (req, res) => {
  try {
    const { mintAddress } = req.params;
    
    if (!mintAddress || mintAddress.length < 32) {
      return res.status(400).json({
        success: false,
        error: 'Invalid mint address'
      });
    }
    
    // Get from batch processor cache
    const cachedData = rugcheckBatchProcessor.getCached(mintAddress);
    
    if (cachedData) {
      return res.json({
        success: true,
        data: cachedData,
        cached: true,
        timestamp: new Date().toISOString()
      });
    }
    
    // Not in cache - queue for background processing with PRIORITY
    // Frontend should poll again or the data will be available on next request
    rugcheckBatchProcessor.queueFeedCoins([{ mintAddress }], 'api-request', { priority: true });
    
    return res.json({
      success: true,
      data: null,
      cached: false,
      pending: true,
      message: 'Rugcheck data not cached, queued with priority for processing',
      timestamp: new Date().toISOString()
    });
    
  } catch (error) {
    console.error('❌ Error fetching rugcheck data:', error.message);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Force immediate rugcheck for a single coin (bypasses queue)
app.get('/api/rugcheck/:mintAddress/immediate', async (req, res) => {
  try {
    const { mintAddress } = req.params;
    const { symbol } = req.query;
    
    if (!mintAddress || mintAddress.length < 32) {
      return res.status(400).json({
        success: false,
        error: 'Invalid mint address'
      });
    }
    
    // Fetch immediately (bypasses queue)
    const rugcheckData = await rugcheckBatchProcessor.fetchImmediately(mintAddress, symbol || '');
    
    return res.json({
      success: true,
      data: rugcheckData,
      immediate: true,
      timestamp: new Date().toISOString()
    });
    
  } catch (error) {
    console.error('❌ Error fetching immediate rugcheck data:', error.message);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Solana Tracker API Configuration
const SOLANA_TRACKER_API_KEY = process.env.SOLANA_TRACKER_API_KEY;
const SOLANA_TRACKER_BASE_URL = 'https://data.solanatracker.io';

// Current serving cache (from latest batch)
let currentCoins = [];
let newCoins = []; // Separate cache for new feed
let customCoins = []; // Cache for custom filtered coins
let dextrendingCoins = []; // Cache for Dexscreener trending coins (fresh, <=30d)
let dextrendingLastFetch = 0; // Timestamp of last fetch
let whalefeedCoins = []; // Cache for large, established coins (no age cap)
const DEXTRENDING_CACHE_TTL = 15 * 60 * 1000; // 15 minutes cache

// Global whale-gain pushes monitor the same centrally-ranked feed served to users.
pushMonitors.setWhaleCoinGetter(() => whalefeedCoins);

// Global trenches-gain pushes monitor breakout coins in the Trenches bonding-curve feed.
pushMonitors.setTrenchesCoinGetter(async () => {
  try {
    const graduatingService = require('./graduatingService');
    return await graduatingService.getTrenchesTokens();
  } catch (err) {
    console.warn('⚠️ Push monitor trenches token error:', err.message);
    return [];
  }
});

// X-trends matcher scans every pool the server already maintains (deduped by
// mint) — INCLUDING Trenches/Graduating, since that's where the freshest
// pump.fun launches (e.g. a viral meme-template wave of copycat coins) sit,
// often before they're big enough to show up in dextrending/whalefeed.
xTrendsService.setCoinPoolGetter(buildXCoinPool);
xFeedService.setCoinPoolGetter(buildXCoinPool);

function buildXCoinPool() {
  const graduatingService = require('./graduatingService');
  const seen = new Set();
  const pool = [];
  for (const coin of [...dextrendingCoins, ...whalefeedCoins, ...currentCoins, ...newCoins, ...graduatingService.getCachedTokens()]) {
    const mint = coin?.mintAddress;
    if (!mint || seen.has(mint)) continue;
    seen.add(mint);
    pool.push(coin);
  }
  return pool;
}

// Keep the bonding-curve (Graduating/Trenches) cache warm independent of user
// traffic so the X-Tracker pool above always has fresh brand-new launches to
// match against, not just whatever a request happened to warm.
setInterval(() => {
  const graduatingService = require('./graduatingService');
  graduatingService.getGraduatingTokens().catch((err) => {
    console.warn('⚠️ Trenches/graduating pool warm-up failed:', err.message);
  });
}, 2 * 60 * 1000);

// Top traders cache to prevent duplicate API calls
const topTradersCache = new Map();
const topTraderRequests = new Map();
const TOP_TRADERS_CACHE_TTL = 5 * 60 * 1000; // 5 minutes
const TOP_TRADERS_STALE_MAX = 60 * 60 * 1000;

function getTopTradersResponse(cached, { stale = false } = {}) {
  return {
    success: true,
    data: cached.data,
    count: cached.data.length,
    cached: true,
    stale,
    timestamp: new Date(cached.timestamp).toISOString(),
  };
}

function fetchAndCacheTopTraders(coinAddress) {
  const pending = topTraderRequests.get(coinAddress);
  if (pending) return pending;

  const request = (async () => {
    console.log(`🔍 Fetching top traders for: ${coinAddress}`);
    const apiUrl = `${SOLANA_TRACKER_BASE_URL}/v2/pnl/tokens/${coinAddress}/traders?sort=realized&limit=100`;
    const response = await fetch(apiUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(8000),
      headers: {
        'x-api-key': SOLANA_TRACKER_API_KEY,
        'Content-Type': 'application/json',
      },
    });

    if (!response.ok) {
      const error = new Error(`Trader data provider returned HTTP ${response.status}`);
      error.status = response.status;
      error.responseText = (await response.text()).slice(0, 300);
      throw error;
    }

    const data = await response.json();
    const rawTraders = Array.isArray(data.traders) ? data.traders : (Array.isArray(data) ? data : []);
    const traders = rawTraders.map((trader) => ({
      wallet: trader.wallet,
      total_invested: trader.buyUsd ?? trader.invested ?? 0,
      realized: trader.sellUsd ?? trader.proceeds ?? 0,
      total: trader.pnl?.token?.realized ?? trader.pnl?.realized ?? 0,
      unrealized: trader.pnl?.token?.unrealized ?? 0,
      roi: trader.roi ?? 0,
      counts: trader.counts ?? { buys: 0, sells: 0, total: 0 },
    }));

    const cached = { data: traders, timestamp: Date.now() };
    topTradersCache.set(coinAddress, cached);
    console.log(`✅ Fetched ${traders.length} top traders for ${coinAddress}`);
    return cached;
  })();

  topTraderRequests.set(coinAddress, request);
  request.catch(() => {}).finally(() => {
    if (topTraderRequests.get(coinAddress) === request) topTraderRequests.delete(coinAddress);
  });
  return request;
}

function prewarmTopTraders(coinAddresses) {
  for (const address of [...new Set(coinAddresses.filter(Boolean))].slice(0, 4)) {
    const cached = topTradersCache.get(address);
    if (cached && Date.now() - cached.timestamp < TOP_TRADERS_CACHE_TTL) continue;
    fetchAndCacheTopTraders(address).catch((error) => {
      console.warn(`⚠️ Top-trader prewarm failed for ${address.slice(0, 4)}…: ${error.message}`);
    });
  }
}

// Periodic sweep of TTL caches that otherwise only evict on read — entries for
// keys never requested again would live forever and slowly exhaust the 512MB
// container (shows up as silent health-check timeouts / instance replacement).
setInterval(() => {
  const now = Date.now();
  let removed = 0;
  for (const [key, value] of geckoCache) {
    if (now - value.timestamp > GECKO_STALE_CACHE_MAX) { geckoCache.delete(key); removed++; }
  }
  for (const [key, value] of topTradersCache) {
    if (now - value.timestamp > TOP_TRADERS_STALE_MAX) { topTradersCache.delete(key); removed++; }
  }
  for (const [key, value] of poolAddressCache) {
    if (now - value.timestamp > POOL_CACHE_TTL) { poolAddressCache.delete(key); removed++; }
  }
  const mem = process.memoryUsage();
  console.log(`🧹 Cache sweep: removed ${removed} stale entries | gecko=${geckoCache.size} topTraders=${topTradersCache.size} pools=${poolAddressCache.size} | rss=${Math.round(mem.rss / 1048576)}MB heap=${Math.round(mem.heapUsed / 1048576)}MB`);
}, 10 * 60 * 1000);

// Initialize Rugcheck auto-processor
const rugcheckAutoProcessor = new RugcheckAutoProcessor();

// Initialize Jupiter Live Price Service (LEGACY - keeping for backwards compatibility)
const jupiterLivePriceService = new JupiterLivePriceService();

// Initialize Solana Native RPC Price Service (ACCURATE real-time prices)
const solanaNativePriceService = new SolanaNativePriceService();

// Make price services globally available for WebSocket integration
global.jupiterLivePriceService = jupiterLivePriceService;
global.solanaNativePriceService = solanaNativePriceService;

// Initialize with latest batch
function initializeWithLatestBatch() {
  const latestBatch = coinStorage.getLatestBatch();
  if (latestBatch.length > 0) {
    currentCoins = latestBatch;
    
    // Make coins available to price engine
    global.coinsCache = currentCoins;
    
    // Update Native RPC Price Service with new coin list
    if (solanaNativePriceService && solanaNativePriceService.isRunning) {
      solanaNativePriceService.updateCoinList(currentCoins);
    }
    
    console.log(`🚀 Initialized with latest batch: ${latestBatch.length} coins`);
    
    // Process priority trending coins synchronously (first 15) - ensures first page has rugcheck
    console.log('🔒 Processing priority rugcheck for trending coins...');
    rugcheckBatchProcessor.processPriorityCoinsSync(currentCoins, 15, 'trending')
      .then(() => {
        // Queue remaining coins for background processing
        rugcheckBatchProcessor.queueFeedCoins(currentCoins.slice(15), 'trending-remaining');
      });
    
    // Try to load saved NEW feed batch first
    const savedNewBatch = newCoinStorage.getCurrentBatch();
    if (savedNewBatch.length > 0) {
      newCoins = savedNewBatch;
      const batchInfo = newCoinStorage.getBatchInfo();
      console.log(`📂 Loaded saved NEW feed: ${savedNewBatch.length} coins (age: ${batchInfo.age} min)`);
      
      // Process priority for saved new feed
      rugcheckBatchProcessor.processPriorityCoinsSync(savedNewBatch, 15, 'new-saved')
        .then(() => {
          rugcheckBatchProcessor.queueFeedCoins(savedNewBatch.slice(15), 'new-saved-remaining');
        });
    }
    
    // IMMEDIATE FETCH: Populate NEW feed immediately on startup
    console.log('🆕 Fetching NEW feed immediately on startup...');
    fetchNewCoinBatch()
      .then(async freshNewBatch => {
        newCoins = freshNewBatch;
        newCoinStorage.saveBatch(freshNewBatch); // Save to disk
        console.log(`✅ NEW feed initialized with ${freshNewBatch.length} coins`);
        
        // Process priority coins synchronously, then queue the rest
        await rugcheckBatchProcessor.processPriorityCoinsSync(freshNewBatch, 15, 'new');
        rugcheckBatchProcessor.queueFeedCoins(freshNewBatch.slice(15), 'new-remaining');
        
        // Update Native RPC Price Service with combined coin list (TRENDING + NEW)
        if (solanaNativePriceService && solanaNativePriceService.isRunning) {
          const allCoins = [...currentCoins, ...freshNewBatch];
          solanaNativePriceService.updateCoinList(allCoins);
          console.log(`🔗 Updated Native RPC service with ${allCoins.length} coins (${currentCoins.length} trending + ${freshNewBatch.length} new)`);
        }
      })
      .catch(error => {
        console.error('❌ Failed to fetch initial NEW feed:', error.message);
      });
    
    // TRENDING coins ready with background rugcheck
    console.log('🎯 TRENDING coins ready (rugcheck processing in background)');
    
    // Start background processors
    console.log('✅ Starting background processors...');
    startTrendingAutoRefresher();     // Start 24-hour auto-refresh for trending coins
    startNewFeedAutoRefresher();      // Start 30-minute auto-refresh for new coins
    startDextrendingAutoRefresher();  // Start 1-hour auto-refresh for Dexscreener trending coins
    
  } else {
    console.log('📭 No saved batches found, using sample data');
    // Sample data as fallback
    currentCoins = [
      {
        mintAddress: "7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr",
        name: "dogwifhat",
        symbol: "WIF",
        image: "https://pump.fun/_next/image?url=https%3A%2F%2Fipfs.io%2Fipfs%2FQmW8GFq&w=256&q=75",
        profileImage: "https://pump.fun/_next/image?url=https%3A%2F%2Fipfs.io%2Fipfs%2FQmW8GFq&w=256&q=75",
        logo: "https://pump.fun/_next/image?url=https%3A%2F%2Fipfs.io%2Fipfs%2FQmW8GFq&w=256&q=75",
        banner: dexscreenerService.generatePlaceholderBanner({ symbol: "WIF" }),
        price_usd: 0.00245,
        market_cap_usd: 2450000,
        volume_24h_usd: 1240000,
        liquidity_usd: 125000,
        description: "dogwifhat - the dog with a hat that everyone loves",
        socialLinks: {},
        socials: {}
      },
      {
        mintAddress: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
        name: "Bonk",
        symbol: "BONK", 
        image: "https://arweave.net/hQiPZOsRZXGXBJd_82PhVdlM_hACsT_q6wqwf5cSY7I",
        profileImage: "https://arweave.net/hQiPZOsRZXGXBJd_82PhVdlM_hACsT_q6wqwf5cSY7I",
        logo: "https://arweave.net/hQiPZOsRZXGXBJd_82PhVdlM_hACsT_q6wqwf5cSY7I",
        banner: dexscreenerService.generatePlaceholderBanner({ symbol: "BONK" }),
        price_usd: 0.0000189,
        market_cap_usd: 1890000,
        volume_24h_usd: 890000,
        liquidity_usd: 95000,
        description: "BONK - the community coin that bonks back",
        socialLinks: {},
        socials: {}
      }
    ];
    
    // Make coins available to price engine
    global.coinsCache = currentCoins;
  }
}

// Helper function to enrich priority coins SYNCHRONOUSLY before serving
async function enrichPriorityCoins(coins, count = 10, feedName = 'coins') {
  if (!coins || coins.length === 0) {
    return coins;
  }
  
  const priorityCount = Math.min(count, coins.length);
  const priorityCoins = coins.slice(0, priorityCount);
  
  console.log(`🎯 Enriching first ${priorityCount} ${feedName} synchronously before serving...`);
  
  try {
    // Step 1: DexScreener enrichment (parallel)
    const dexPromises = priorityCoins.map(async (coin) => {
      try {
        const enriched = await dexscreenerService.enrichCoin(coin, {
          forceBannerEnrichment: true
        });
        enriched.dexscreenerProcessedAt = new Date().toISOString();
        return enriched;
      } catch (error) {
        console.error(`❌ DexScreener enrichment failed for ${coin.symbol}:`, error.message);
        return coin;
      }
    });
    
    const dexEnriched = await Promise.all(dexPromises);
    
    // Step 2: Rugcheck enrichment (parallel, batch of 3 at a time)
    const mintAddresses = dexEnriched.map(coin => 
      coin.mintAddress || coin.tokenAddress || coin.address
    ).filter(Boolean);
    
    const rugcheckResults = await rugcheckService.checkMultipleTokens(mintAddresses, {
      maxConcurrent: 3,
      batchDelay: 1000,
      maxTokens: priorityCount
    });
    
    // Apply rugcheck data
    dexEnriched.forEach(coin => {
      const mintAddress = coin.mintAddress || coin.tokenAddress || coin.address;
      const rugcheckData = rugcheckResults.find(r => r.address === mintAddress);
      
      if (rugcheckData && rugcheckData.rugcheckAvailable) {
        coin.liquidityLocked = rugcheckData.liquidityLocked;
        coin.lockPercentage = rugcheckData.lockPercentage;
        coin.burnPercentage = rugcheckData.burnPercentage;
        coin.rugcheckScore = rugcheckData.score;
        coin.riskLevel = rugcheckData.riskLevel;
        coin.freezeAuthority = rugcheckData.freezeAuthority;
        coin.mintAuthority = rugcheckData.mintAuthority;
        coin.topHolderPercent = rugcheckData.topHolderPercent;
        coin.isHoneypot = rugcheckData.isHoneypot;
        coin.rugcheckVerified = true;
        coin.rugcheckProcessedAt = new Date().toISOString();
      } else {
        coin.rugcheckVerified = false;
        coin.rugcheckProcessedAt = new Date().toISOString();
      }
    });
    
    // Replace priority coins in original array
    for (let i = 0; i < priorityCount; i++) {
      coins[i] = dexEnriched[i];
    }
    
    const enrichedCount = dexEnriched.filter(c => c.enriched).length;
    const rugcheckCount = dexEnriched.filter(c => c.rugcheckVerified).length;
    console.log(`✅ Priority enrichment complete: ${enrichedCount}/${priorityCount} enriched, ${rugcheckCount}/${priorityCount} rugchecked`);
    
  } catch (error) {
    console.error(`❌ Priority enrichment error:`, error.message);
  }
  
  return coins;
}

// Helper function to apply ACCURATE live prices to coins (DexScreener via Native RPC service)
function applyLivePrices(coins) {
  // Try Solana Native RPC service first (uses DexScreener - most accurate)
  if (solanaNativePriceService && solanaNativePriceService.isRunning) {
    const updatedCoins = coins.map(coin => {
      const mintAddress = coin.mintAddress || coin.address || coin.tokenAddress;
      const cachedPrice = solanaNativePriceService.priceCache.get(mintAddress);
      
      if (cachedPrice && cachedPrice.price) {
        return {
          ...coin,
          price_usd: cachedPrice.price,
          nativeRpcLive: true,
          priceSource: 'dexscreener-realtime',
          lastPriceUpdate: cachedPrice.timestamp || Date.now()
        };
      }
      
      return coin;
    });
    
    return updatedCoins;
  }
  
  // Fallback to Jupiter if native RPC not running
  if (jupiterLivePriceService && jupiterLivePriceService.isRunning) {
    const updatedCoins = coins.map(coin => {
      const mintAddress = coin.mintAddress || coin.address || coin.tokenAddress;
      const cachedPrice = jupiterLivePriceService.priceCache.get(mintAddress);
      
      if (cachedPrice && cachedPrice.price) {
        return {
          ...coin,
          price_usd: cachedPrice.price,
          jupiterLive: true,
          priceSource: 'jupiter-api',
          lastPriceUpdate: cachedPrice.timestamp || Date.now()
        };
      }
      
      return coin;
    });
    
    return updatedCoins;
  }
  
  return coins;
}

// Make Solana Tracker API request
async function makeSolanaTrackerRequest(endpoint, params = {}) {
  if (!SOLANA_TRACKER_API_KEY) {
    throw new Error('SOLANA_TRACKER_API_KEY not configured');
  }

  const url = new URL(endpoint, SOLANA_TRACKER_BASE_URL);
  Object.keys(params).forEach(key => {
    if (params[key] !== undefined && params[key] !== null) {
      url.searchParams.append(key, params[key]);
    }
  });

  console.log('🔗 Solana Tracker API call:', url.toString().replace(SOLANA_TRACKER_API_KEY, '[HIDDEN]'));

  const response = await fetch(url, {
    method: 'GET',
    headers: {
      'x-api-key': SOLANA_TRACKER_API_KEY,
      'Content-Type': 'application/json'
    }
  });

  if (!response.ok) {
    throw new Error(`Solana Tracker API error: ${response.status} ${response.statusText}`);
  }

  const data = await response.json();
  console.log(`✅ Solana Tracker response: ${data.status}, ${data.data?.length || 0} tokens`);
  
  return data;
}

// Fetch ALL coins from Solana Tracker (no limit)
// OPTIMIZED PARAMETERS - Target high-potential meme coins with 10-100x potential
async function fetchFreshCoinBatch() {
  const searchParams = {
    // Liquidity - Relaxed to get more coins
    minLiquidity: 50000,        // $50k minimum (lowered from $100k)
    maxLiquidity: 5000000,      // $5M maximum (increased from $2M)
    
    // Volume - Relaxed to get more coins
    minVolume: 50000,           // $50k minimum (lowered from $150k)
    maxVolume: 20000000,        // $20M maximum (increased from $10M)
    volumeTimeframe: "24h",     // 24 hour timeframe
    
    // Market Cap - Wider range to capture more opportunities
    minMarketCap: 100000,       // $100k minimum (lowered from $500k)
    maxMarketCap: 100000000,    // $100M maximum (increased from $50M)
    
    // 🆕 AGE FILTER - Relaxed for more variety
    minCreatedAt: Date.now() - (60 * 24 * 60 * 60 * 1000),  // 60 days ago (was 30)
    maxCreatedAt: Date.now() - (1 * 24 * 60 * 60 * 1000),   // 1 day ago (was 3 days)
    
    // Sorting - Show highest momentum first
    sortBy: 'volume_24h',       // Sort by 24h volume (momentum indicator)
    sortOrder: 'desc',          // Highest volume first
    
    // Request more results from API
    limit: 200,                 // Get up to 200 coins from API
    page: 1                     // First page
  };

  console.log(`🚨 OPTIMIZED TRENDING FEED - Fetching high-potential coins`);
  console.log(`📊 Filters: Liq $100k-$2M | Vol $150k-$10M | MC $500k-$50M | Age 3-30 days`);
  const response = await makeSolanaTrackerRequest('/search', searchParams);
  
  if (response.status !== 'success' || !response.data) {
    throw new Error('Invalid response from Solana Tracker');
  }

  const tokens = response.data;
  console.log(`🌙 Got ${tokens.length} tokens in this batch`);

  // 🐛 DEBUG: Log first token to see all available fields
  if (tokens.length > 0) {
    console.log('🔍 Sample token from Solana Tracker API:', {
      mint: tokens[0].mint,
      symbol: tokens[0].symbol,
      holders: tokens[0].holders,
      holderCount: tokens[0].holderCount,
      availableFields: Object.keys(tokens[0])
    });
  }

  // Format tokens for frontend
  const formattedTokens = tokens.map((token, index) => ({
    mintAddress: token.mint,
    name: token.name || 'Unknown',
    symbol: token.symbol || 'UNKNOWN',
    image: token.image || null,
    profileImage: token.image || null,
    logo: token.image || null,
    price_usd: token.priceUsd || 0,
    market_cap_usd: token.marketCapUsd || 0,
    volume_24h_usd: token.volume_24h || 0,
    liquidity: token.liquidity || 0,
    liquidity_usd: token.liquidityUsd || token.liquidity || 0,
    created_timestamp: token.createdAt ? new Date(token.createdAt).getTime() : Date.now(),
    holders: token.holders || token.holderCount, // 🆕 Add holder count
    holderCount: token.holderCount || token.holders, // 🆕 Alternative field name
    description: token.description || '',
    // Additional fields for compatibility
    buys_24h: token.buys_24h || 0,
    sells_24h: token.sells_24h || 0,
    transactions_24h: (token.buys_24h || 0) + (token.sells_24h || 0),
    priority: index + 1 // Simple priority based on API order
  }));
  
  // Apply priority scoring like in trending endpoint
  const coinsWithPriority = rugcheckService.sortCoinsByPriority(formattedTokens);

  console.log(`🔍 Final result: ${coinsWithPriority.length} coins after priority sorting`);
  
  return coinsWithPriority;
}

// NEW FEED - Separate API call for recently created coins with 5-minute volume
// Parameters: 1-96 hours age, $20k-$70k 5m volume
async function fetchNewCoinBatch() {
  // Calculate timestamps for 0-96 hour age range
  const now = Date.now();
  const minCreatedAt = now - (96 * 60 * 60 * 1000); // 96 hours ago (4 days)
  const maxCreatedAt = now;                         // Now (include brand new coins)
  
  const searchParams = {
    // Liquidity range - $5k to $200k
    minLiquidity: 5000,           // $5k minimum liquidity
    maxLiquidity: 200000,         // $200k maximum liquidity
    
    // Market cap range - $20k to $1M
    minMarketCap: 20000,          // $20k minimum market cap
    maxMarketCap: 1000000,        // $1M maximum market cap
    
    // 1H volume - $5k to Max
    minVolume_1h: 5000,           // $5k minimum 1-hour volume
    
    // 6H volume - $20k to Max
    minVolume_6h: 20000,          // $20k minimum 6-hour volume
    
    // Age - 0 to 96 hours old
    minCreatedAt: minCreatedAt,   // 96 hours ago
    maxCreatedAt: maxCreatedAt,   // Now
    
    // Sorting
    sortBy: 'createdAt',          // Sort by creation date
    sortOrder: 'desc',            // Newest first
    limit: 100,                   // Get 100 newest coins
    page: 1
  };

  console.log(`🆕 NEW FEED - Fetching recently created coins with updated parameters`);
  console.log(`📊 Filters: Liq $5k-$200k | MC $20k-$1M | 1H Vol $5k+ | 6H Vol $20k+ | Age 0-96h`);
  console.log(`📅 Time range: ${new Date(minCreatedAt).toISOString()} to ${new Date(maxCreatedAt).toISOString()}`);
  console.log(`⏰ Coins must be 0 to 96 hours old`);
  
  const response = await makeSolanaTrackerRequest('/search', searchParams);
  
  if (response.status !== 'success' || !response.data) {
    throw new Error('Invalid response from Solana Tracker');
  }

  const tokens = response.data;
  console.log(`🆕 Got ${tokens.length} NEW tokens (0-96 hours old)`);

  // 🐛 DEBUG: Log first token to see all available fields  
  if (tokens.length > 0) {
    console.log('🔍 Sample NEW token from Solana Tracker API:', {
      mint: tokens[0].mint,
      symbol: tokens[0].symbol,
      holders: tokens[0].holders,
      holderCount: tokens[0].holderCount,
      availableFields: Object.keys(tokens[0])
    });
  }

  // Format tokens for frontend with all available data
  const formattedTokens = tokens.map((token, index) => {
    const createdAt = token.createdAt || Date.now();
    const ageMs = Date.now() - createdAt;
    const ageHours = Math.floor(ageMs / (1000 * 60 * 60));
    
    return {
      mintAddress: token.mint,
      name: token.name || 'Unknown',
      symbol: token.symbol || 'UNKNOWN',
      image: token.image || null,
      profileImage: token.image || null,
      logo: token.image || null,
      price_usd: token.priceUsd || 0,
      market_cap_usd: token.marketCapUsd || 0,
      volume_1h: token.volume_1h || 0,
      volume_5m: token.volume_5m || 0,
      volume_6h: token.volume_6h || 0,
      volume_24h_usd: token.volume_24h || 0,
      liquidity: token.liquidity || 0,
      liquidity_usd: token.liquidityUsd || token.liquidity || 0,
      created_timestamp: createdAt,
      age: ageHours,  // Age in hours - important for NEW feed filtering
      ageHours: ageHours,
      holders: token.holders || token.holderCount, // 🆕 Add holder count
      holderCount: token.holderCount || token.holders, // 🆕 Alternative field name
      description: token.description || '',
      hasSocials: token.hasSocials || false,
      lpBurn: token.lpBurn || 0,
      market: token.market || 'unknown',
      freezeAuthority: token.freezeAuthority,
      mintAuthority: token.mintAuthority,
      deployer: token.deployer,
      status: token.status || 'active',
      buys: token.buys || 0,
      sells: token.sells || 0,
      totalTransactions: token.totalTransactions || 0,
      buys_24h: token.buys || 0,
      sells_24h: token.sells || 0,
      transactions_24h: token.totalTransactions || 0,
      priority: index + 1,
      source: 'new-feed'
    };
  });
  
  // Apply priority scoring
  const coinsWithPriority = rugcheckService.sortCoinsByPriority(formattedTokens);

  console.log(`🔍 NEW feed final result: ${coinsWithPriority.length} coins after priority sorting`);
  
  return coinsWithPriority;
}

// ========================================
// DEXTRENDING QUALITY RANKING
// ========================================
// Dexscreener's boost list is pay-to-appear, so raw boost order surfaces brand new
// tokens with ~$1 liquidity. We re-rank so first-load users see established coins:
// real 6-figure-ish liquidity pools, sustained volume, some age, and locked liquidity.

const DEXTRENDING_QUALITY_GATE = {
  minLiquidityUsd: 10000,   // real safety floor — kept firm
  minVolume24hUsd: 30000,
  minMarketCapUsd: 50000,
  minAgeHours: 6,
  maxAgeHours: 30 * 24, // DEXtrending is the "fresh but solid" feed: <= 30 days old
  minTxns24h: 150
};

// Age stops earning score past this point.
const DEXTRENDING_AGE_SATURATION_HOURS = 30 * 24;

// WHALE feed: large, established coins. Higher bars, no age cap.
const WHALEFEED_QUALITY_GATE = {
  minLiquidityUsd: 250000,
  minVolume24hUsd: 200000,
  minMarketCapUsd: 1000000,
  minAgeHours: 24,
  minTxns24h: 200
};

const DEXTRENDING_IDEAL_LIQUIDITY_MIN = 100000;  // 6-figure sweet spot
const DEXTRENDING_IDEAL_LIQUIDITY_MAX = 2000000;

function getCoinAgeHours(coin) {
  if (!coin.pairCreatedAt) return null;
  const created = typeof coin.pairCreatedAt === 'number'
    ? coin.pairCreatedAt
    : Date.parse(coin.pairCreatedAt);
  if (!created || Number.isNaN(created)) return null;
  return (Date.now() - created) / (1000 * 60 * 60);
}

// Passes the "safe to show a brand new user" bar (fresh but solid, <= 30 days)
function passesDextrendingQualityGate(coin) {
  const ageHours = getCoinAgeHours(coin);
  return (
    (coin.liquidity_usd || 0) >= DEXTRENDING_QUALITY_GATE.minLiquidityUsd &&
    (coin.volume_24h_usd || 0) >= DEXTRENDING_QUALITY_GATE.minVolume24hUsd &&
    (coin.market_cap_usd || 0) >= DEXTRENDING_QUALITY_GATE.minMarketCapUsd &&
    (coin.txns_24h || 0) >= DEXTRENDING_QUALITY_GATE.minTxns24h &&
    ageHours !== null &&
    ageHours >= DEXTRENDING_QUALITY_GATE.minAgeHours &&
    ageHours <= DEXTRENDING_QUALITY_GATE.maxAgeHours
  );
}

// Passes the "big established whale coin" bar (no upper age limit)
function passesWhalefeedQualityGate(coin) {
  const ageHours = getCoinAgeHours(coin);
  return (
    (coin.liquidity_usd || 0) >= WHALEFEED_QUALITY_GATE.minLiquidityUsd &&
    (coin.volume_24h_usd || 0) >= WHALEFEED_QUALITY_GATE.minVolume24hUsd &&
    (coin.market_cap_usd || 0) >= WHALEFEED_QUALITY_GATE.minMarketCapUsd &&
    (coin.txns_24h || 0) >= WHALEFEED_QUALITY_GATE.minTxns24h &&
    ageHours !== null &&
    ageHours >= WHALEFEED_QUALITY_GATE.minAgeHours
  );
}

function scoreDextrendingCoin(coin) {
  const liquidity = coin.liquidity_usd || 0;
  const volume = coin.volume_24h_usd || 0;
  const marketCap = coin.market_cap_usd || 0;
  const txns = coin.txns_24h || 0;
  const ageHours = getCoinAgeHours(coin);

  let score = 0;

  // Liquidity: full credit inside the 6-figure sweet spot, tapering outside it
  if (liquidity >= DEXTRENDING_IDEAL_LIQUIDITY_MIN && liquidity <= DEXTRENDING_IDEAL_LIQUIDITY_MAX) {
    score += 40;
  } else if (liquidity > DEXTRENDING_IDEAL_LIQUIDITY_MAX) {
    score += 34;
  } else if (liquidity > 0) {
    score += 40 * (liquidity / DEXTRENDING_IDEAL_LIQUIDITY_MIN);
  }

  // Active volume, scaled logarithmically ($50k -> ~0, $5M -> 25)
  if (volume > 0) {
    score += Math.min(25, Math.max(0, 12.5 * Math.log10(volume / 50000)));
  }

  // Healthy turnover: volume should be a meaningful multiple of liquidity, but not absurd
  const turnover = liquidity > 0 ? volume / liquidity : 0;
  if (turnover >= 0.5 && turnover <= 15) {
    score += 10;
  } else if (turnover > 15 && turnover <= 40) {
    score += 5;
  }

  // History / survivorship: 6h -> 0, 30+ days -> 15
  if (ageHours !== null && ageHours > 0) {
    const saturation = DEXTRENDING_AGE_SATURATION_HOURS / 24;
    score += Math.min(15, Math.max(0, 15 * (Math.log10(ageHours / 24 + 1) / Math.log10(saturation + 1))));
  }

  // Verified locked (or burned) liquidity from Rugcheck
  if (coin.liquidityLocked === true) {
    score += 15;
  } else if ((coin.lockPercentage || 0) > 50 || (coin.burnPercentage || 0) > 50) {
    score += 10;
  }

  // Real trader participation
  if (txns > 0) {
    score += Math.min(10, Math.max(0, 5 * Math.log10(txns / 200)));
  }

  // Market cap sanity: prefer coins that aren't microscopic
  if (marketCap >= 1000000) score += 5;
  else if (marketCap >= 200000) score += 2;

  // Penalize pools where market cap dwarfs liquidity (thin, easy to dump)
  if (liquidity > 0 && marketCap / liquidity > 100) score -= 15;

  return score;
}

// Feed order: (1) fresh + solid young coins, (2) the ORIGINAL Dexscreener boosted
// coins (pay-to-appear boost list, ranked by boost amount), (3) everything else
// (large/old established coins) behind them.
function rankDextrendingCoins(coins) {
  const established = [];
  const boosted = [];
  const rest = [];

  const tierOf = (coin) =>
    passesDextrendingQualityGate(coin) ? 'established'
      : (coin.boostAmount || 0) > 0 ? 'boosted'
      : 'speculative';

  for (const coin of coins) {
    const tier = tierOf(coin);
    if (tier === 'established') established.push(coin);
    else if (tier === 'boosted') boosted.push(coin);
    else rest.push(coin);
  }

  established.sort((a, b) => scoreDextrendingCoin(b) - scoreDextrendingCoin(a));
  boosted.sort((a, b) => (b.boostAmount || 0) - (a.boostAmount || 0)); // keep original boost ranking
  rest.sort((a, b) => scoreDextrendingCoin(b) - scoreDextrendingCoin(a));

  return [...established, ...boosted, ...rest].map((coin, index) => ({
    ...coin,
    priority: index + 1,
    qualityTier: tierOf(coin),
    qualityScore: Math.round(scoreDextrendingCoin(coin) * 10) / 10
  }));
}

// Whale ranking rewards raw size (deep liquidity, big volume, big market cap)
function scoreWhalefeedCoin(coin) {
  const liquidity = coin.liquidity_usd || 0;
  const volume = coin.volume_24h_usd || 0;
  const marketCap = coin.market_cap_usd || 0;

  let score = 0;

  // Deeper pools rank higher, log-scaled ($250k -> 0, $250M -> ~60)
  if (liquidity > 0) {
    score += Math.min(60, Math.max(0, 20 * Math.log10(liquidity / 250000)));
  }
  // Sustained volume ($200k -> 0, $200M -> ~30)
  if (volume > 0) {
    score += Math.min(30, Math.max(0, 10 * Math.log10(volume / 200000)));
  }
  // Market cap heft ($1M -> 0, $1B -> ~30)
  if (marketCap > 0) {
    score += Math.min(30, Math.max(0, 10 * Math.log10(marketCap / 1000000)));
  }
  // Verified locked/burned liquidity is a bonus, not a requirement at this size
  if (coin.liquidityLocked === true) score += 10;

  return score;
}

// Only established whale coins qualify; everything else is dropped from this feed
function rankWhalefeedCoins(coins) {
  return coins
    .filter(passesWhalefeedQualityGate)
    .sort((a, b) => scoreWhalefeedCoin(b) - scoreWhalefeedCoin(a))
    .map((coin, index) => ({
      ...coin,
      priority: index + 1,
      qualityTier: 'whale',
      qualityScore: Math.round(scoreWhalefeedCoin(coin) * 10) / 10,
      source: 'dexscreener-whale'
    }));
}

// A single Dexscreener boost list only returns ~25 Solana tokens, almost all brand
// new micro-caps. Widen the candidate pool with the other free Dexscreener endpoints
// so the ranker actually has established coins to choose from.
const DEXSCREENER_HEADERS = { 'User-Agent': 'Moonfeed/1.0' };

// Dexscreener has no "top pairs by volume" endpoint, so the search endpoint is the only
// way to reach established coins. Each query returns up to 30 relevance-ranked pairs, so a
// wider keyword set = a bigger candidate pool = more solid young coins clear the gate.
const DEXSCREENER_SEARCH_QUERIES = [
  'SOL', 'solana', 'pump', 'bonk', 'meme', 'cat', 'dog', 'ai', 'moon', 'trump',
  'wif', 'jup', 'ray', 'fartcoin', 'pepe', 'elon', 'baby', 'inu', 'coin', 'token',
  'king', 'god', 'gme', 'usa', 'doge', 'frog', 'bird', 'shib', 'cash', 'gold',
  'fun', 'life', 'world', 'space', 'rocket', 'degen', 'chill', 'guy', 'mog', 'popcat',
  'goat', 'bome', 'giga', 'ponke', 'michi', 'act', 'pnut', 'fwog', 'sigma', 'based',
  'pump.fun', 'raydium', 'new', 'launch', 'usd', 'wojak', 'maga', 'banana', 'monkey', 'ape',
  'lion', 'tiger', 'wolf', 'panda', 'bear', 'bull', 'snake', 'shark', 'whale', 'duck',
  'hamster', 'fox', 'horse', 'unicorn', 'dragon', 'phoenix', 'ghost', 'zombie', 'alien', 'robot',
  'ninja', 'samurai', 'pirate', 'wizard', 'angel', 'devil', 'boy', 'girl', 'man', 'lady'
];

// Search rate limit is ~60 req/min
const DEXSCREENER_SEARCH_DELAY_MS = 1100;

// Majors / stables / LSTs are not meme coin discovery content
const DEXTRENDING_EXCLUDED_MINTS = new Set([
  'So11111111111111111111111111111111111111112',  // WSOL
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',  // USDC
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',  // USDT
  'mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So',   // mSOL
  'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn',  // jitoSOL
  '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs'   // wETH
]);

async function fetchDexscreenerJson(url) {
  try {
    const response = await fetch(url, { headers: DEXSCREENER_HEADERS });
    if (!response.ok) {
      console.warn(`⚠️ Dexscreener ${response.status} for ${url}`);
      return null;
    }
    return await response.json();
  } catch (error) {
    console.warn(`⚠️ Dexscreener request failed for ${url}: ${error.message}`);
    return null;
  }
}

// Collects Solana token addresses + their boost/profile metadata from the list endpoints
async function fetchDexscreenerListedTokens() {
  const lists = [
    'https://api.dexscreener.com/token-boosts/top/v1',
    'https://api.dexscreener.com/token-boosts/latest/v1',
    'https://api.dexscreener.com/token-profiles/latest/v1'
  ];

  const results = await Promise.all(lists.map(fetchDexscreenerJson));
  const metaByAddress = new Map();

  results.forEach(list => {
    if (!Array.isArray(list)) return;
    list
      .filter(item => item.chainId === 'solana' && item.tokenAddress)
      .forEach(item => {
        const existing = metaByAddress.get(item.tokenAddress) || {};
        metaByAddress.set(item.tokenAddress, {
          ...existing,
          ...item,
          // Keep the largest boost seen across lists
          amount: Math.max(existing.amount || 0, item.amount || 0),
          totalAmount: Math.max(existing.totalAmount || 0, item.totalAmount || 0)
        });
      });
  });

  return metaByAddress;
}

// Search endpoint returns full pair objects directly (rate limit ~60 req/min)
async function fetchDexscreenerSearchPairs() {
  const pairs = [];

  for (const query of DEXSCREENER_SEARCH_QUERIES) {
    const data = await fetchDexscreenerJson(
      `https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(query)}`
    );
    if (data?.pairs) {
      pairs.push(...data.pairs.filter(p => p.chainId === 'solana'));
    }
    await new Promise(resolve => setTimeout(resolve, DEXSCREENER_SEARCH_DELAY_MS));
  }

  return pairs;
}

async function fetchDexscreenerPairsForAddresses(addresses) {
  const pairs = [];

  for (let i = 0; i < addresses.length; i += 30) {
    const batch = addresses.slice(i, i + 30);
    const data = await fetchDexscreenerJson(
      `https://api.dexscreener.com/latest/dex/tokens/${batch.join(',')}`
    );
    if (data?.pairs) pairs.push(...data.pairs);

    if (i + 30 < addresses.length) {
      await new Promise(resolve => setTimeout(resolve, 300));
    }
  }

  return pairs;
}

function formatDexscreenerPair(pair, meta = {}) {
  const baseToken = pair.baseToken || {};
  const address = baseToken.address;

  let iconUrl = null;
  if (meta.icon) {
    iconUrl = meta.icon.startsWith('http')
      ? meta.icon
      : `https://dd.dexscreener.com/ds-data/tokens/solana/${address}.png`;
  }
  iconUrl = iconUrl || pair.info?.imageUrl || null;

  const change24h = parseFloat(pair.priceChange?.h24) || 0;

  return {
    mintAddress: address,
    name: baseToken.name || 'Unknown',
    symbol: baseToken.symbol || 'UNKNOWN',
    image: iconUrl,
    profileImage: iconUrl,
    logo: iconUrl,
    price_usd: parseFloat(pair.priceUsd) || 0,
    market_cap_usd: parseFloat(pair.marketCap) || 0,
    volume_24h_usd: parseFloat(pair.volume?.h24) || 0,
    liquidity_usd: parseFloat(pair.liquidity?.usd) || 0,
    price_change_24h: change24h,
    change_24h: change24h,
    change24h: change24h,
    priceChange24h: change24h,
    description: meta.description || '',

    // Dexscreener specific fields
    boostAmount: meta.amount || 0,
    totalAmount: meta.totalAmount || 0,
    dexscreenerUrl: meta.url || pair.url,
    header: meta.header,
    links: meta.links || [],

    // Additional pair data
    dexId: pair.dexId,
    pairAddress: pair.pairAddress,
    pairCreatedAt: pair.pairCreatedAt,
    volume_6h_usd: parseFloat(pair.volume?.h6) || 0,
    volume_1h_usd: parseFloat(pair.volume?.h1) || 0,
    volume_5m_usd: parseFloat(pair.volume?.m5) || 0,
    price_change_1h: parseFloat(pair.priceChange?.h1) || 0,
    price_change_6h: parseFloat(pair.priceChange?.h6) || 0,
    price_change_5m: parseFloat(pair.priceChange?.m5) || 0,
    txns_24h: (pair.txns?.h24?.buys || 0) + (pair.txns?.h24?.sells || 0),
    buys_24h: pair.txns?.h24?.buys || 0,
    sells_24h: pair.txns?.h24?.sells || 0,
    txns_6h: (pair.txns?.h6?.buys || 0) + (pair.txns?.h6?.sells || 0),
    txns_1h: (pair.txns?.h1?.buys || 0) + (pair.txns?.h1?.sells || 0),
    buys_1h: pair.txns?.h1?.buys || 0,
    sells_1h: pair.txns?.h1?.sells || 0,

    source: 'dexscreener-trending'
  };
}

function parseCoinGeckoTokenId(id = '') {
  const parts = String(id).split('_');
  return parts.length > 1 ? parts.slice(1).join('_') : String(id);
}

function formatCoinGeckoPool(pool, includedTokens = new Map(), source = 'coingecko-onchain') {
  const attrs = pool.attributes || {};
  const baseRel = pool.relationships?.base_token?.data;
  const baseToken = includedTokens.get(baseRel?.id) || {};
  const mintAddress = baseToken.address || parseCoinGeckoTokenId(baseRel?.id || attrs.base_token_address || '');
  if (!mintAddress || DEXTRENDING_EXCLUDED_MINTS.has(mintAddress)) return null;

  const txns = attrs.transactions || {};
  const h24Txns = txns.h24 || txns['24h'] || {};
  const volume = attrs.volume_usd || {};
  const priceChange = attrs.price_change_percentage || {};
  const poolAddress = attrs.address || parseCoinGeckoTokenId(pool.id || '');
  const createdAt = attrs.pool_created_at ? Date.parse(attrs.pool_created_at) : null;
  const image = baseToken.image_url || baseToken.imageUrl || null;

  return {
    mintAddress,
    name: baseToken.name || attrs.name?.split('/')[0]?.trim() || 'Unknown',
    symbol: baseToken.symbol || attrs.name?.split('/')[0]?.trim() || 'UNKNOWN',
    image,
    profileImage: image,
    logo: image,
    price_usd: parseFloat(attrs.base_token_price_usd || attrs.token_price_usd || 0) || 0,
    market_cap_usd: parseFloat(attrs.market_cap_usd || attrs.fdv_usd || 0) || 0,
    volume_24h_usd: parseFloat(volume.h24 || volume['24h'] || 0) || 0,
    liquidity_usd: parseFloat(attrs.reserve_in_usd || 0) || 0,
    price_change_24h: parseFloat(priceChange.h24 || priceChange['24h'] || 0) || 0,
    change_24h: parseFloat(priceChange.h24 || priceChange['24h'] || 0) || 0,
    change24h: parseFloat(priceChange.h24 || priceChange['24h'] || 0) || 0,
    priceChange24h: parseFloat(priceChange.h24 || priceChange['24h'] || 0) || 0,
    price_change_1h: parseFloat(priceChange.h1 || 0) || 0,
    price_change_6h: parseFloat(priceChange.h6 || 0) || 0,
    price_change_5m: parseFloat(priceChange.m5 || 0) || 0,
    volume_1h_usd: parseFloat(volume.h1 || 0) || 0,
    volume_6h_usd: parseFloat(volume.h6 || 0) || 0,
    txns_24h: (h24Txns.buys || 0) + (h24Txns.sells || 0),
    buys_24h: h24Txns.buys || 0,
    sells_24h: h24Txns.sells || 0,
    txns_1h: ((txns.h1 || {}).buys || 0) + ((txns.h1 || {}).sells || 0),
    buys_1h: (txns.h1 || {}).buys || 0,
    sells_1h: (txns.h1 || {}).sells || 0,
    pairAddress: poolAddress,
    poolAddress,
    pairCreatedAt: createdAt,
    geckoPoolId: pool.id,
    source,
    sources: [source],
  };
}

async function fetchCoinGeckoOnchainCandidates() {
  const endpoints = [
    { path: 'networks/solana/trending_pools', source: 'coingecko-trending' },
    { path: 'networks/solana/new_pools', source: 'coingecko-new' },
  ];
  const candidates = [];

  for (const endpoint of endpoints) {
    try {
      const params = new URLSearchParams({ include: 'base_token,quote_token', page: '1' }).toString();
      const { url, headers } = coingeckoOnchainRequest(endpoint.path, params);
      const response = await runThrottledGecko(() => fetch(url, { method: 'GET', headers, timeout: 12000 }));
      if (!response.ok) {
        console.warn(`⚠️ CoinGecko Onchain ${endpoint.source} failed: ${response.status}`);
        continue;
      }

      const json = await response.json();
      const includedTokens = new Map((json.included || []).map((item) => [item.id, item.attributes || {}]));
      const pools = Array.isArray(json.data) ? json.data : [];
      for (const pool of pools) {
        const coin = formatCoinGeckoPool(pool, includedTokens, endpoint.source);
        if (coin) candidates.push(coin);
      }
    } catch (error) {
      console.warn(`⚠️ CoinGecko Onchain ${endpoint.source} error: ${error.message}`);
    }
  }

  return candidates;
}

function mergeCandidateCoins(coins) {
  const byMint = new Map();
  for (const coin of coins) {
    if (!coin?.mintAddress || DEXTRENDING_EXCLUDED_MINTS.has(coin.mintAddress)) continue;
    const existing = byMint.get(coin.mintAddress);
    if (!existing) {
      byMint.set(coin.mintAddress, { ...coin, sources: coin.sources || [coin.source].filter(Boolean) });
      continue;
    }

    const sources = [...new Set([...(existing.sources || []), ...(coin.sources || [coin.source].filter(Boolean))])];
    const preferNew = (coin.liquidity_usd || 0) > (existing.liquidity_usd || 0);
    const merged = preferNew ? { ...existing, ...coin } : { ...coin, ...existing };
    merged.sources = sources;
    merged.source = sources.includes('dexscreener-trending') ? 'multi-source' : (sources[0] || merged.source);
    merged.sourceCount = sources.length;
    byMint.set(coin.mintAddress, merged);
  }
  return [...byMint.values()];
}

// Fetch trending coins from Dexscreener boosts, profiles and search endpoints
// Building the pool takes ~60s (search is rate limited), so concurrent callers share one build.
let dextrendingBuildPromise = null;

function fetchDexscreenerTrendingBatch() {
  const now = Date.now();
  const isFresh = dextrendingCoins.length > 0 && (now - dextrendingLastFetch) < DEXTRENDING_CACHE_TTL;

  if (isFresh) {
    const cacheAge = Math.round((now - dextrendingLastFetch) / 1000 / 60);
    console.log(`📦 Using cached Dexscreener trending data (${cacheAge} min old, ${dextrendingCoins.length} coins)`);
    return Promise.resolve(dextrendingCoins);
  }

  if (!dextrendingBuildPromise) {
    dextrendingBuildPromise = buildDexscreenerTrendingBatch()
      .finally(() => { dextrendingBuildPromise = null; });
  }

  // Stale-while-revalidate: never make a user wait on the rebuild if we have something to show
  if (dextrendingCoins.length > 0) {
    dextrendingBuildPromise.catch(() => {});
    console.log(`📦 Serving stale Dexscreener data (${dextrendingCoins.length} coins) while rebuilding`);
    return Promise.resolve(dextrendingCoins);
  }

  return dextrendingBuildPromise;
}

async function buildDexscreenerTrendingBatch() {
  try {
    const now = Date.now();

    console.log('🔥 Building multi-source candidate pool (Dexscreener + CoinGecko Onchain)...');

    const [metaByAddress, searchPairs, coinGeckoCandidates] = await Promise.all([
      fetchDexscreenerListedTokens(),
      fetchDexscreenerSearchPairs(),
      fetchCoinGeckoOnchainCandidates()
    ]);

    const listedPairs = metaByAddress.size > 0
      ? await fetchDexscreenerPairsForAddresses([...metaByAddress.keys()])
      : [];

    const allPairs = [...listedPairs, ...searchPairs];
    console.log(`🌙 Candidate pool: ${metaByAddress.size} listed tokens, ${searchPairs.length} search pairs, ${coinGeckoCandidates.length} CoinGecko pools, ${allPairs.length} Dexscreener pairs total`);

    if (allPairs.length === 0) {
      console.log('⚠️ No Solana pairs found from Dexscreener');
      return [];
    }

    // Keep the deepest pool per token
    const bestPairByAddress = new Map();
    for (const pair of allPairs) {
      const address = pair.baseToken?.address;
      if (!address || pair.chainId !== 'solana') continue;
      if (DEXTRENDING_EXCLUDED_MINTS.has(address)) continue;

      const existing = bestPairByAddress.get(address);
      if (!existing || (parseFloat(pair.liquidity?.usd) || 0) > (parseFloat(existing.liquidity?.usd) || 0)) {
        bestPairByAddress.set(address, pair);
      }
    }

    const dexscreenerTokens = [...bestPairByAddress.entries()]
      .map(([address, pair]) => formatDexscreenerPair(pair, metaByAddress.get(address) || {}));
    const formattedTokens = mergeCandidateCoins([...dexscreenerTokens, ...coinGeckoCandidates]);

    console.log(`✅ Formatted ${formattedTokens.length} unique multi-source tokens (${dexscreenerTokens.length} Dexscreener, ${coinGeckoCandidates.length} CoinGecko)`);

    // DEXtrending: fresh but solid coins (<=30d) lead, speculative appended behind
    const rankedTokens = rankDextrendingCoins(formattedTokens);
    const establishedCount = rankedTokens.filter(c => c.qualityTier === 'established').length;
    console.log(`🏅 DEXtrending ranked: ${establishedCount} established / ${rankedTokens.length - establishedCount} speculative`);

    // Whalefeed: large, established coins only (no age cap)
    const rankedWhales = rankWhalefeedCoins(formattedTokens);
    console.log(`🐋 Whalefeed ranked: ${rankedWhales.length} established whale coins`);

    // Update caches
    dextrendingCoins = rankedTokens;
    whalefeedCoins = rankedWhales;
    dextrendingLastFetch = now;
    
    // ✅ ADD DEXtrending + whale coins to Native RPC Price tracking
    if (solanaNativePriceService && solanaNativePriceService.isRunning) {
      const allCoins = [...currentCoins, ...newCoins, ...rankedTokens, ...rankedWhales];
      solanaNativePriceService.updateCoinList(allCoins);
      console.log(`🔗 Updated Native RPC service with ${allCoins.length} total coins (${currentCoins.length} trending + ${newCoins.length} new + ${rankedTokens.length} dextrending + ${rankedWhales.length} whale)`);
    }
    
    return rankedTokens;
    
  } catch (error) {
    console.error('❌ Error fetching Dexscreener trending:', error.message);
    // Return cached data if available, even if expired
    if (dextrendingCoins.length > 0) {
      console.log(`⚠️ Using stale cache (${dextrendingCoins.length} coins) due to fetch error`);
      return dextrendingCoins;
    }
    return [];
  }
}

// ========================================
// ON-DEMAND PRICE ENDPOINT
// ========================================

// Get live price for a specific coin directly from blockchain
app.get('/api/price/:mintAddress', async (req, res) => {
  try {
    const { mintAddress } = req.params;
    
    if (!mintAddress || mintAddress.length < 32) {
      return res.status(400).json({
        success: false,
        error: 'Invalid mint address'
      });
    }

    console.log(`⛓️ On-demand price request for: ${mintAddress.substring(0, 8)}...`);

    // Check if we already have the price cached
    const cachedPrice = solanaNativePriceService.priceCache.get(mintAddress);
    if (cachedPrice && (Date.now() - cachedPrice.timestamp) < 10000) {
      // Price is less than 10 seconds old - use cache
      return res.json({
        success: true,
        price: cachedPrice.price,
        priceChangeInstant: cachedPrice.priceChangeInstant || 0,
        timestamp: cachedPrice.timestamp,
        source: 'blockchain-cache',
        age: Date.now() - cachedPrice.timestamp
      });
    }

    // Fetch fresh price from blockchain
    const coin = { mintAddress, symbol: mintAddress.substring(0, 6) };
    const price = await solanaNativePriceService.fetchTokenPrice(mintAddress, coin.symbol);
    
    if (price && price > 0) {
      const previousPrice = cachedPrice?.price || price;
      const priceChangeInstant = cachedPrice ? ((price - previousPrice) / previousPrice) * 100 : 0;
      
      // Cache the result
      const priceUpdate = {
        address: mintAddress,
        price,
        previousPrice,
        priceChangeInstant,
        timestamp: Date.now(),
        source: 'solana-blockchain'
      };
      solanaNativePriceService.priceCache.set(mintAddress, priceUpdate);
      
      console.log(`⛓️ On-demand price for ${mintAddress.substring(0, 8)}...: $${price.toFixed(10)}`);
      
      return res.json({
        success: true,
        price,
        priceChangeInstant,
        timestamp: Date.now(),
        source: 'blockchain-live'
      });
    } else {
      return res.status(404).json({
        success: false,
        error: 'No pool found for this token'
      });
    }
    
  } catch (error) {
    console.error('❌ On-demand price error:', error.message);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch price',
      details: error.message
    });
  }
});

// ========================================
// API ROUTES
// ========================================

// TRANSACTIONS endpoint - Get recent transactions for a token using Solana RPC
app.get('/api/transactions/:mintAddress', async (req, res) => {
  try {
    const { mintAddress } = req.params;
    const limit = Math.min(parseInt(req.query.limit) || 50, 100);
    
    if (!mintAddress) {
      return res.status(400).json({ error: 'Missing mintAddress' });
    }

    console.log(`[API] Fetching ${limit} transactions for ${mintAddress.substring(0, 8)}...`);
    
    const transactions = await solanaTransactionService.getRecentTransactions(mintAddress, limit);
    
    res.json({
      success: true,
      mint: mintAddress,
      count: transactions.length,
      transactions,
    });
  } catch (error) {
    console.error('[API] Transaction fetch error:', error.message);
    res.status(500).json({ error: 'Failed to fetch transactions' });
  }
});

// TOP TRADERS endpoint - Get top traders for a specific coin
app.get('/api/top-traders/:coinAddress', async (req, res) => {
  const { coinAddress } = req.params;
  try {
    if (!coinAddress) {
      return res.status(400).json({
        success: false,
        error: 'Coin address is required'
      });
    }

    // Validate that it looks like a Solana address (base58, typically 32-44 chars)
    if (coinAddress.length < 32 || coinAddress.length > 44) {
      console.warn(`⚠️ Suspicious coin address length: ${coinAddress.length}`);
    }

    const cached = topTradersCache.get(coinAddress);
    const cacheAge = cached ? Date.now() - cached.timestamp : Infinity;
    if (cached && cacheAge < TOP_TRADERS_CACHE_TTL) {
      console.log(`💾 Returning cached top traders for: ${coinAddress} (age: ${Math.round((Date.now() - cached.timestamp) / 1000)}s)`);
      return res.json(getTopTradersResponse(cached));
    }

    if (cached && cacheAge < TOP_TRADERS_STALE_MAX) {
      fetchAndCacheTopTraders(coinAddress).catch((error) => {
        console.warn(`⚠️ Top-trader background refresh failed for ${coinAddress}: ${error.message}`);
      });
      return res.json(getTopTradersResponse(cached, { stale: true }));
    }

    const refreshed = await fetchAndCacheTopTraders(coinAddress);
    res.json({
      success: true,
      data: refreshed.data,
      count: refreshed.data.length,
      cached: false,
      timestamp: new Date(refreshed.timestamp).toISOString(),
    });
  } catch (error) {
    console.error('❌ Error fetching top traders:', error.message);
    const isTimeout = error.name === 'TimeoutError' || error.name === 'AbortError';
    const cached = topTradersCache.get(coinAddress);
    if (cached && Date.now() - cached.timestamp < TOP_TRADERS_STALE_MAX) {
      return res.json(getTopTradersResponse(cached, { stale: true }));
    }
    res.status(isTimeout ? 504 : 500).json({
      success: false,
      error: isTimeout
        ? 'Top trader data request timed out. Please try again shortly.'
        : error.status === 429
          ? 'Rate limit reached. Please try again shortly.'
          : error.status === 403
            ? 'Top trader data is temporarily unavailable.'
            : 'Failed to fetch top traders',
      details: error.responseText || error.message,
    });
  }
});

// NEW FEED endpoint - Returns coins that are 1-96 hours old with $15k-$30k 5m volume
app.get('/api/coins/new', async (req, res) => {
  try {
    console.log('🆕 /api/coins/new endpoint called');
    
    // If no limit specified, return ALL coins (with WebSocket singleton, frontend can handle it)
    const limit = req.query.limit ? Math.min(parseInt(req.query.limit), 500) : 9999; // No limit by default
    
    // Return cached new coins (automatically refreshed every 30 minutes by auto-refresher)
    if (newCoins.length === 0) {
      console.log('⏳ NEW feed not yet loaded - returning empty array with loading indicator');
      // MOBILE FIX: Return empty array instead of 503 to prevent crashes
      return res.json({
        success: true,
        coins: [],
        count: 0,
        total: 0,
        loading: true,
        timestamp: new Date().toISOString(),
        message: 'NEW feed is loading, please refresh in a moment',
        criteria: {
          age: '0-96 hours',
          liquidity: '$5k-$200k',
          market_cap: '$20k-$1M',
          volume_1h: '$5k+',
          volume_6h: '$20k+'
        }
      });
    }
    
    const limitedCoins = newCoins.slice(0, limit);
    
    // Apply cached rugcheck data to coins
    const rugcheckEnriched = rugcheckBatchProcessor.enrichCoinsWithCache(limitedCoins);
    if (rugcheckEnriched > 0) {
      console.log(`🔒 Applied cached rugcheck data to ${rugcheckEnriched}/${limitedCoins.length} new coins`);
    }
    
    // 🆕 AUTO-ENRICH: Enrich top 20 new coins in the background for Age/Holders
    const TOP_COINS_TO_ENRICH = 20; // Increased from 10 for better UX
    if (limitedCoins.length > 0) {
      onDemandEnrichment.enrichCoins(
        limitedCoins.slice(0, TOP_COINS_TO_ENRICH),
        { maxConcurrent: 3, timeout: 2000 }
      ).then(enrichedCoins => {
        enrichedCoins.forEach((enriched, index) => {
          if (enriched.enriched && newCoins[index]) {
            Object.assign(newCoins[index], enriched);
          }
        });
        console.log(`✅ Auto-enriched top ${enrichedCoins.filter(c => c.enriched).length} new coins`);
      }).catch(err => {
        console.warn('⚠️ Background enrichment failed:', err.message);
      });
    }
    
    // Apply live Jupiter prices before returning
    const coinsWithLivePrices = applyLivePrices(limitedCoins);
    
    // � Resolve pool addresses for coins missing pairAddress (top 10 eagerly, rest in background)
    const EAGER_RESOLVE_NEW = 10;
    const newNeedingPools = coinsWithLivePrices.filter(c => !c.pairAddress && !c.poolAddress && c.mintAddress);
    if (newNeedingPools.length > 0) {
      console.log(`🔗 Resolving pool addresses for ${newNeedingPools.length} new coins (${EAGER_RESOLVE_NEW} eagerly)...`);
      await resolvePoolAddressesForCoins(newNeedingPools.slice(0, EAGER_RESOLVE_NEW));
      if (newNeedingPools.length > EAGER_RESOLVE_NEW) {
        resolvePoolAddressesForCoins(newNeedingPools.slice(EAGER_RESOLVE_NEW)).catch(err =>
          console.warn('⚠️ Background pool resolution error:', err.message)
        );
      }
    }
    
    // �📊 Preload chart data in background (DON'T WAIT - let response return immediately)
    console.log(`📊 Starting background chart preload for ${coinsWithLivePrices.length} coins...`);
    preloadChartData(coinsWithLivePrices, {
      batchSize: 3, // Process 3 at a time
      batchDelay: 1000 // 1 second between batches
    }).then(() => {
      console.log(`✅ Background chart preload completed for ${coinsWithLivePrices.length} new coins`);
    }).catch(err => {
      console.warn('⚠️ Background chart preload error:', err.message);
    });
    
    console.log(`✅ Returning ${coinsWithLivePrices.length}/${newCoins.length} new coins (chart data loading in background, limit: ${limit === 9999 ? 'ALL' : limit})`);
    
    res.json({
      success: true,
      coins: coinsWithLivePrices,
      count: coinsWithLivePrices.length,
      total: newCoins.length,
      timestamp: new Date().toISOString(),
      criteria: {
        age: '0-96 hours',
        liquidity: '$5k-$200k',
        market_cap: '$20k-$1M',
        volume_1h: '$5k+',
        volume_6h: '$20k+'
      }
    });
    
  } catch (error) {
    console.error('❌ Error in /api/coins/new endpoint:', error.message);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch new coins',
      details: error.message
    });
  }
});

// DEXTRENDING endpoint - Returns trending coins from Dexscreener
// MOONFEED endpoint — the default feed. Real-volume, rising coins from the
// whole multi-source pool, gated (≥$50k mcap, ≥$10k liquidity, ≥$10k verified
// lock when known) and ranked by momentum × volume quality × depth. See
// services/moonfeedRanker.js for the heuristics. Cached 90s, rebuilt in the
// background so a Home-button press is always instant.
const { rankMoonfeedCoins } = require('./services/moonfeedRanker');
const { buildSignals: buildXSignals } = require('./services/xMomentumService');
const MOONFEED_CACHE_TTL = 90 * 1000;
let moonfeedCoins = [];
let moonfeedLastBuild = 0;
let moonfeedBuildPromise = null;
let moonfeedLastDropped = {};

async function buildMoonfeedCoins() {
  // Make sure the shared candidate pool exists (shares the in-flight build if any)
  await fetchDexscreenerTrendingBatch();
  const pool = [...dextrendingCoins, ...whalefeedCoins, ...currentCoins];
  const trendSnapshot = xTrendsService.getMomentumSnapshot();
  const xSignals = buildXSignals({
    tweets: xFeedService.getMomentumSnapshot(),
    trends: trendSnapshot.trends,
    trendsUpdatedAt: trendSnapshot.updatedAt,
  });
  const withPrices = applyLivePrices(pool).map((coin) => {
    const mint = coin.mintAddress || coin.address || coin.tokenAddress;
    const signal = xSignals.get(mint);
    return signal ? { ...coin, ...signal, trendingOnX: true } : coin;
  });
  rugcheckBatchProcessor.enrichCoinsWithCache(withPrices);
  const { coins, dropped } = rankMoonfeedCoins(withPrices);
  moonfeedCoins = coins;
  moonfeedLastDropped = dropped;
  moonfeedLastBuild = Date.now();
  prewarmTopTraders(coins.map((coin) => coin.mintAddress || coin.address || coin.tokenAddress));
  // Fill in lock status for the coins people will actually see first.
  try { rugcheckBatchProcessor.queueFeedCoins(coins.slice(0, 40), 'moonfeed'); } catch (_) { /* optional */ }
  console.log(`🌙 Moonfeed ranked: ${coins.length} coins from ${pool.length} candidates — dropped ${JSON.stringify(dropped)}`);
  return coins;
}

function getMoonfeedCoins() {
  const fresh = moonfeedCoins.length > 0 && Date.now() - moonfeedLastBuild < MOONFEED_CACHE_TTL;
  if (fresh) return Promise.resolve(moonfeedCoins);
  if (!moonfeedBuildPromise) {
    moonfeedBuildPromise = buildMoonfeedCoins()
      .catch((err) => { console.error('❌ Moonfeed build failed:', err.message); return moonfeedCoins; })
      .finally(() => { moonfeedBuildPromise = null; });
  }
  if (moonfeedCoins.length > 0) return Promise.resolve(moonfeedCoins); // stale-while-revalidate
  return moonfeedBuildPromise;
}

app.get('/api/coins/moonfeed', async (req, res) => {
  try {
    const limit = req.query.limit ? Math.min(parseInt(req.query.limit) || 40, 100) : 40;
    const offset = Math.max(0, parseInt(req.query.offset) || 0);
    const ranked = await getMoonfeedCoins();
    const page = ranked.slice(offset, offset + limit);
    res.json({
      success: true,
      coins: page,
      count: page.length,
      total: ranked.length,
      dropped: moonfeedLastDropped,
      xMomentumCount: page.filter((coin) => coin.trendingOnX).length,
      builtAt: moonfeedLastBuild ? new Date(moonfeedLastBuild).toISOString() : null,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error('❌ Error in /api/coins/moonfeed endpoint:', error.message);
    res.status(500).json({ success: false, error: 'Failed to build Moonfeed', details: error.message });
  }
});

app.get('/api/coins/dextrending', async (req, res) => {
  try {
    console.log('🔥 /api/coins/dextrending endpoint called');
    
    const limit = req.query.limit ? Math.min(parseInt(req.query.limit), 100) : 30;
    
    // Fetch from Dexscreener trending API
    const dextrendingCoins = await fetchDexscreenerTrendingBatch();
    
    if (dextrendingCoins.length === 0) {
      return res.json({
        success: true,
        coins: [],
        count: 0,
        total: 0,
        message: 'No Dexscreener trending coins available',
        timestamp: new Date().toISOString()
      });
    }
    
    // Apply live prices from Jupiter before serving
    const coinsWithPrices = applyLivePrices(dextrendingCoins);
    
    // Apply cached rugcheck data BEFORE ranking so locked liquidity influences ordering
    const rugcheckEnriched = rugcheckBatchProcessor.enrichCoinsWithCache(coinsWithPrices);
    if (rugcheckEnriched > 0) {
      console.log(`🔒 Applied cached rugcheck data to ${rugcheckEnriched}/${coinsWithPrices.length} dextrending coins`);
    }
    
    const limitedCoins = rankDextrendingCoins(coinsWithPrices).slice(0, limit);
    
    // 🚫 NO AUTO-ENRICHMENT for DEXtrending - only enrich on-scroll/on-expand
    // DEXtrending already has good metadata from Dexscreener, enrichment should be user-triggered
    // This reduces unnecessary API calls and improves overall feed performance
    
    console.log(`✅ Returning ${limitedCoins.length}/${dextrendingCoins.length} DEXtrending coins (limit: ${limit}, on-demand enrichment only)`);
    
    res.json({
      success: true,
      coins: limitedCoins,
      count: limitedCoins.length,
      total: dextrendingCoins.length,
      timestamp: new Date().toISOString()
    });
    
  } catch (error) {
    console.error('❌ Error in /api/coins/dextrending endpoint:', error.message);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch Dexscreener trending coins',
      details: error.message
    });
  }
});

// WHALEFEED endpoint - Returns large, established coins (deep liquidity, no age cap)
app.get('/api/coins/whalefeed', async (req, res) => {
  try {
    console.log('🐋 /api/coins/whalefeed endpoint called');

    const limit = req.query.limit ? Math.min(parseInt(req.query.limit), 100) : 30;

    // Ensure the shared Dexscreener pool is built (also populates whalefeedCoins)
    await fetchDexscreenerTrendingBatch();

    if (whalefeedCoins.length === 0) {
      return res.json({
        success: true,
        coins: [],
        count: 0,
        total: 0,
        message: 'No whale coins available',
        timestamp: new Date().toISOString()
      });
    }

    // Apply live prices from Jupiter before serving
    const coinsWithPrices = applyLivePrices(whalefeedCoins);

    // Apply cached rugcheck data, then re-rank so lock status can influence order
    const rugcheckEnriched = rugcheckBatchProcessor.enrichCoinsWithCache(coinsWithPrices);
    if (rugcheckEnriched > 0) {
      console.log(`🔒 Applied cached rugcheck data to ${rugcheckEnriched}/${coinsWithPrices.length} whale coins`);
    }

    const limitedCoins = rankWhalefeedCoins(coinsWithPrices).slice(0, limit);

    console.log(`✅ Returning ${limitedCoins.length}/${whalefeedCoins.length} whale coins (limit: ${limit})`);

    res.json({
      success: true,
      coins: limitedCoins,
      count: limitedCoins.length,
      total: whalefeedCoins.length,
      timestamp: new Date().toISOString()
    });

  } catch (error) {
    console.error('❌ Error in /api/coins/whalefeed endpoint:', error.message);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch whale coins',
      details: error.message
    });
  }
});

// TRENDING endpoint - Returns trending coins
app.get('/api/coins/trending', async (req, res) => {
  try {
    console.log('🔥 /api/coins/trending endpoint called');
    
    // If no limit specified, return ALL coins (previously default was 100, max 500)
    // With WebSocket singleton, frontend can handle all coins safely
    const limit = req.query.limit ? Math.min(parseInt(req.query.limit), 500) : 9999; // No limit by default
    
    // Return current cached coins or fetch fresh
    let trendingCoins = currentCoins;
    if (trendingCoins.length === 0) {
      console.log('⚠️ No cached coins, fetching fresh batch...');
      trendingCoins = await fetchFreshCoinBatch();
      currentCoins = trendingCoins;
      global.coinsCache = trendingCoins;
      
      // Queue for rugcheck processing
      rugcheckBatchProcessor.queueFeedCoins(trendingCoins, 'trending');
    }
    
    // Apply live prices from Jupiter before serving
    trendingCoins = applyLivePrices(trendingCoins);
    
    const limitedCoins = trendingCoins.slice(0, limit);
    
    // Apply cached rugcheck data to coins
    const rugcheckEnriched = rugcheckBatchProcessor.enrichCoinsWithCache(limitedCoins);
    if (rugcheckEnriched > 0) {
      console.log(`🔒 Applied cached rugcheck data to ${rugcheckEnriched}/${limitedCoins.length} trending coins`);
    }
    
    // 🆕 AUTO-ENRICH: Enrich top 20 coins in the background for Age/Holders
    // This ensures holder data, age, and other enriched fields are available
    const TOP_COINS_TO_ENRICH = 20; // Increased from 10 for better UX
    if (limitedCoins.length > 0) {
      // Don't await - enrich in background to not block response
      onDemandEnrichment.enrichCoins(
        limitedCoins.slice(0, TOP_COINS_TO_ENRICH),
        { maxConcurrent: 3, timeout: 2000 }
      ).then(enrichedCoins => {
        // Update the cache with enriched data
        enrichedCoins.forEach((enriched, index) => {
          if (enriched.enriched && currentCoins[index]) {
            Object.assign(currentCoins[index], enriched);
          }
        });
        console.log(`✅ Auto-enriched top ${enrichedCoins.filter(c => c.enriched).length} trending coins`);
      }).catch(err => {
        console.warn('⚠️ Background enrichment failed:', err.message);
      });
    }
    
    // Apply live Jupiter prices before returning
    const coinsWithLivePrices = applyLivePrices(limitedCoins);
    
    // � Resolve pool addresses for coins missing pairAddress (top 10 eagerly, rest in background)
    // This is critical for chart loading — without pairAddress the chart can't fetch OHLCV data
    const EAGER_RESOLVE_TRENDING = 10;
    const trendingNeedingPools = coinsWithLivePrices.filter(c => !c.pairAddress && !c.poolAddress && c.mintAddress);
    if (trendingNeedingPools.length > 0) {
      console.log(`🔗 Resolving pool addresses for ${trendingNeedingPools.length} trending coins (${EAGER_RESOLVE_TRENDING} eagerly)...`);
      await resolvePoolAddressesForCoins(trendingNeedingPools.slice(0, EAGER_RESOLVE_TRENDING));
      if (trendingNeedingPools.length > EAGER_RESOLVE_TRENDING) {
        resolvePoolAddressesForCoins(trendingNeedingPools.slice(EAGER_RESOLVE_TRENDING)).catch(err =>
          console.warn('⚠️ Background pool resolution error:', err.message)
        );
      }
    }
    
    // �📊 Preload chart data in background (DON'T WAIT - let response return immediately)
    console.log(`📊 Starting background chart preload for ${coinsWithLivePrices.length} coins...`);
    preloadChartData(coinsWithLivePrices, {
      batchSize: 3, // Process 3 at a time
      batchDelay: 1000 // 1 second between batches
    }).then(() => {
      console.log(`✅ Background chart preload completed for ${coinsWithLivePrices.length} trending coins`);
    }).catch(err => {
      console.warn('⚠️ Background chart preload error:', err.message);
    });
    
    console.log(`✅ Returning ${coinsWithLivePrices.length}/${trendingCoins.length} trending coins (chart data loading in background, limit: ${limit === 9999 ? 'ALL' : limit})`);
    
    res.json({
      success: true,
      coins: coinsWithLivePrices,
      count: coinsWithLivePrices.length,
      total: trendingCoins.length,
      timestamp: new Date().toISOString()
    });
    
  } catch (error) {
    console.error('❌ Error in /api/coins/trending endpoint:', error.message);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch trending coins',
      details: error.message
    });
  }
});

// CUSTOM FILTER endpoint - Returns coins based on user-defined filters
app.get('/api/coins/custom', async (req, res) => {
  try {
    console.log('🎯 /api/coins/custom endpoint called with filters:', req.query);
    
    // Check if filters are provided
    const hasFilters = Object.keys(req.query).length > 0;
    
    // If no filters provided, return cached custom coins
    if (!hasFilters) {
      console.log('📦 No filters provided, returning cached custom coins');
      
      if (customCoins.length === 0) {
        // Try to load from storage
        const savedCoins = customCoinStorage.getCurrentBatch();
        if (savedCoins.length > 0) {
          customCoins = savedCoins;
          console.log(`📂 Loaded ${savedCoins.length} coins from storage`);
        }
      }
      
      if (customCoins.length === 0) {
        return res.json({
          success: true,
          coins: [],
          count: 0,
          total: 0,
          message: 'No custom filters applied yet',
          timestamp: new Date().toISOString()
        });
      }
      
      // Return cached coins (with any enrichment updates)
      return res.json({
        success: true,
        coins: customCoins,
        count: customCoins.length,
        total: customCoins.length,
        timestamp: new Date().toISOString(),
        cached: true
      });
    }
    
    // Build search params from query parameters
    const searchParams = {};
    
    // Liquidity filters
    if (req.query.minLiquidity) searchParams.minLiquidity = parseFloat(req.query.minLiquidity);
    if (req.query.maxLiquidity) searchParams.maxLiquidity = parseFloat(req.query.maxLiquidity);
    
    // Market cap filters
    if (req.query.minMarketCap) searchParams.minMarketCap = parseFloat(req.query.minMarketCap);
    if (req.query.maxMarketCap) searchParams.maxMarketCap = parseFloat(req.query.maxMarketCap);
    
    // Volume filters
    if (req.query.minVolume) {
      const timeframe = req.query.volumeTimeframe || '24h';
      const volumeKey = `minVolume_${timeframe}`;
      searchParams[volumeKey] = parseFloat(req.query.minVolume);
    }
    if (req.query.maxVolume) {
      const timeframe = req.query.volumeTimeframe || '24h';
      const volumeKey = `maxVolume_${timeframe}`;
      searchParams[volumeKey] = parseFloat(req.query.maxVolume);
    }
    
    // Creation date filters (convert dates to timestamps)
    if (req.query.minCreatedAt) {
      const date = new Date(req.query.minCreatedAt);
      searchParams.minCreatedAt = date.getTime();
    }
    if (req.query.maxCreatedAt) {
      const date = new Date(req.query.maxCreatedAt);
      date.setHours(23, 59, 59, 999); // End of day
      searchParams.maxCreatedAt = date.getTime();
    }
    
    // Trading activity filters
    if (req.query.minBuys) searchParams.minBuys = parseInt(req.query.minBuys);
    if (req.query.minSells) searchParams.minSells = parseInt(req.query.minSells);
    if (req.query.minTotalTransactions) searchParams.minTotalTransactions = parseInt(req.query.minTotalTransactions);
    
    // Default sorting and limit
    searchParams.sortBy = 'volume_24h';
    searchParams.sortOrder = 'desc';
    searchParams.limit = 200;
    searchParams.page = 1;
    
    console.log('📊 Solana Tracker search params:', searchParams);
    
    // Make API call to Solana Tracker
    const response = await makeSolanaTrackerRequest('/search', searchParams);
    
    if (response.status !== 'success' || !response.data) {
      throw new Error('Invalid response from Solana Tracker');
    }

    const tokens = response.data;
    console.log(`🔍 Got ${tokens.length} tokens from custom filters`);

    // Format tokens for frontend
    const formattedTokens = tokens.map((token, index) => ({
      mintAddress: token.mint,
      name: token.name || 'Unknown',
      symbol: token.symbol || 'UNKNOWN',
      image: token.image || null,
      profileImage: token.image || null,
      logo: token.image || null,
      price_usd: token.priceUsd || 0,
      market_cap_usd: token.marketCapUsd || 0,
      volume_24h_usd: token.volume_24h || 0,
      volume_5m: token.volume_5m || 0,
      liquidity: token.liquidity || 0,
      liquidity_usd: token.liquidityUsd || token.liquidity || 0,
      created_timestamp: token.createdAt ? new Date(token.createdAt).getTime() : Date.now(),
      description: token.description || '',
      buys_24h: token.buys_24h || 0,
      sells_24h: token.sells_24h || 0,
      transactions_24h: (token.buys_24h || 0) + (token.sells_24h || 0),
      priority: index + 1,
      source: 'custom-filter'
    }));
    
    // Apply priority scoring
    const coinsWithPriority = rugcheckService.sortCoinsByPriority(formattedTokens);

    // NO PRE-ENRICHMENT - use on-demand enrichment only
    console.log('🎯 Custom filtered coins ready (on-demand enrichment only)');
    
    // Cache the results (NO enrichment)
    customCoins = coinsWithPriority;
    
    // Save to storage with filters
    customCoinStorage.saveBatch(coinsWithPriority, req.query);

    // Apply live Jupiter prices before returning
    const coinsWithLivePrices = applyLivePrices(coinsWithPriority);

    console.log(`✅ Returning ${coinsWithLivePrices.length} custom filtered coins (on-demand enrichment only)`);
    
    res.json({
      success: true,
      coins: coinsWithLivePrices,
      count: coinsWithLivePrices.length,
      total: coinsWithPriority.length,
      timestamp: new Date().toISOString(),
      filters: req.query
    });
    
  } catch (error) {
    console.error('❌ Error in /api/coins/custom endpoint:', error.message);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch custom filtered coins',
      details: error.message
    });
  }
});

// GRADUATING endpoint - Returns Pump.fun tokens about to graduate
// 🆕 NOW USING MORALIS API (replaced BitQuery on Nov 7, 2025)
// Returns tokens with 70-100% bonding curve progress, sorted by graduation score
app.get('/api/coins/graduating', async (req, res) => {
  try {
    console.log('🎓 /api/coins/graduating endpoint called (Solana Tracker API)');
    
    const limit = req.query.limit ? Math.min(parseInt(req.query.limit), 100) : 100;
    
    // Use Solana Tracker for graduating tokens (real bonding-curve progress)
    const graduatingService = require('./graduatingService');
    
    // Only the 80%+ band — the <80% band is the separate Trenches feed (see
    // graduatingService.js), so the two feeds don't show near-duplicate coins.
    const graduatingTokens = await graduatingService.getGraduatingOnlyTokens();
    
    if (graduatingTokens.length === 0) {
      console.log('⚠️ No graduating tokens found');
      return res.json({
        success: true,
        coins: [],
        count: 0,
        total: 0,
        message: 'No graduating tokens available',
        timestamp: new Date().toISOString()
      });
    }
    
    const limitedCoins = graduatingTokens.slice(0, limit);
    
    // Apply cached rugcheck data to coins
    const rugcheckEnriched = rugcheckBatchProcessor.enrichCoinsWithCache(limitedCoins);
    if (rugcheckEnriched > 0) {
      console.log(`🔒 Applied cached rugcheck data to ${rugcheckEnriched}/${limitedCoins.length} graduating coins`);
    }
    
    // Queue graduating tokens for background rugcheck processing (if not already cached)
    rugcheckBatchProcessor.queueFeedCoins(limitedCoins, 'graduating');
    
    // 🆕 AUTO-ENRICH: Enrich top 20 graduating coins in the background for Age/Holders
    const TOP_COINS_TO_ENRICH = 20;
    if (limitedCoins.length > 0) {
      onDemandEnrichment.enrichCoins(
        limitedCoins.slice(0, TOP_COINS_TO_ENRICH),
        { maxConcurrent: 3, timeout: 2000 }
      ).then(enrichedCoins => {
        enrichedCoins.forEach((enriched, index) => {
          if (enriched.enriched && graduatingTokens[index]) {
            Object.assign(graduatingTokens[index], enriched);
          }
        });
        console.log(`✅ Auto-enriched top ${enrichedCoins.filter(c => c.enriched).length} graduating coins`);
      }).catch(err => {
        console.warn('⚠️ Background enrichment failed:', err.message);
      });
    }
    
    // Apply live prices from Jupiter before serving
    const coinsWithPrices = applyLivePrices(limitedCoins);

    // 🔗 Resolve pool addresses for graduating coins missing pairAddress
    // Critical for chart loading — pump.fun tokens start with no pairAddress
    const EAGER_RESOLVE_GRADUATING = 10;
    const graduatingNeedingPools = coinsWithPrices.filter(c => !c.pairAddress && !c.poolAddress && c.mintAddress);
    if (graduatingNeedingPools.length > 0) {
      console.log(`🔗 Resolving pool addresses for ${graduatingNeedingPools.length} graduating coins (${EAGER_RESOLVE_GRADUATING} eagerly)...`);
      await resolvePoolAddressesForCoins(graduatingNeedingPools.slice(0, EAGER_RESOLVE_GRADUATING));
      if (graduatingNeedingPools.length > EAGER_RESOLVE_GRADUATING) {
        resolvePoolAddressesForCoins(graduatingNeedingPools.slice(EAGER_RESOLVE_GRADUATING)).catch(err =>
          console.warn('⚠️ Background graduating pool resolution error:', err.message)
        );
      }
    }

    console.log(`✅ Returning ${limitedCoins.length}/${graduatingTokens.length} graduating coins (limit: ${limit}, on-demand enrichment only)`);
    
    res.json({
      success: true,
      coins: coinsWithPrices,
      count: coinsWithPrices.length,
      total: graduatingTokens.length,
      timestamp: new Date().toISOString()
    });
    
  } catch (error) {
    console.error('❌ Error in /api/coins/graduating endpoint:', error.message);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch graduating coins',
      details: error.message
    });
  }
});

// TRENCHES endpoint - Earlier bonding-curve pump.fun tokens than Graduating,
// gated on real liquidity/market cap so it's promising early plays, not noise.
app.get('/api/coins/trenches', async (req, res) => {
  try {
    console.log('⚔️ /api/coins/trenches endpoint called (Solana Tracker API)');

    const limit = req.query.limit ? Math.min(parseInt(req.query.limit), 100) : 100;

    const graduatingService = require('./graduatingService');
    const trenchesTokens = await graduatingService.getTrenchesTokens();

    if (trenchesTokens.length === 0) {
      console.log('⚠️ No trenches tokens found');
      return res.json({
        success: true,
        coins: [],
        count: 0,
        total: 0,
        message: 'No trenches tokens available',
        timestamp: new Date().toISOString()
      });
    }

    const limitedCoins = trenchesTokens.slice(0, limit);

    // Apply cached rugcheck data to coins
    const rugcheckEnriched = rugcheckBatchProcessor.enrichCoinsWithCache(limitedCoins);
    if (rugcheckEnriched > 0) {
      console.log(`🔒 Applied cached rugcheck data to ${rugcheckEnriched}/${limitedCoins.length} trenches coins`);
    }

    // Queue trenches tokens for background rugcheck processing (if not already cached)
    rugcheckBatchProcessor.queueFeedCoins(limitedCoins, 'trenches');

    // 🆕 AUTO-ENRICH: Enrich top 20 trenches coins in the background for Age/Holders
    const TOP_COINS_TO_ENRICH = 20;
    if (limitedCoins.length > 0) {
      onDemandEnrichment.enrichCoins(
        limitedCoins.slice(0, TOP_COINS_TO_ENRICH),
        { maxConcurrent: 3, timeout: 2000 }
      ).then(enrichedCoins => {
        enrichedCoins.forEach((enriched, index) => {
          if (enriched.enriched && trenchesTokens[index]) {
            Object.assign(trenchesTokens[index], enriched);
          }
        });
        console.log(`✅ Auto-enriched top ${enrichedCoins.filter(c => c.enriched).length} trenches coins`);
      }).catch(err => {
        console.warn('⚠️ Background enrichment failed:', err.message);
      });
    }

    // Apply live prices from Jupiter before serving
    const coinsWithPrices = applyLivePrices(limitedCoins);
    const eligibleCoins = coinsWithPrices.filter(coin => {
      const marketCap = Number(
        coin.market_cap_usd ?? coin.marketCapUsd ?? coin.marketCap
          ?? coin.market_cap ?? coin.mcap ?? coin.fdv
      );
      return Number.isFinite(marketCap) && marketCap >= 1;
    });

    // 🔗 Resolve pool addresses for trenches coins missing pairAddress
    const EAGER_RESOLVE_TRENCHES = 10;
    const trenchesNeedingPools = eligibleCoins.filter(c => !c.pairAddress && !c.poolAddress && c.mintAddress);
    if (trenchesNeedingPools.length > 0) {
      console.log(`🔗 Resolving pool addresses for ${trenchesNeedingPools.length} trenches coins (${EAGER_RESOLVE_TRENCHES} eagerly)...`);
      await resolvePoolAddressesForCoins(trenchesNeedingPools.slice(0, EAGER_RESOLVE_TRENCHES));
      if (trenchesNeedingPools.length > EAGER_RESOLVE_TRENCHES) {
        resolvePoolAddressesForCoins(trenchesNeedingPools.slice(EAGER_RESOLVE_TRENCHES)).catch(err =>
          console.warn('⚠️ Background trenches pool resolution error:', err.message)
        );
      }
    }

    console.log(`✅ Returning ${eligibleCoins.length}/${trenchesTokens.length} trenches coins (limit: ${limit}, on-demand enrichment only)`);

    res.json({
      success: true,
      coins: eligibleCoins,
      count: eligibleCoins.length,
      total: trenchesTokens.length,
      timestamp: new Date().toISOString()
    });

  } catch (error) {
    console.error('❌ Error in /api/coins/trenches endpoint:', error.message);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch trenches coins',
      details: error.message
    });
  }
});

// Resolve pool address for a single mint address (used by frontend chart fallback)
app.get('/api/resolve-pool/:mintAddress', async (req, res) => {
  try {
    const { mintAddress } = req.params;
    if (!mintAddress || mintAddress.length < 32) {
      return res.status(400).json({ success: false, error: 'Invalid mint address' });
    }
    const poolAddress = await resolvePoolAddress(mintAddress);
    res.json({ success: true, poolAddress: poolAddress || null });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Derive the Pump.fun bonding curve PDA address for a mint (used by the frontend chart)
app.get('/api/bonding-curve/:mintAddress', async (req, res) => {
  try {
    const { mintAddress } = req.params;
    if (!mintAddress || mintAddress.length < 32) {
      return res.status(400).json({ success: false, error: 'Invalid mint address' });
    }
    const { PublicKey } = require('@solana/web3.js');
    const PUMPFUN_PROGRAM = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
    const mintPubkey = new PublicKey(mintAddress);
    const [bondingCurvePDA] = PublicKey.findProgramAddressSync(
      [Buffer.from('bonding-curve'), mintPubkey.toBuffer()],
      new PublicKey(PUMPFUN_PROGRAM)
    );
    res.json({ success: true, bondingCurveAddress: bondingCurvePDA.toBase58() });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Admin endpoint: Check Dextrending auto-refresher status
app.get('/api/admin/dextrending-refresher-status', (req, res) => {
  try {
    const status = dextrendingAutoRefresher.getStatus();
    res.json(status);
  } catch (error) {
    res.status(500).json({
      error: error.message,
      isRunning: false
    });
  }
});

// Admin endpoint: Manually trigger Dextrending refresh
app.post('/api/admin/dextrending-refresh-trigger', async (req, res) => {
  try {
    const result = await dextrendingAutoRefresher.triggerRefresh();
    res.json(result);
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
});

// Admin endpoint: Check rugcheck batch processor stats
app.get('/api/admin/rugcheck-stats', (req, res) => {
  try {
    const stats = rugcheckBatchProcessor.getStats();
    res.json({
      success: true,
      ...stats,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Admin endpoint: Manually trigger trending refresh
app.post('/api/admin/trending-refresh-trigger', async (req, res) => {
  try {
    const result = await trendingAutoRefresher.triggerRefresh();
    res.json(result);
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
});

// Admin endpoint: Manually trigger new feed refresh
app.post('/api/admin/new-refresh-trigger', async (req, res) => {
  try {
    const result = await newFeedAutoRefresher.triggerRefresh();
    res.json(result);
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
});

// Start DexScreener auto-enricher for TRENDING feed
function startDexscreenerAutoEnricher() {
  if (currentCoins.length > 0) {
    console.log('🎨 Starting DexScreener enrichment for TRENDING feed (first 10 prioritized)');
    dexscreenerAutoEnricher.start(() => currentCoins, 'trending');
    
    // Start periodic re-enrichment (every 5 minutes)
    dexscreenerAutoEnricher.startPeriodicReEnrichment();
  }
}

// Start Rugcheck auto-processor for TRENDING feed
function startRugcheckAutoProcessor() {
  if (currentCoins.length > 0) {
    console.log('🔍 Starting Rugcheck for TRENDING feed (first 10 prioritized)');
    rugcheckAutoProcessor.start(() => currentCoins);
  }
}

// Start DexScreener auto-enricher for NEW feed
function startNewFeedDexscreenerEnricher() {
  if (newCoins.length > 0) {
    console.log('🎨 Starting DexScreener enrichment for NEW feed (first 10 prioritized)');
    dexscreenerAutoEnricher.start(() => newCoins, 'new');
  }
}

// Start Rugcheck auto-processor for NEW feed
function startNewFeedRugcheckProcessor() {
  if (newCoins.length > 0) {
    console.log('🔍 Starting Rugcheck for NEW feed (first 10 prioritized)');
    rugcheckAutoProcessor.startNewFeed(() => newCoins);
  }
}

// Start all enrichment for NEW feed
function startNewFeedEnrichment() {
  startNewFeedDexscreenerEnricher();
  startNewFeedRugcheckProcessor();
}

// Start trending auto-refresher (refreshes trending coins every 24 hours)
function startTrendingAutoRefresher() {
  if (currentCoins.length > 0) {
    trendingAutoRefresher.start(
      // Function to fetch fresh TRENDING coins
      fetchFreshCoinBatch,
      // Function to save batch to storage
      (freshBatch) => {
        coinStorage.saveBatch(freshBatch);
      },
      // Callback when refresh completes - update cache and queue rugcheck
      async (freshTrendingBatch) => {
        console.log(`🔄 Updating TRENDING feed cache with ${freshTrendingBatch.length} fresh coins`);
        currentCoins = freshTrendingBatch;
        global.coinsCache = freshTrendingBatch;
        
        // Update Native RPC Price Service with new coin list
        if (solanaNativePriceService && solanaNativePriceService.isRunning) {
          solanaNativePriceService.updateCoinList(freshTrendingBatch);
        }
        
        // Queue coins for background rugcheck processing
        rugcheckBatchProcessor.queueFeedCoins(freshTrendingBatch, 'trending');
        
        console.log('✅ TRENDING feed cache updated (rugcheck queued for background processing)');
      }
    );
  }
}

// Start new feed auto-refresher (refreshes new coins every 30 minutes)
function startNewFeedAutoRefresher() {
  newFeedAutoRefresher.start(
    // Function to fetch fresh NEW coins
    fetchNewCoinBatch,
    // Callback when refresh completes - update cache and queue rugcheck
    async (freshNewBatch) => {
      console.log(`🔄 Updating NEW feed cache with ${freshNewBatch.length} fresh coins`);
      
      // Save to storage
      newCoinStorage.saveBatch(freshNewBatch);
      
      // Update cache
      newCoins = freshNewBatch;
      
      // Update Native RPC Price Service with combined coin list (TRENDING + NEW)
      if (solanaNativePriceService && solanaNativePriceService.isRunning) {
        const allCoins = [...currentCoins, ...freshNewBatch];
        solanaNativePriceService.updateCoinList(allCoins);
        console.log(`🔗 Updated Native RPC service with ${allCoins.length} coins after NEW feed refresh`);
      }
      
      // Queue coins for background rugcheck processing
      rugcheckBatchProcessor.queueFeedCoins(freshNewBatch, 'new');
      
      console.log('✅ NEW feed cache updated (rugcheck queued for background processing)');
    }
  );
}

// Start Dextrending auto-refresher (refreshes Dexscreener trending coins every hour)
function startDextrendingAutoRefresher() {
  dextrendingAutoRefresher.start(
    // Function to fetch fresh DEXTRENDING coins
    fetchDexscreenerTrendingBatch,
    // Callback when refresh completes - update cache and queue rugcheck
    async (freshDextrendingBatch) => {
      console.log(`🔄 Updating DEXTRENDING feed cache with ${freshDextrendingBatch.length} fresh coins`);
      
      // Update cache
      dextrendingCoins = freshDextrendingBatch;
      dextrendingLastFetch = Date.now();
      
      // ✅ Update Native RPC Price Service with DEXtrending coins
      if (solanaNativePriceService && solanaNativePriceService.isRunning) {
        const allCoins = [...currentCoins, ...newCoins, ...freshDextrendingBatch];
        solanaNativePriceService.updateCoinList(allCoins);
        console.log(`🔗 Updated Native RPC service with ${allCoins.length} total coins after DEXTRENDING refresh`);
      }
      
      // Queue coins for background rugcheck processing
      rugcheckBatchProcessor.queueFeedCoins(freshDextrendingBatch, 'dextrending');
      if (whalefeedCoins.length > 0) {
        rugcheckBatchProcessor.queueFeedCoins(whalefeedCoins, 'whalefeed');
      }
      
      console.log('✅ DEXTRENDING feed cache updated (rugcheck queued for background processing)');
    }
  );

  // Warm the cache immediately — a cold pool build takes ~60s and would otherwise
  // block the first user request.
  fetchDexscreenerTrendingBatch()
    .then(coins => {
      if (coins.length > 0) {
        rugcheckBatchProcessor.queueFeedCoins(coins, 'dextrending');
      }
      if (whalefeedCoins.length > 0) {
        rugcheckBatchProcessor.queueFeedCoins(whalefeedCoins, 'whalefeed');
      }
      console.log(`🔥 DEXTRENDING cache warmed with ${coins.length} coins (${whalefeedCoins.length} whale)`);
    })
    .catch(err => console.error('❌ DEXTRENDING cache warm-up failed:', err.message));
}

// ═══════════════════════════════════════════════════════════════
// SERVER STARTUP
// ═══════════════════════════════════════════════════════════════

// Create HTTP server for WebSocket support
const server = http.createServer(app);

// Initialize WebSocket Router for clean path-based routing
const wsRouter = new WebSocketRouter(server);
console.log('✅ WebSocket Router initialized');

// ⭐ Initialize Price WebSocket Server (Solana RPC only - for "Twelve" tab)
try {
  const priceWsServer = new PriceWebSocketServer();
  wsRouter.register('/ws/price', priceWsServer.wss);
  console.log('✅ Price WebSocket Server initialized and registered on /ws/price');
} catch (error) {
  console.error('❌ Failed to initialize Price WebSocket Server:', error.message);
  console.error('   Stack:', error.stack);
}

// Initialize Birdeye WebSocket Proxy
try {
  const birdeyeProxy = new BirdeyeWebSocketProxy();
  wsRouter.register('/birdeye-ws', birdeyeProxy.wss);
  console.log('✅ Birdeye WebSocket Proxy initialized and registered on /birdeye-ws');
} catch (error) {
  console.error('❌ Failed to initialize Birdeye WebSocket Proxy:', error.message);
  console.error('   Stack:', error.stack);
}

// Initialize main WebSocket server (Jupiter prices, etc.)
const wsServer = new WebSocketServer();
wsRouter.register('/ws', wsServer.wss);
console.log('✅ Main WebSocket Server initialized and registered on /ws');

server.listen(PORT, async () => {
  console.log('\n🚀 ═══════════════════════════════════════════════════════════════');
  console.log(`🚀 MoonFeed Backend Server running on port ${PORT}`);
  console.log('🚀 ═══════════════════════════════════════════════════════════════\n');
  console.log(`📈 Chart OHLCV source: ${COINGECKO_API_KEY ? 'CoinGecko Pro (paid key detected, 300/min)' : 'GeckoTerminal keyless (~30/min)'}`);
  
  // Connect to MongoDB for comments feature
  await connectDB();

  // Start server-side push monitors (no-op until FIREBASE_SERVICE_ACCOUNT is set)
  try { pushMonitors.start(); } catch (e) { console.error('[push] failed to start monitors:', e.message); }

  // Register/sync the Helius wallet-trade webhook (no-op until env is set)
  try { require('./services/heliusWebhookService').start(); } catch (e) { console.error('[webhook] failed to start:', e.message); }

  // Live X feed + pump.fun launch matching (no-op until TWITTERAPI_IO_KEY is set)
  xFeedService.start().catch((e) => console.error('[x-feed] failed to start:', e.message));
  
  // Initialize feeds and start auto-refreshers
  initializeWithLatestBatch();

  // Pre-warm X Tracker so the panel's first open is instant instead of
  // waiting ~10-20s for the first live Grok call. Delayed so the coin pools
  // above have a moment to populate (better coin-matching on the first pass).
  setTimeout(() => { try { xTrendsService.prewarm(); } catch (e) { console.error('[x-trends] prewarm failed:', e.message); } }, 15000);

  // Start Solana Native RPC Price Service (TRUE on-chain prices from blockchain)
  console.log('🔗 Starting Solana Native RPC Price Service (Direct Blockchain)...');
  console.log('⚡ Using ON-DEMAND mode - prices fetched only when requested');
  console.log('💡 Frontend will request prices as user scrolls through coins');
  
  // 🔥 CRITICAL: Connect RPC service to WebSocket to broadcast live prices
  solanaNativePriceService.on('prices-updated', (priceUpdates) => {
    // Broadcast price updates to all connected WebSocket clients
    if (wsServer && wsServer.wss) {
      wsServer.wss.clients.forEach((client) => {
        if (client.readyState === 1) { // WebSocket.OPEN
          try {
            client.send(JSON.stringify({
              type: 'price-update',
              data: priceUpdates,
              timestamp: Date.now(),
              source: 'solana-blockchain'
            }));
          } catch (error) {
            console.error('❌ Error broadcasting RPC price:', error.message);
          }
        }
      });
      
      // Log every 10 updates to reduce noise
      if (priceUpdates.length > 0 && Math.random() < 0.1) {
        console.log(`📡 Broadcasted ${priceUpdates.length} live blockchain prices to ${wsServer.wss.clients.size} clients`);
      }
    }
  });
  
  // ⚡ NEW APPROACH: Don't fetch all coins at once - use on-demand fetching instead
  // The frontend will call /api/price/:mintAddress for each visible coin
  // This is MUCH faster and more efficient than fetching 267 coins sequentially
  
  console.log(`✅ Solana Native RPC Price Service initialized (on-demand mode)`);
  console.log(`📡 Ready to serve live on-chain prices via /api/price/:mintAddress`);
  
  // DISABLED: Jupiter service (replaced with Native RPC for TRUE on-chain accuracy)
  // jupiterLivePriceService.start(currentCoins);
});
// Trigger redeploy Thu Dec 11 14:28:41 PST 2025
