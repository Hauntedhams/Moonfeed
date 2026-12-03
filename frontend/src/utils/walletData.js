import { fetchJsonWithTimeout, getFullApiUrl } from '../config/api';

const ANALYTICS_TTL_MS = 3 * 60 * 1000;
const POSITION_TTL_MS = 60 * 1000;
const STALE_TTL_MS = 24 * 60 * 60 * 1000;
const analyticsCache = new Map();
const positionCache = new Map();
const warmKeys = new Set();
const priorityWarmKeys = new Set();

function readThroughFetch(cache, key, url, ttl, { force = false } = {}) {
  const cached = cache.get(key);
  const age = cached ? Date.now() - cached.updatedAt : Infinity;
  if (!force && age < ttl) return Promise.resolve(cached.data);
  if (cached?.promise) return cached.promise;

  const promise = fetchJsonWithTimeout(url, { timeoutMs: 12000 })
    .then((data) => {
      cache.set(key, { data, updatedAt: Date.now(), promise: null });
      return data;
    })
    .catch((error) => {
      if (cached && Date.now() - cached.updatedAt < STALE_TTL_MS) {
        cache.set(key, { ...cached, promise: null });
        return cached.data;
      }
      cache.delete(key);
      throw error;
    });

  cache.set(key, { ...(cached || {}), promise });
  if (cached && !force && age < STALE_TTL_MS) {
    promise.catch(() => {});
    return Promise.resolve(cached.data);
  }
  return promise;
}

export function getWalletAnalyticsSnapshot(walletAddress) {
  return walletAddress ? analyticsCache.get(walletAddress)?.data || null : null;
}

export function fetchWalletAnalytics(walletAddress, options = {}) {
  if (!walletAddress) return Promise.resolve(null);
  return readThroughFetch(
    analyticsCache,
    walletAddress,
    getFullApiUrl(`/api/wallet/${walletAddress}`),
    ANALYTICS_TTL_MS,
    options,
  );
}

export function getWalletPositionSnapshot(walletAddress, mint) {
  if (!walletAddress || !mint) return null;
  return positionCache.get(`${walletAddress}:${mint}`)?.data || null;
}

export function fetchWalletPosition(walletAddress, mint, options = {}) {
  if (!walletAddress || !mint) return Promise.resolve(null);
  const key = `${walletAddress}:${mint}`;
  return readThroughFetch(
    positionCache,
    key,
    getFullApiUrl(`/api/wallet/${walletAddress}/position/${mint}`),
    POSITION_TTL_MS,
    options,
  );
}

export function warmWalletProfiles(walletAddresses, { priority = false } = {}) {
  const addresses = [...new Set(walletAddresses.filter(Boolean))].slice(0, 20);
  const newAddresses = addresses.filter((address) => (
    !warmKeys.has(address) || (priority && !priorityWarmKeys.has(address))
  ));
  if (!newAddresses.length) return Promise.resolve();

  newAddresses.forEach((address) => warmKeys.add(address));
  if (priority) newAddresses.forEach((address) => priorityWarmKeys.add(address));
  return fetch(getFullApiUrl('/api/wallet/warm'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      wallets: newAddresses,
      includeTrades: true,
      includePositions: true,
      priority,
    }),
  })
    .then((response) => {
      if (!response.ok) throw new Error(`Wallet warm failed: HTTP ${response.status}`);
      return response;
    })
    .catch((error) => {
      newAddresses.forEach((address) => warmKeys.delete(address));
      if (priority) newAddresses.forEach((address) => priorityWarmKeys.delete(address));
      throw error;
    });
}
