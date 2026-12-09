// Tier table: prices, supply caps and the mint metadata. All mint inputs come from here.
const TIERS = {
  genesis: {
    priceUSD: 1499, cap: 20, label: '⚡ Genesis', badge: 'TIER 1 · GENESIS', title: 'Genesis Founder NFT',
    metadataUrl: 'https://gateway.irys.xyz/6VTb9VSyWbg4Az158udJivkLbAZoQe6KDtNF8zEoJ3Qz',
    imageUrl: 'https://gateway.irys.xyz/HzQmmCiM2iWsS94BuZhTuGwBMTzpaEaVnYC7rXe2fTod'
  },
  core: {
    priceUSD: 499, cap: 50, label: '🔵 Core', badge: 'TIER 2 · CORE', title: 'Core Builder NFT',
    metadataUrl: 'https://gateway.irys.xyz/F6cKmTzoDawkrorJT4jfngAYEDWQcvY7UkBCVf6YdRdg',
    imageUrl: 'https://gateway.irys.xyz/CydoH7RJLY6WoezqDQhQJ9Sq6h2Rs5Dibmz21sNHicn7'
  },
  supporter: {
    priceUSD: 149, cap: 100, label: '🟢 Supporter', badge: 'TIER 3 · EARLY', title: 'Early Supporters NFT',
    metadataUrl: 'https://gateway.irys.xyz/7qVgd4m7d9hWAsbyV6yyjZYCXAtFskuMkvN1zDWfXSJw',
    imageUrl: 'https://gateway.irys.xyz/HoYjMGJJNMp2rSu8Nvk54W8khzfa85ztWGyzDgH6t87M'
  }
};

const TIER_PRICES_USD = Object.fromEntries(Object.entries(TIERS).map(([k, v]) => [k, v.priceUSD]));
const MINT_LIMITS = Object.fromEntries(Object.entries(TIERS).map(([k, v]) => [k, v.cap]));

module.exports = { TIERS, TIER_PRICES_USD, MINT_LIMITS };
