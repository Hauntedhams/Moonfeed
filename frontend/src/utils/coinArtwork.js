const SOLANA_TRACKER_IMAGE_PROXY = 'https://image.solanatracker.io/proxy?url=';

const normalizeArtworkUrl = (url) => {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('ipfs://')) {
    return `https://ipfs.io/ipfs/${trimmed.slice('ipfs://'.length)}`;
  }
  return trimmed;
};

export const getProfileImage = (coin = {}) => coin.profileImage || coin.image || coin.logo
  || coin.icon || coin.imageUrl || coin.logoURI || coin.logoUrl || null;

export const getBannerImage = (coin = {}) => coin.banner || coin.bannerImage || coin.header
  || coin.headerImage || coin.bannerUrl || null;

export const getArtworkCandidates = (...urls) => {
  const url = urls.flat().map(normalizeArtworkUrl).find(Boolean);
  if (!url) return [];
  const candidates = [url];
  if (/^https?:\/\//i.test(url) && !url.startsWith(SOLANA_TRACKER_IMAGE_PROXY)) {
    candidates.push(`${SOLANA_TRACKER_IMAGE_PROXY}${encodeURIComponent(url)}`);
  }
  return candidates;
};

export const preloadCoinArtwork = (coin = {}) => {
  const urls = [
    getArtworkCandidates(getProfileImage(coin))[0],
    getArtworkCandidates(getBannerImage(coin))[0],
  ].filter(Boolean);
  urls.forEach((src) => {
    const image = new Image();
    image.decoding = 'async';
    image.src = src;
  });
};
