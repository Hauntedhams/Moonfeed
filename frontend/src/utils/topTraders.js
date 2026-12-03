import { useEffect, useState } from 'react';
import { getFullApiUrl } from '../config/api';
import debug from './debug';

const FRESH_TTL_MS = 5 * 60 * 1000;
const STALE_TTL_MS = 60 * 60 * 1000;
const stores = new Map();

const emptyState = {
  traders: [],
  loading: false,
  loaded: false,
  error: null,
  stale: false,
  updatedAt: 0,
};

function getStore(coinAddress) {
  if (!stores.has(coinAddress)) {
    stores.set(coinAddress, {
      state: { ...emptyState },
      listeners: new Set(),
      promise: null,
    });
  }
  return stores.get(coinAddress);
}

function updateStore(coinAddress, patch) {
  const store = getStore(coinAddress);
  store.state = { ...store.state, ...patch };
  store.listeners.forEach((listener) => listener(store.state));
  return store.state;
}

function errorMessage(error) {
  if (error?.name === 'AbortError') return 'Request timed out. Please try again.';
  if (String(error?.message).includes('no remaining credits')) {
    return 'Top trader data is temporarily unavailable.';
  }
  if (/Failed to fetch|Load failed|NetworkError/i.test(String(error?.message))) {
    return 'Network error. Please check your connection.';
  }
  return error?.message || 'Failed to load top traders';
}

export function getTopTradersSnapshot(coinAddress) {
  if (!coinAddress) return { ...emptyState };
  return getStore(coinAddress).state;
}

export function fetchTopTraders(coinAddress, { force = false } = {}) {
  if (!coinAddress) return Promise.reject(new Error('No coin address provided'));

  const store = getStore(coinAddress);
  const age = Date.now() - store.state.updatedAt;
  if (!force && store.state.loaded && age < FRESH_TTL_MS) {
    return Promise.resolve(store.state);
  }
  if (store.promise) return store.promise;

  const startedAt = performance.now();
  updateStore(coinAddress, { loading: true, error: null });

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 12000);
  const promise = fetch(getFullApiUrl(`/api/top-traders/${coinAddress}`), {
    signal: controller.signal,
    headers: { Accept: 'application/json' },
  })
    .then(async (response) => {
      const result = await response.json().catch(() => ({}));
      if (!response.ok || result.success !== true || !Array.isArray(result.data)) {
        throw new Error(result.error || result.details || `HTTP ${response.status}: Failed to fetch top traders`);
      }

      debug.log(
        `⚡ top traders ${coinAddress.slice(0, 4)}…${coinAddress.slice(-4)}: ${(performance.now() - startedAt).toFixed(0)}ms`,
        result.cached ? 'backend cache' : 'provider',
      );
      return updateStore(coinAddress, {
        traders: result.data,
        loading: false,
        loaded: true,
        error: null,
        stale: Boolean(result.stale),
        updatedAt: Date.now(),
      });
    })
    .catch((error) => {
      const message = errorMessage(error);
      updateStore(coinAddress, {
        loading: false,
        error: store.state.traders.length ? null : message,
        stale: store.state.loaded,
      });
      if (!store.state.traders.length) throw error;
      debug.warn(`Top-trader refresh failed for ${coinAddress.slice(0, 4)}…; keeping cached rows:`, message);
      return store.state;
    })
    .finally(() => {
      clearTimeout(timeoutId);
      store.promise = null;
    });

  store.promise = promise;
  return promise;
}

export function prefetchTopTraders(coinAddress) {
  if (!coinAddress) return Promise.resolve(null);
  const snapshot = getTopTradersSnapshot(coinAddress);
  if (snapshot.loaded && Date.now() - snapshot.updatedAt < STALE_TTL_MS) {
    if (Date.now() - snapshot.updatedAt < FRESH_TTL_MS) return Promise.resolve(snapshot);
    return fetchTopTraders(coinAddress).catch(() => snapshot);
  }
  return fetchTopTraders(coinAddress).catch(() => getTopTradersSnapshot(coinAddress));
}

export function useTopTraders(coinAddress, enabled = true) {
  const [snapshot, setSnapshot] = useState(() => getTopTradersSnapshot(coinAddress));

  useEffect(() => {
    if (!coinAddress) {
      setSnapshot({ ...emptyState });
      return undefined;
    }

    const store = getStore(coinAddress);
    const listener = (next) => setSnapshot(next);
    store.listeners.add(listener);
    setSnapshot(store.state);
    if (enabled) fetchTopTraders(coinAddress).catch(() => {});

    return () => store.listeners.delete(listener);
  }, [coinAddress, enabled]);

  return snapshot;
}
