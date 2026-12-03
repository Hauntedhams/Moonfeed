import { API_CONFIG } from '../config/api';
import { DEFAULT_TF_INDEX, TIMEFRAMES } from './chartTimeframes';

const STORAGE_KEY = 'moonfeed_chart_cache_v1';
const MAX_MEMORY_ENTRIES = 24;
const MAX_PERSISTED_ENTRIES = 8;
const STALE_MAX_MS = 24 * 60 * 60 * 1000;
const memory = new Map();
const pending = new Map();

const freshTtlFor = (url) => {
  if (url.includes('/minute?')) return 90 * 1000;
  if (url.includes('/hour?')) return 5 * 60 * 1000;
  return 10 * 60 * 1000;
};

function readPersisted() {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function persist(entryKey, entry) {
  try {
    const stored = readPersisted();
    stored[entryKey] = entry;
    const trimmed = Object.entries(stored)
      .filter(([, value]) => value?.updatedAt && Date.now() - value.updatedAt < STALE_MAX_MS)
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
      .slice(0, MAX_PERSISTED_ENTRIES);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(trimmed)));
  } catch {
    // Cache persistence is optional; quota/private mode must not block charts.
  }
}

function getEntry(key) {
  const inMemory = memory.get(key);
  if (inMemory) return inMemory;
  const persisted = readPersisted()[key];
  if (!persisted?.data || !persisted?.updatedAt) return null;
  if (Date.now() - persisted.updatedAt >= STALE_MAX_MS) return null;
  remember(key, persisted);
  return persisted;
}

function remember(key, entry) {
  memory.set(key, entry);
  if (memory.size <= MAX_MEMORY_ENTRIES) return;
  const oldest = [...memory.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt)[0];
  if (oldest) memory.delete(oldest[0]);
}

function chartError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

async function requestChartJson(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw chartError(response.status, data.error || `Chart request failed: HTTP ${response.status}`);
    return data;
  } finally {
    clearTimeout(timer);
  }
}

export function fetchChartJson(url, { timeoutMs = 10000, freshTtl = freshTtlFor(url) } = {}) {
  const cached = getEntry(url);
  const age = cached ? Date.now() - cached.updatedAt : Infinity;
  if (cached && age < freshTtl) {
    return Promise.resolve({ data: cached.data, cached: true, stale: false });
  }

  if (pending.has(url)) {
    if (cached && age < STALE_MAX_MS) return Promise.resolve({ data: cached.data, cached: true, stale: true });
    return pending.get(url);
  }

  const request = requestChartJson(url, timeoutMs)
    .then((data) => {
      const entry = { data, updatedAt: Date.now() };
      remember(url, entry);
      persist(url, entry);
      return { data, cached: false, stale: false };
    })
    .catch((error) => {
      if (cached && age < STALE_MAX_MS) return { data: cached.data, cached: true, stale: true };
      throw error;
    })
    .finally(() => pending.delete(url));

  pending.set(url, request);
  if (cached && age < STALE_MAX_MS) {
    request.catch(() => {});
    return Promise.resolve({ data: cached.data, cached: true, stale: true });
  }
  return request;
}

export async function prefetchCoinChart(coin) {
  const mint = coin?.mintAddress || coin?.tokenAddress || coin?.address;
  if (!mint) return null;
  const tf = TIMEFRAMES[DEFAULT_TF_INDEX];
  let pool = coin?.pairAddress || coin?.poolAddress || coin?.ammAccount;

  if (!pool) {
    const resolveUrl = `${API_CONFIG.BASE_URL}/api/resolve-pool/${mint}`;
    try {
      const resolved = await fetchChartJson(resolveUrl, { freshTtl: 60 * 60 * 1000, timeoutMs: 5000 });
      pool = resolved.data?.poolAddress || null;
    } catch {
      pool = null;
    }
  }

  const url = pool
    ? `${API_CONFIG.BASE_URL}/api/geckoterminal/ohlcv/solana/${pool}/${tf.interval}?aggregate=${tf.aggregate}&limit=1000&token=${encodeURIComponent(mint)}`
    : `${API_CONFIG.BASE_URL}/api/chart-data/${mint}?timeframe=${tf.label}`;
  return fetchChartJson(url);
}
