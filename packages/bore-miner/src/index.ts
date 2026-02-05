// Main exports for bore-miner package

export { BoreAL8Miner } from './miner.js';
export { al8, countLeadingZeros } from './al8.js';
export { BoreSmartWallet, getSmartWalletAddress } from './smartWallet.js';
export type { SmartWalletConfig, SmartWalletInfo } from './smartWallet.js';

export {
  EPOCH_SECONDS,
  REVEAL_GRACE_SECONDS,
  RING_SIZE,
  DEFAULT_RPC_URLS,
  DEFAULT_PAYMASTER_URL,
  PREFILTER_DIVISOR,
  AL8_K,
  AL8_N,
  AL8_N_MASK,
  AL8_M1,
  AL8_M2,
  BORE_AL8_ABI,
  DEFAULT_ADDRESSES,
} from './constants.js';

export type {
  MineResult,
  MiningRoute,
  MinerConfig,
  EpochState,
  MiningStats,
} from './types.js';
