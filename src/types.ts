/**
 * Result of a successful mining operation
 */
export type MiningRoute = 'smart-wallet' | 'self-pay';

export interface MineResult {
  epoch: bigint;
  anchorBlock: bigint;
  nonce: bigint;
  y: bigint;
  proofHash: string;
  leadingZeros: number;
  secret: string;
  commitment: string;
  minerAddress: string;
  /** Whether this is a sponsored commit (10% cut to sponsorBeneficiary) */
  isSponsored: boolean;
}

/**
 * Configuration for the miner
 */
export interface MinerConfig {
  rpcUrl: string;
  privateKey: string;
  contractAddress: string;
  batchSize?: number;
  maxAttempts?: number;
  /** Skip prefilter (for testing) */
  skipPrefilter?: boolean;
  /** Emit full line-by-line logs (pipe-friendly) instead of live status updates */
  logEverything?: boolean;
  /** Warn when estimated self-pay runway drops below this many mined epochs */
  topupWarningMines?: number;
  /** Paymaster proxy URL for gasless mining (auto-fallback to self-pay if unavailable) */
  paymasterUrl?: string;
  /** Max fee per gas in gwei (for self-pay mode) */
  maxFeePerGas?: number;
  /** Max priority fee in gwei (for self-pay mode) */
  maxPriorityFee?: number;
  /** Smart wallet instance for gasless mining (optional) */
  smartWallet?: unknown;
  /** Path to log file for detailed logging (timestamps, all operations) */
  logFile?: string;
  /** Path to state file for persisting pending reveals (default: .bore-miner-state.json) */
  stateFile?: string;
  /** Custom difficulty (min leading zero bits required). Overrides contract target. */
  difficulty?: number;
  /** Gas limit for transactions (default: 200000) */
  gasLimit?: number;
  /** Auto-cancel stuck pending self-pay transactions (replacement underpriced, nonce conflicts) */
  autoCancelStuck?: boolean;
}

/**
 * Current epoch state from the contract (timestamp-based)
 */
export interface EpochState {
  epoch: bigint;
  challenge: string;
  target: bigint;
  startTime: bigint;
  deadline: bigint;
  solveCount: bigint;
  finalized: boolean;
  /** Current timestamp */
  now: bigint;
  /** Seconds remaining in commit phase (0 if commit closed) */
  commitSecondsRemaining: number;
  /** Seconds remaining until reveal deadline */
  revealSecondsRemaining: number;
  /** Whether we can commit in this epoch */
  canCommit: boolean;
  /** Whether we can reveal in this epoch */
  canReveal: boolean;
}

/**
 * Mining statistics
 */
export interface MiningStats {
  hashesChecked: number;
  prefilterPasses: number;
  al8Computations: number;
  powPasses: number;
  startTime: number;
  hashRate: number;
}
