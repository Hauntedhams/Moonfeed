const WINDOW_MS = 6 * 60 * 60 * 1000;
const MAX_BONUS = 14;
const VERIFICATION_BONUS = { ca: 2.5, linked: 1.5, author: 0.75 };

const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

function engagementScore(metrics = {}) {
  const weighted = num(metrics.likes) + num(metrics.retweets) * 2 + num(metrics.replies) * 1.5;
  return Math.min(4, Math.log10(1 + weighted) * 0.9);
}

function recencyWeight(timestamp, now) {
  const age = Math.max(0, now - Number(timestamp || 0));
  if (age >= WINDOW_MS) return 0;
  return Math.pow(1 - age / WINDOW_MS, 1.35);
}

function buildLiveSignals(tweets, now) {
  const byMint = new Map();
  for (const tweet of tweets || []) {
    const weight = recencyWeight(tweet.createdAtMs, now);
    if (!weight || tweet.lowSignal) continue;
    const engagement = engagementScore(tweet.metrics);
    const velocity = engagement * weight;
    const tier = tweet.author?.tier === 1 ? 1.25 : 1;
    for (const coin of tweet.coins || []) {
      if (!coin?.mintAddress) continue;
      const signal = byMint.get(coin.mintAddress) || {
        score: 0,
        mentions: 0,
        handles: new Set(),
        categories: new Set(),
        verifications: 0,
        launches: 0,
        topics: [],
        latestTweetAt: 0,
      };
      const match = clamp(num(coin.matchScore) / 10, 0.2, 1.2);
      const verification = VERIFICATION_BONUS[coin.verification] || 0;
      signal.score += weight * tier * (1 + engagement * 0.45 + match + verification);
      signal.velocity = Math.max(signal.velocity || 0, velocity);
      signal.mentions += 1;
      if (tweet.author?.handle) signal.handles.add(tweet.author.handle.toLowerCase());
      if (tweet.author?.category) signal.categories.add(tweet.author.category);
      if (coin.verification) signal.verifications += 1;
      if (coin.source === 'launch') signal.launches += 1;
      signal.latestTweetAt = Math.max(signal.latestTweetAt, num(tweet.createdAtMs));
      signal.topics.push({
        value: coin.matchedTerm || tweet.signals?.cashtags?.[0] || tweet.author?.label || 'X activity',
        score: velocity + match + verification,
      });
      byMint.set(coin.mintAddress, signal);
    }
  }
  return byMint;
}

function applyTrendSignals(byMint, trends, updatedAt, now) {
  const ageWeight = updatedAt ? recencyWeight(updatedAt, now) : 0;
  if (!ageWeight) return byMint;
  for (const trend of trends || []) {
    const eventWeight = clamp(num(trend.momentum) / 100, 0, 1);
    for (const coin of trend.coins || []) {
      if (!coin?.mintAddress) continue;
      const signal = byMint.get(coin.mintAddress) || {
        score: 0,
        mentions: 0,
        handles: new Set(),
        categories: new Set(),
        verifications: 0,
        launches: 0,
        topics: [],
        latestTweetAt: 0,
      };
      const match = clamp(num(coin.matchScore) / 10, 0.2, 1);
      signal.score += 2.5 * ageWeight * eventWeight * (1 + match);
      signal.trendMomentum = Math.max(signal.trendMomentum || 0, num(trend.momentum));
      if (trend.category) signal.categories.add(trend.category);
      signal.topics.push({ value: trend.topic || trend.headline || 'Trending on X', score: eventWeight * 5 });
      signal.latestTweetAt = Math.max(signal.latestTweetAt, updatedAt || 0);
      byMint.set(coin.mintAddress, signal);
    }
  }
  return byMint;
}

function describeSignal(signal) {
  if (signal.launches > 0) return `${signal.mentions} X mention${signal.mentions === 1 ? '' : 's'} with linked launches`;
  if (signal.handles.size > 1) return `Mentioned by ${signal.handles.size} tracked X accounts`;
  if (signal.verifications > 0) return 'Verified contract or author link trending on X';
  if (signal.trendMomentum) return 'Matched a trending X topic';
  return 'Gaining X activity';
}

function buildSignals({ tweets = [], trends = [], trendsUpdatedAt = 0, now = Date.now() } = {}) {
  const raw = applyTrendSignals(buildLiveSignals(tweets, now), trends, trendsUpdatedAt, now);
  const output = new Map();
  for (const [mint, signal] of raw) {
    const independentBonus = Math.min(5, Math.max(0, signal.handles.size - 1) * 1.25);
    const categoryBonus = Math.min(2, Math.max(0, signal.categories.size - 1) * 0.5);
    const launchBonus = Math.min(2, signal.launches * 0.75);
    const score = clamp(signal.score + independentBonus + categoryBonus + launchBonus, 0, 34);
    if (score < 1.25) continue;
    const topic = signal.topics.sort((a, b) => b.score - a.score)[0]?.value || 'Trending on X';
    output.set(mint, {
      xMomentumScore: Math.round(score * 10) / 10,
      xRankingBonus: Math.round(Math.min(MAX_BONUS, score * 0.42) * 10) / 10,
      xMentionCount: signal.mentions,
      xIndependentAccounts: signal.handles.size,
      xCategories: [...signal.categories],
      xTopic: String(topic).slice(0, 80),
      xReason: describeSignal(signal),
      xLatestAt: signal.latestTweetAt || now,
    });
  }
  return output;
}

module.exports = { buildSignals, MAX_BONUS };
