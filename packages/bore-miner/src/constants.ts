// Epoch timing constants (timestamp-based epochs)
export const EPOCH_SECONDS = 60;
export const REVEAL_GRACE_SECONDS = 30; // 30 seconds
export const RING_SIZE = 7;

// Agent-first defaults (mainnet by default)
export const DEFAULT_RPC_URL = 'https://mainnet.base.org';
export const DEFAULT_RPC_URLS = {
  mainnet: 'https://mainnet.base.org',
  sepolia: 'https://sepolia.base.org',
} as const;

// Default paymaster proxy URL (can be overridden with CLI/env)
export const DEFAULT_PAYMASTER_URL = 'https://www.minebore.com/api/sponsor';

// Prefilter for miner-side optimization
// Only compute AL8 when prefilterHash % PREFILTER_DIVISOR == 0
export const PREFILTER_DIVISOR = 256n;

// AL8 parameters (must match contract)
export const AL8_K = 8;
export const AL8_N = 1 << 20;
export const AL8_N_MASK = AL8_N - 1;
export const AL8_M1 = '0x6175746f6c796b6f732d6c6974652d6d312d736565642d303030303030303030';
export const AL8_M2 = '0x6175746f6c796b6f732d6c6974652d6d322d736565642d303030303030303030';

// BoreAL8 contract ABI (timestamp-epoch version with sponsored mining)
export const BORE_AL8_ABI = [
  // Read functions
  'function currentEpoch() view returns (uint256)',
  'function genesisTime() view returns (uint256)',
  'function anchorId() view returns (bytes32)',
  'function target() view returns (uint256)',
  'function totalMined() view returns (uint256)',
  'function sponsorBeneficiary() view returns (address)',
  'function EPOCH_SECONDS() view returns (uint256)',
  'function REVEAL_GRACE_SECONDS() view returns (uint256)',
  'function PREFILTER_DIVISOR() view returns (uint256)',
  'function SPONSOR_CUT_BPS() view returns (uint256)',
  'function epochSolveCount(uint256 epoch) view returns (uint256)',
  'function epochMinted(uint256 epoch) view returns (uint256)',
  'function epochTarget(uint256 epoch) view returns (uint256)',
  'function epochDeadline(uint256 epoch) view returns (uint256)',
  'function epochCommitCount(uint256 epoch) view returns (uint256)',
  'function targetSolvesForEpoch(uint256 epoch) view returns (uint256)',
  'function minerStates(address miner) view returns (uint256 epoch, bytes32 commitment, bool revealed)',
  'function isSponsored(address miner) view returns (bool)',

  // Helper functions
  'function getEpochInfo(uint256 epoch) view returns (bytes32 challenge, uint256 epochTarget, uint256 startTime, uint256 deadline, uint256 solveCount, bool finalized)',
  'function challengeFor(uint256 epoch, uint256 anchorBlock) view returns (bytes32)',
  'function prefilterHash(bytes32 challenge, address miner, uint256 nonce) pure returns (bytes32)',
  'function prefilterPasses(bytes32 challenge, address miner, uint256 nonce) pure returns (bool)',
  'function computePoWHash(bytes32 challenge, address miner, uint256 nonce, uint256 y) pure returns (bytes32)',

  // Write functions - self-pay (no sponsor cut)
  'function commit(bytes32 commitment, uint256 anchorBlock)',
  'function reveal(uint256 epoch, uint256 nonce, bytes32 secret)',

  // Write functions - sponsored (10% cut to sponsorBeneficiary)
  'function sponsoredCommit(bytes32 commitment, uint256 anchorBlock)',
  'function sponsoredReveal(uint256 epoch, uint256 nonce, bytes32 secret)',

  // Events
  'event Commit(uint256 indexed epoch, address indexed miner, bytes32 commitment, uint256 anchorBlock)',
  'event SponsoredCommit(uint256 indexed epoch, address indexed miner, bytes32 commitment, uint256 anchorBlock, address sponsor)',
  'event Reveal(uint256 indexed epoch, address indexed miner, uint256 nonce, uint256 y, bytes32 proofHash, uint256 leadingZeros, uint256 reward)',
  'event SponsoredReveal(uint256 indexed epoch, address indexed miner, uint256 nonce, uint256 y, bytes32 proofHash, uint256 leadingZeros, uint256 minerReward, address sponsor, uint256 sponsorReward)',
  'event EpochFinalized(uint256 indexed epoch, uint256 solves, uint256 nextTarget)',
] as const;

// Default contract addresses
export const DEFAULT_ADDRESSES = {
  // Base Mainnet
  8453: {
    boreAL8: '0xc5219048adc3AD837F563005B3e8BB0cd921DB0B',
  },
  // Base Sepolia
  84532: {
    boreAL8: '0x27AeFB8de96b323c21288F14f08059fF224894f4',
  },
} as const;
