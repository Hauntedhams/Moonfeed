// Keep the chosen host, its credential and its search rate together.
module.exports = function createReader(env) {
  const blipbird = env.X_FEED_BLIPBIRD_KEY?.trim();
  const key = blipbird || env.TWITTERAPI_IO_KEY;
  if (!key) return null;
  const host = blipbird ? 'api.blipbird.com' : 'api.twitterapi.io';
  const searchUrl = `https://${host}/twitter/tweet/advanced_search`;

  return async function searchPage(query, cursor) {
    const params = new URLSearchParams({ query, queryType: 'Latest' });
    if (cursor) params.set('cursor', cursor);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const res = await fetch(`${searchUrl}?${params}`, { headers: { 'X-API-Key': key }, redirect: 'error', signal: controller.signal });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        const error = new Error(`${host} ${res.status}: ${body.slice(0, 200)}`);
        error.status = res.status;
        throw error;
      }
      const json = await res.json();
      if (json?.status === 'error' || !Array.isArray(json?.tweets)) {
        throw new Error(`${host} returned an invalid search page`);
      }
      const count = json.tweets.length;
      const costUsd = blipbird ? count * 0.0003 : Math.max(1, count) * 0.00015;
      return { tweets: json.tweets, next: json.has_next_page ? json.next_cursor : null, costUsd };
    } finally {
      clearTimeout(timer);
    }
  };
};
