import { ethers, Wallet, Contract, JsonRpcProvider, TransactionResponse, TransactionReceipt } from 'ethers';
import { al8, countLeadingZeros } from './al8.js';
import { BORE_AL8_ABI, EPOCH_SECONDS, PREFILTER_DIVISOR } from './constants.js';
import type { MinerConfig, MineResult, EpochState, MiningStats, MiningRoute } from './types.js';
import type { BoreSmartWallet } from './smartWallet.js';
import { MiningDashboard, type DashboardState, type MiningPhase } from './dashboard.js';
import * as fs from 'fs';

/**
 * BoreAL8 Mining Client (Timestamp-Epoch Version)
 *
 * Handles the full mining flow with prefilter optimization:
 * 1. Wait for commit window (first 60s of epoch)
 * 2. Search for valid nonces using PREFILTER
 * 3. Submit commitment during commit phase
 * 4. Wait for reveal window (60s - 360s from epoch start)
 * 5. Submit reveal (mints tokens immediately)
 *
 * Supports gasless mining via smart wallet + paymaster, with
 * automatic retry backoff and self-pay fallback for later epochs.
 */
interface ResolvedConfig {
  rpcUrl: string;
  privateKey: string;
  contractAddress: string;
  batchSize: number;
  maxAttempts: number;
  skipPrefilter: boolean;
  logEverything: boolean;
  topupWarningMines: number;
  paymasterUrl?: string;
  maxFeePerGas?: number;
  maxPriorityFee?: number;
  smartWallet?: BoreSmartWallet;
  logFile?: string;
  stateFile?: string;
  difficulty?: number;
  gasLimit?: number;
  autoCancelStuck?: boolean;
}

/**
 * Persisted state for recovering from restarts mid-commit-reveal cycle
 */
interface PendingReveal {
  epoch: string;
  anchorBlock: string;
  nonce: string;
  y: string;
  proofHash: string;
  leadingZeros: number;
  secret: string;
  commitment: string;
  minerAddress: string;
  challenge: string;
  route: MiningRoute;
  committedAt: number;
  isSponsored: boolean;
}

interface SessionStats {
  epochsAttempted: number;
  epochsMined: number;
  commitsConfirmed: number;
  revealsConfirmed: number;
  rewardsWei: bigint;
}

interface SelfPayBudget {
  balanceWei: bigint;
  feePerGasWei: bigint;
  costPerCommitWei: bigint;
  costPerRevealWei: bigint;
  costPerMineWei: bigint;
  minesRemaining: number;
  warning: boolean;
}

interface PaymasterHealth {
  healthy: boolean;
  statusText: string;
  remainingText?: string;
}

/**
 * Retry configuration for RPC calls
 */
interface RetryConfig {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  shouldRetry?: (error: unknown) => boolean;
}

const DEFAULT_RETRY_CONFIG: RetryConfig = {
  maxRetries: 5,
  baseDelayMs: 1000,
  maxDelayMs: 30000,
};

// Aggressive retry config for time-critical operations (reveal window = 30s)
const CRITICAL_RETRY_CONFIG: RetryConfig = {
  maxRetries: 15,
  baseDelayMs: 500,
  maxDelayMs: 2000,
};

/**
 * Check if an error is retryable (rate limit, network, or transient RPC error)
 */
function isRetryableError(error: unknown): boolean {
  if (!error) return false;

  const errorStr = String(error).toLowerCase();
  const errorCode = (error as { code?: string | number })?.code;

  // Rate limit indicators
  if (errorStr.includes('rate limit') || errorStr.includes('too many requests')) return true;
  if (errorCode === 429 || errorCode === '429') return true;

  // Network/timeout errors
  if (errorStr.includes('timeout') || errorStr.includes('etimedout')) return true;
  if (errorStr.includes('econnreset') || errorStr.includes('econnrefused')) return true;
  if (errorStr.includes('socket hang up') || errorStr.includes('network')) return true;

  // RPC errors that may be transient
  if (errorStr.includes('missing revert data')) return true; // Common RPC failure mode
  if (errorStr.includes('data=null') || errorStr.includes('data":null')) return true;
  if (errorStr.includes('server error') || errorStr.includes('bad gateway')) return true;
  if (errorStr.includes('service unavailable') || errorStr.includes('internal error')) return true;
  if (errorStr.includes('execution reverted') && !errorStr.includes('reason=')) return true; // Revert without reason = RPC issue
  if (errorCode === 'CALL_EXCEPTION') return true; // Any CALL_EXCEPTION during reads is likely RPC issue
  if (errorCode === 'SERVER_ERROR' || errorCode === 'NETWORK_ERROR') return true;
  if (errorCode === 'TIMEOUT' || errorCode === 'UNKNOWN_ERROR') return true;

  return false;
}

/**
 * Sleep for a given number of milliseconds
 */
function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Retry an async function with exponential backoff
 */
async function retryAsync<T>(
  fn: () => Promise<T>,
  config: Partial<RetryConfig> = {},
  onRetry?: (attempt: number, error: unknown, delayMs: number) => void
): Promise<T> {
  const { maxRetries, baseDelayMs, maxDelayMs, shouldRetry } = { ...DEFAULT_RETRY_CONFIG, ...config };

  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;

      const retryable = shouldRetry ? shouldRetry(error) : isRetryableError(error);
      if (!retryable || attempt === maxRetries) {
        throw error;
      }

      // Exponential backoff with jitter
      const exponentialDelay = baseDelayMs * Math.pow(2, attempt);
      const jitter = Math.random() * 0.3 * exponentialDelay;
      const delayMs = Math.min(exponentialDelay + jitter, maxDelayMs);

      if (onRetry) {
        onRetry(attempt + 1, error, delayMs);
      }

      await sleep(delayMs);
    }
  }

  throw lastError;
}

export class BoreAL8Miner {
  private static readonly COMMIT_GAS_UNITS = 70_000n;
  private static readonly REVEAL_GAS_UNITS = 105_000n;
  private static readonly GAS_BUFFER_BPS = 11_000n;
  private static readonly BPS_DENOM = 10_000n;
  private static readonly RPC_RETRY_CONFIG: RetryConfig = {
    maxRetries: 5,
    baseDelayMs: 1000,
    maxDelayMs: 30000,
  };
  private static readonly CRITICAL_RPC_RETRY_CONFIG: RetryConfig = CRITICAL_RETRY_CONFIG;

  private provider: JsonRpcProvider;
  private wallet: Wallet;
  private contract: Contract;
  private config: ResolvedConfig;
  private stats: MiningStats;
  private session: SessionStats;

  private smartWalletEnabled: boolean;
  private smartWalletRetryAfterMs: number;
  private paymasterHealthCache: { checkedAtMs: number; healthy: boolean } | null;
  private lastLoggedRoute: MiningRoute | null;
  private liveStatusEnabled: boolean;
  private liveStatusShown: boolean;
  private lastProgressLogMs: number;
  private lastTopupWarningAtMs: number;
  private selfPayBudgetCache: { checkedAtMs: number; budget: SelfPayBudget } | null;
  private paymasterHealth: PaymasterHealth | null;
  private logFileStream: fs.WriteStream | null;
  private dashboard: MiningDashboard;
  private lastSelfPayTx: { nonce: number; hash: string; sentAtMs: number; method: string } | null;
  private lastCancelAttemptAtMs: number;

  constructor(config: MinerConfig) {
    this.config = {
      batchSize: config.batchSize ?? 10000,
      maxAttempts: config.maxAttempts ?? 10_000_000,
      skipPrefilter: config.skipPrefilter ?? false,
      logEverything: config.logEverything ?? false,
      topupWarningMines: config.topupWarningMines ?? 100,
      rpcUrl: config.rpcUrl,
      privateKey: config.privateKey,
      contractAddress: config.contractAddress,
      paymasterUrl: config.paymasterUrl,
      maxFeePerGas: config.maxFeePerGas,
      maxPriorityFee: config.maxPriorityFee,
      smartWallet: config.smartWallet as BoreSmartWallet | undefined,
      logFile: config.logFile,
      stateFile: config.stateFile ?? '.bore-miner-state.json',
      difficulty: config.difficulty,
      gasLimit: config.gasLimit,
      autoCancelStuck: config.autoCancelStuck,
    };

    this.provider = new JsonRpcProvider(this.config.rpcUrl);
    this.wallet = new Wallet(this.config.privateKey, this.provider);
    this.contract = new Contract(this.config.contractAddress, BORE_AL8_ABI, this.wallet);

    this.stats = this.resetStats();
    this.session = {
      epochsAttempted: 0,
      epochsMined: 0,
      commitsConfirmed: 0,
      revealsConfirmed: 0,
      rewardsWei: 0n,
    };

    this.smartWalletEnabled = !!this.config.smartWallet;
    this.smartWalletRetryAfterMs = 0;
    this.paymasterHealthCache = null;
    this.lastLoggedRoute = null;
    this.liveStatusEnabled = process.stdout.isTTY && !this.config.logEverything;
    this.liveStatusShown = false;
    this.lastProgressLogMs = 0;
    this.lastTopupWarningAtMs = 0;
    this.selfPayBudgetCache = null;
    this.paymasterHealth = null;
    this.lastSelfPayTx = null;
    this.lastCancelAttemptAtMs = 0;

    // Initialize dashboard and log file
    this.dashboard = new MiningDashboard(!this.config.logEverything);
    this.logFileStream = this.config.logFile
      ? fs.createWriteStream(this.config.logFile, { flags: 'a' })
      : null;
  }

  /**
   * Execute an RPC call with retry logic for rate limits and transient errors.
   */
  private async rpcCall<T>(fn: () => Promise<T>, context?: string): Promise<T> {
    return retryAsync(
      fn,
      BoreAL8Miner.RPC_RETRY_CONFIG,
      (attempt, error, delayMs) => {
        const ctx = context ? ` (${context})` : '';
        this.logWarn(`RPC call failed${ctx}, retry ${attempt}/${BoreAL8Miner.RPC_RETRY_CONFIG.maxRetries} in ${Math.round(delayMs / 1000)}s: ${String(error).slice(0, 100)}`);
      }
    );
  }

  /**
   * Execute an RPC call with aggressive retry logic for time-critical operations (reveal window).
   * Uses 15 retries with 500ms base delay, max 2s delay - fits within 30s reveal window.
   */
  private async criticalRpcCall<T>(fn: () => Promise<T>, context?: string): Promise<T> {
    return retryAsync(
      fn,
      BoreAL8Miner.CRITICAL_RPC_RETRY_CONFIG,
      (attempt, error, delayMs) => {
        const ctx = context ? ` (${context})` : '';
        this.logWarn(`CRITICAL RPC call failed${ctx}, retry ${attempt}/${BoreAL8Miner.CRITICAL_RPC_RETRY_CONFIG.maxRetries} in ${delayMs}ms: ${String(error).slice(0, 100)}`);
      }
    );
  }

  /**
   * Initialize the dashboard with wallet info.
   */
  initDashboard(ownerAddress: string, smartWalletAddress?: string): void {
    this.dashboard.start();
    this.dashboard.update({
      ownerAddress,
      smartWalletAddress,
      mode: this.smartWalletEnabled ? 'gasless' : 'self-pay',
      network: this.config.rpcUrl.includes('mainnet') ? 'mainnet' : 'sepolia',
      phase: 'initializing',
    });
  }

  private resetStats(): MiningStats {
    return {
      hashesChecked: 0,
      prefilterPasses: 0,
      al8Computations: 0,
      powPasses: 0,
      startTime: Date.now(),
      hashRate: 0,
    };
  }

  /**
   * Save pending reveal state to disk (survives restarts)
   */
  private savePendingReveal(result: MineResult, challenge: string, route: MiningRoute): void {
    if (!this.config.stateFile) return;
    const state: PendingReveal = {
      epoch: result.epoch.toString(),
      anchorBlock: result.anchorBlock.toString(),
      nonce: result.nonce.toString(),
      y: result.y.toString(),
      proofHash: result.proofHash,
      leadingZeros: result.leadingZeros,
      secret: result.secret,
      commitment: result.commitment,
      minerAddress: result.minerAddress,
      challenge,
      route,
      committedAt: Date.now(),
      isSponsored: result.isSponsored,
    };
    try {
      fs.writeFileSync(this.config.stateFile, JSON.stringify(state, null, 2));
      this.logInfo(`Saved pending reveal state to ${this.config.stateFile}`);
    } catch (e) {
      this.logWarn(`Failed to save state file: ${e}`);
    }
  }

  /**
   * Load pending reveal state from disk (if exists)
   */
  private loadPendingReveal(): PendingReveal | null {
    if (!this.config.stateFile) return null;
    try {
      if (!fs.existsSync(this.config.stateFile)) return null;
      const data = fs.readFileSync(this.config.stateFile, 'utf-8');
      return JSON.parse(data) as PendingReveal;
    } catch {
      return null;
    }
  }

  /**
   * Clear pending reveal state (after successful reveal)
   */
  private clearPendingReveal(): void {
    if (!this.config.stateFile) return;
    try {
      if (fs.existsSync(this.config.stateFile)) {
        fs.unlinkSync(this.config.stateFile);
        this.logInfo(`Cleared pending reveal state`);
      }
    } catch (e) {
      this.logWarn(`Failed to clear state file: ${e}`);
    }
  }

  /**
   * Recover and complete a pending reveal from a previous session
   */
  private async recoverPendingReveal(): Promise<MineResult | null> {
    const pending = this.loadPendingReveal();
    if (!pending) return null;

    this.logWarn(`Found pending reveal from previous session for epoch ${pending.epoch}`);

    // Check if this reveal is still valid on-chain
    const minerAddress = pending.minerAddress;
    const [storedEpoch, commitment, revealed] = await this.rpcCall(
      () => this.contract.minerStates(minerAddress),
      'minerStates'
    );

    if (revealed || commitment === ethers.ZeroHash) {
      this.logInfo('Previous commitment already revealed or expired, clearing state');
      this.clearPendingReveal();
      return null;
    }

    if (storedEpoch.toString() !== pending.epoch) {
      this.logWarn(`On-chain epoch ${storedEpoch} doesn't match saved epoch ${pending.epoch}, clearing state`);
      this.clearPendingReveal();
      return null;
    }

    // Check if deadline has passed
    const deadline = await this.rpcCall(
      () => this.contract.epochDeadline(storedEpoch),
      'epochDeadline'
    );
    const now = this.nowUnix();
    if (now > deadline) {
      this.logWarn('Reveal deadline has passed, clearing state');
      this.clearPendingReveal();
      return null;
    }

    this.logInfo(`Recovering reveal for epoch ${pending.epoch} (${Number(deadline - now)}s until deadline)`);

    // Reconstruct MineResult
    const result: MineResult = {
      epoch: BigInt(pending.epoch),
      anchorBlock: BigInt(pending.anchorBlock),
      nonce: BigInt(pending.nonce),
      y: BigInt(pending.y),
      proofHash: pending.proofHash,
      leadingZeros: pending.leadingZeros,
      secret: pending.secret,
      commitment: pending.commitment,
      minerAddress: pending.minerAddress,
      isSponsored: pending.isSponsored ?? false,
    };

    // Check anchor block is still valid (use critical retries since we're near reveal time)
    const currentBlock = await this.criticalRpcCall(
      () => this.provider.getBlockNumber(),
      'getBlockNumber'
    );
    if (currentBlock - Number(result.anchorBlock) > 256) {
      this.logError('Anchor blockhash expired (>256 blocks). Cannot reveal.');
      this.clearPendingReveal();
      return null;
    }

    // Wait for reveal window if needed
    await this.waitForRevealWindow(result.epoch, pending.route);

    // Verify challenge matches (use critical retries since we're in reveal window)
    const onChainChallenge = await this.criticalRpcCall(
      () => this.contract.challengeFor(result.epoch, result.anchorBlock),
      'challengeFor'
    );
    if (onChainChallenge !== pending.challenge) {
      this.logError('Challenge mismatch. Cannot reveal.');
      this.clearPendingReveal();
      return null;
    }

    // Execute reveal
    try {
      const revealTx = await this.reveal(result, pending.route);
      const receipt = await revealTx.wait();
      this.session.revealsConfirmed++;

      const rewardWei = this.extractRevealReward(receipt);
      this.session.rewardsWei += rewardWei;
      this.session.epochsMined++;

      this.clearPendingReveal();
      this.logSuccess(`Recovered reveal for epoch ${result.epoch}! Reward: ${ethers.formatEther(rewardWei)} BORE`);

      return result;
    } catch (error) {
      const errorMsg = (error as Error).message || JSON.stringify(error) || 'Unknown error';
      this.logWarn(`Recovery reveal failed: ${errorMsg}`);

      // Clear local state
      this.clearPendingReveal();

      // IMPORTANT: The on-chain commit may still exist and block new commits.
      // Wait for its deadline before continuing to avoid "stuck commit" loop.
      try {
        const [storedEpoch, commitment, revealed] = await this.rpcCall(
          () => this.contract.minerStates(result.minerAddress),
          'minerStates'
        );
        if (commitment !== ethers.ZeroHash && !revealed) {
          const deadline = await this.rpcCall(
            () => this.contract.epochDeadline(storedEpoch),
            'epochDeadline'
          );
          const now = this.nowUnix();
          if (now < deadline) {
            const waitTime = Number(deadline - now) + 5; // +5s buffer
            this.logWarn(`On-chain commit still exists, waiting ${waitTime}s for deadline...`);

            // Wait with countdown
            let lastLogTime = 0;
            while (this.nowUnix() < deadline + 5n) {
              const remaining = Number(deadline - this.nowUnix());
              if (remaining <= 0) break;

              this.updateDashboard({
                phase: 'waiting_reveal',
                warning: `Failed reveal, waiting ${remaining}s for deadline...`,
              });

              const nowMs = Date.now();
              if (nowMs - lastLogTime >= 30000) {
                this.logInfo(`Waiting for commit deadline: ${remaining}s remaining...`);
                lastLogTime = nowMs;
              }

              await this.sleep(1000);
            }
            this.logInfo('Commit deadline passed, continuing with fresh mining...');
          }
        }
      } catch (checkError) {
        this.logWarn(`Failed to check on-chain state: ${checkError}`);
      }

      return null;
    }
  }

  private writeToLog(level: 'INFO' | 'WARN' | 'ERROR', message: string): void {
    if (!this.logFileStream) return;
    const timestamp = new Date().toISOString();
    this.logFileStream.write(`[${timestamp}] [${level}] ${message}\n`);
  }

  private updateDashboard(partial: Partial<{
    phase: MiningPhase;
    epoch: bigint;
    commitSecondsRemaining: number;
    revealSecondsRemaining: number;
    revealOpensIn: number;
    hashesChecked: number;
    hashRate: number;
    commitDone: boolean;
    revealDone: boolean;
    error: string;
    warning: string;
    ethBalance: bigint;
  }>): void {
    const update: Record<string, unknown> = { ...partial };

    // Always include session stats
    update.epochsAttempted = this.session.epochsAttempted;
    update.epochsMined = this.session.epochsMined;
    update.sessionBoreMined = this.session.rewardsWei;
    update.maxAttempts = this.config.maxAttempts;

    // Include budget info
    if (this.selfPayBudgetCache) {
      update.selfPayRunway = this.selfPayBudgetCache.budget.minesRemaining;
      update.ethBalance = this.selfPayBudgetCache.budget.balanceWei;
    }

    // Include paymaster health
    if (this.paymasterHealth) {
      update.paymasterHealthy = this.paymasterHealth.healthy;
    }

    // Include mode
    update.mode = this.smartWalletEnabled ? 'gasless' : 'self-pay';

    this.dashboard.update(update as Partial<DashboardState>);
  }

  private logInfo(...args: unknown[]): void {
    const message = args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ');
    this.writeToLog('INFO', message);

    if (this.config.logEverything) {
      this.dashboard.log(`[INFO] ${message}`);
    }
  }

  private logWarn(...args: unknown[]): void {
    const message = args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ');
    this.writeToLog('WARN', message);

    if (this.config.logEverything) {
      this.dashboard.log(`[WARN] ${message}`);
    } else {
      // Show warning in dashboard
      this.updateDashboard({ warning: message });
    }
  }

  private logError(...args: unknown[]): void {
    const message = args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ');
    this.writeToLog('ERROR', message);

    if (this.config.logEverything) {
      this.dashboard.log(`[ERROR] ${message}`);
    } else {
      this.updateDashboard({ error: message });
    }
  }

  private logSuccess(message: string): void {
    this.writeToLog('INFO', message);

    if (this.config.logEverything) {
      this.dashboard.log(`[SUCCESS] ${message}`);
    }
  }

  private nowUnix(): bigint {
    return BigInt(Math.floor(Date.now() / 1000));
  }

  private gasWithBuffer(rawGas: bigint): bigint {
    return (rawGas * BoreAL8Miner.GAS_BUFFER_BPS) / BoreAL8Miner.BPS_DENOM;
  }

  private async getEffectiveFeePerGasWei(): Promise<bigint> {
    if (this.config.maxFeePerGas && this.config.maxFeePerGas > 0) {
      return ethers.parseUnits(this.config.maxFeePerGas.toString(), 'gwei');
    }

    const feeData = await this.rpcCall(
      () => this.provider.getFeeData(),
      'getFeeData'
    );
    // Use gasPrice (actual) rather than maxFeePerGas (ceiling) for more accurate runway calc
    // On L2s like Base, maxFeePerGas can be 10-100x higher than actual cost
    const feePerGasWei = feeData.gasPrice ?? feeData.maxFeePerGas ?? ethers.parseUnits('0.01', 'gwei');
    return feePerGasWei > 0n ? feePerGasWei : ethers.parseUnits('0.01', 'gwei');
  }

  private async getSelfPayBudget(force: boolean = false): Promise<SelfPayBudget> {
    const now = Date.now();
    if (!force && this.selfPayBudgetCache && now - this.selfPayBudgetCache.checkedAtMs < 10_000) {
      return this.selfPayBudgetCache.budget;
    }

    const [balanceWei, feePerGasWei] = await Promise.all([
      this.rpcCall(() => this.provider.getBalance(this.wallet.address), 'getBalance'),
      this.getEffectiveFeePerGasWei(),
    ]);

    const commitGas = this.gasWithBuffer(BoreAL8Miner.COMMIT_GAS_UNITS);
    const revealGas = this.gasWithBuffer(BoreAL8Miner.REVEAL_GAS_UNITS);
    const mineGas = commitGas + revealGas;

    const costPerCommitWei = commitGas * feePerGasWei;
    const costPerRevealWei = revealGas * feePerGasWei;
    const costPerMineWei = mineGas * feePerGasWei;
    const minesRemaining = costPerMineWei > 0n ? Number(balanceWei / costPerMineWei) : 0;

    const budget: SelfPayBudget = {
      balanceWei,
      feePerGasWei,
      costPerCommitWei,
      costPerRevealWei,
      costPerMineWei,
      minesRemaining,
      warning: minesRemaining <= this.config.topupWarningMines,
    };

    this.selfPayBudgetCache = { checkedAtMs: now, budget };
    return budget;
  }

  private maybeWarnTopUp(budget: SelfPayBudget): void {
    if (!budget.warning) return;

    const now = Date.now();
    if (now - this.lastTopupWarningAtMs < 30_000) return;
    this.lastTopupWarningAtMs = now;

    const targetMines = this.config.topupWarningMines;
    const targetWei = budget.costPerMineWei * BigInt(targetMines);
    const deficitWei = targetWei > budget.balanceWei ? targetWei - budget.balanceWei : 0n;

    this.logWarn(
      `Top-up warning: self-pay runway is about ${budget.minesRemaining} mined epochs (threshold ${targetMines}).` +
      ` Add about ${ethers.formatEther(deficitWei)} ETH to reach ${targetMines} mined epochs of runway.`
    );
  }

  private parsePaymasterRemaining(payload: unknown): string | undefined {
    if (!payload || typeof payload !== 'object') return undefined;
    const record = payload as Record<string, unknown>;
    const keys = [
      'remaining',
      'remainingMines',
      'remaining_mines',
      'remainingCredits',
      'credits_remaining',
      'creditsRemaining',
      'budgetRemaining',
      'budget_remaining',
      'balance',
      'balanceEth',
      'sponsorBalance',
      'fundsRemaining',
      'funds_remaining',
    ];

    for (const key of keys) {
      const value = record[key];
      if (typeof value === 'number' || typeof value === 'bigint') {
        return `${value.toString()}`;
      }
      if (typeof value === 'string' && value.trim().length > 0) {
        return value.trim();
      }
    }

    return undefined;
  }

  private paymasterHealthUrl(paymasterUrl: string): string {
    if (paymasterUrl.endsWith('/api/sponsor')) {
      return paymasterUrl.replace('/api/sponsor', '/api/health');
    }
    return paymasterUrl;
  }

  private isPaymasterFailure(message: string): boolean {
    const m = message.toLowerCase();
    return (
      m.includes('paymaster') ||
      m.includes('bundler') ||
      m.includes('sponsor') ||
      m.includes('insufficient') ||
      m.includes('out of funds') ||
      m.includes('rate limit') ||
      m.includes('429') ||
      m.includes('timeout') ||
      m.includes('unavailable')
    );
  }

  private isInsufficientFundsError(error: unknown): boolean {
    const message = ((error as Error)?.message || String(error)).toLowerCase();
    return (
      message.includes('insufficient funds') ||
      message.includes('insufficientfunds') ||
      message.includes('insufficient_self_pay_funds') ||
      message.includes('intrinsic gas too low') ||
      message.includes('funds for gas') ||
      message.includes('not enough funds')
    );
  }

  private isReplacementUnderpriced(message: string): boolean {
    const m = message.toLowerCase();
    return (
      m.includes('replacement transaction underpriced') ||
      m.includes('replacement fee too low') ||
      m.includes('underpriced')
    );
  }

  private async maybeCancelStuckTx(
    reason: string,
    maxFeeWei: bigint,
    priorityWei: bigint
  ): Promise<void> {
    if (!this.config.autoCancelStuck) return;

    const now = Date.now();
    if (now - this.lastCancelAttemptAtMs < 30_000) return;
    this.lastCancelAttemptAtMs = now;

    let nonce: number | null = null;
    if (this.lastSelfPayTx && now - this.lastSelfPayTx.sentAtMs >= 20_000) {
      nonce = this.lastSelfPayTx.nonce;
    }

    if (nonce === null) {
      try {
        const [latest, pending] = await Promise.all([
          this.provider.getTransactionCount(this.wallet.address, 'latest'),
          this.provider.getTransactionCount(this.wallet.address, 'pending'),
        ]);
        if (pending <= latest) return;
        nonce = latest;
      } catch (error) {
        this.logWarn(`Auto-cancel skipped (nonce lookup failed): ${String(error).slice(0, 120)}`);
        return;
      }
    }

    const minMaxFeeWei = ethers.parseUnits('0.01', 'gwei');
    const minPriorityWei = ethers.parseUnits('0.001', 'gwei');
    let cancelMaxFeeWei = maxFeeWei * 2n;
    let cancelPriorityWei = priorityWei * 2n;
    if (cancelMaxFeeWei < minMaxFeeWei) cancelMaxFeeWei = minMaxFeeWei;
    if (cancelPriorityWei < minPriorityWei) cancelPriorityWei = minPriorityWei;
    if (cancelPriorityWei > cancelMaxFeeWei) cancelMaxFeeWei = cancelPriorityWei;

    this.logWarn(`Auto-cancel pending tx nonce ${nonce} (${reason})...`);
    try {
      const cancelTx = await this.wallet.sendTransaction({
        to: this.wallet.address,
        value: 0n,
        nonce,
        maxFeePerGas: cancelMaxFeeWei,
        maxPriorityFeePerGas: cancelPriorityWei,
        gasLimit: 21_000n,
      });
      this.logWarn(`Cancel tx sent: ${cancelTx.hash}`);
      if (this.lastSelfPayTx && this.lastSelfPayTx.nonce === nonce) {
        this.lastSelfPayTx = null;
      }
    } catch (error) {
      this.logWarn(`Auto-cancel failed: ${String(error).slice(0, 150)}`);
    }
  }

  private markSmartWalletBackoff(reason: string): void {
    this.smartWalletEnabled = false;
    this.smartWalletRetryAfterMs = Date.now() + 2 * 60 * 1000;
    this.logWarn(`Smart wallet temporarily disabled: ${reason}`);
    this.logWarn('Will retry gasless mode in about 2 minutes.');
  }

  private async checkPaymasterHealth(force: boolean = false): Promise<boolean> {
    if (!this.config.paymasterUrl) return false;

    const now = Date.now();
    if (!force && this.paymasterHealthCache && now - this.paymasterHealthCache.checkedAtMs < 15_000) {
      return this.paymasterHealthCache.healthy;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);

    let healthy = false;
    let statusText = 'down';
    let remainingText: string | undefined;

    try {
      // First try REST health endpoint (for our proxy)
      const healthUrl = this.paymasterHealthUrl(this.config.paymasterUrl);
      if (healthUrl !== this.config.paymasterUrl) {
        const response = await fetch(healthUrl, { method: 'GET', signal: controller.signal });
        healthy = response.ok;
        statusText = healthy ? 'ok' : `http_${response.status}`;
        if (healthy) {
          const raw = await response.text();
          try {
            const payload = JSON.parse(raw) as unknown;
            remainingText = this.parsePaymasterRemaining(payload);
          } catch {
            remainingText = undefined;
          }
        }
      }

      // If REST failed or not available, try JSON-RPC (for Coinbase/Pimlico)
      if (!healthy) {
        const rpcResponse = await fetch(this.config.paymasterUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'pm_getPaymasterStubData',
            params: [{
              sender: '0x0000000000000000000000000000000000000001',
              nonce: '0x0',
              initCode: '0x',
              callData: '0x',
              callGasLimit: '0x0',
              verificationGasLimit: '0x0',
              preVerificationGas: '0x0',
              maxFeePerGas: '0x0',
              maxPriorityFeePerGas: '0x0',
            }, '0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789', '84532'],
          }),
          signal: controller.signal,
        });

        // If we get a response (even an error), the paymaster is reachable
        if (rpcResponse.ok) {
          const rpcData = await rpcResponse.json() as { result?: unknown; error?: unknown };
          // Any response means paymaster is up; error just means the stub request was rejected
          healthy = true;
          statusText = rpcData.error ? 'ready' : 'ok';
        } else {
          statusText = `http_${rpcResponse.status}`;
        }
      }
    } catch {
      healthy = false;
      statusText = 'unreachable';
      remainingText = undefined;
    } finally {
      clearTimeout(timeout);
    }

    this.paymasterHealthCache = {
      checkedAtMs: now,
      healthy,
    };
    this.paymasterHealth = {
      healthy,
      statusText,
      remainingText,
    };

    return healthy;
  }

  private async selectRouteForEpoch(): Promise<MiningRoute> {
    if (!this.config.smartWallet) {
      return 'self-pay';
    }

    const now = Date.now();
    if (!this.smartWalletEnabled && now < this.smartWalletRetryAfterMs) {
      return 'self-pay';
    }

    const paymasterHealthy = await this.checkPaymasterHealth();
    if (paymasterHealthy) {
      this.smartWalletEnabled = true;
      return 'smart-wallet';
    }

    this.markSmartWalletBackoff('paymaster health check failed');
    return 'self-pay';
  }

  private getMinerAddress(route: MiningRoute): string {
    if (route === 'smart-wallet' && this.config.smartWallet) {
      return this.config.smartWallet.getAddress();
    }
    return this.wallet.address;
  }

  private async waitForSelfPayFunds(
    context: string,
    requiredAction: 'commit' | 'reveal' | 'mine',
    deadlineUnix?: bigint
  ): Promise<boolean> {
    const startedAt = Date.now();
    let lastLoggedAt = 0;

    while (true) {
      const budget = await this.getSelfPayBudget(true);
      this.maybeWarnTopUp(budget);
      const requiredWei =
        requiredAction === 'commit'
          ? budget.costPerCommitWei
          : requiredAction === 'reveal'
            ? budget.costPerRevealWei
            : budget.costPerMineWei;

      if (budget.balanceWei >= requiredWei) {
        const waitedSec = Math.floor((Date.now() - startedAt) / 1000);
        this.logInfo(
          `Self-pay balance ready (${ethers.formatEther(budget.balanceWei)} ETH, waited ${waitedSec}s). Resuming ${context}.`
        );
        return true;
      }

      // Update dashboard with waiting_funds state
      this.updateDashboard({
        phase: 'waiting_funds',
        warning: `Need ${ethers.formatEther(requiredWei)} ETH at ${this.wallet.address.slice(0, 10)}...`,
      });

      if (this.config.logEverything) {
        const nowMs = Date.now();
        if (nowMs - lastLoggedAt >= 10_000) {
          const detail = `balance=${ethers.formatEther(budget.balanceWei)} ETH, need>=${ethers.formatEther(requiredWei)} ETH`;
          this.logWarn(`Waiting for self-pay top-up for ${context}: ${detail}`);
          lastLoggedAt = nowMs;
        }
      }

      if (deadlineUnix && this.nowUnix() >= deadlineUnix) {
        this.logWarn(`Funding timeout: ${context} window closed before top-up.`);
        return false;
      }

      await this.sleep(5000);
    }
  }

  /**
   * Send a transaction with smart wallet (gasless) or EOA (self-pay).
   */
  private async sendTransaction(
    method: string,
    args: unknown[],
    description: string,
    route: MiningRoute
  ): Promise<TransactionResponse> {
    if (route === 'smart-wallet') {
      if (!this.config.smartWallet) {
        throw new Error('Smart wallet route selected but smart wallet is not configured');
      }

      this.logInfo(`${description} via smart wallet (gasless)...`);
      try {
        const txHash = await this.config.smartWallet.sendTransaction(method, args);
        this.logInfo(`${description} tx: ${txHash}`);
        const receipt = await this.config.smartWallet.waitForTransaction(txHash);

        return {
          hash: txHash,
          wait: async () => receipt,
        } as unknown as TransactionResponse;
      } catch (error) {
        const message = (error as Error).message || String(error);
        this.logError(`Smart wallet transaction failed: ${message}`);
        if (this.isPaymasterFailure(message)) {
          this.markSmartWalletBackoff(message);
        }
        throw error;
      }
    }

    this.logInfo(`${description} via self-pay...`);

    const maxRetries = 3;
    let lastError: unknown;

    const minMaxFeeWei = ethers.parseUnits('0.01', 'gwei');
    const minPriorityWei = ethers.parseUnits('0.001', 'gwei');
    let baseMaxFeeWei = this.config.maxFeePerGas && this.config.maxFeePerGas > 0
      ? ethers.parseUnits(this.config.maxFeePerGas.toString(), 'gwei')
      : 0n;
    let basePriorityWei = this.config.maxPriorityFee && this.config.maxPriorityFee > 0
      ? ethers.parseUnits(this.config.maxPriorityFee.toString(), 'gwei')
      : 0n;

    if (baseMaxFeeWei === 0n || basePriorityWei === 0n) {
      const feeData = await this.rpcCall(
        () => this.provider.getFeeData(),
        'getFeeData'
      );
      if (baseMaxFeeWei === 0n) {
        baseMaxFeeWei = feeData.maxFeePerGas ?? feeData.gasPrice ?? 0n;
      }
      if (basePriorityWei === 0n) {
        basePriorityWei = feeData.maxPriorityFeePerGas ?? 0n;
      }
    }

    if (baseMaxFeeWei <= 0n) baseMaxFeeWei = minMaxFeeWei;
    if (basePriorityWei <= 0n) basePriorityWei = minPriorityWei;
    if (baseMaxFeeWei < minMaxFeeWei) baseMaxFeeWei = minMaxFeeWei;
    if (basePriorityWei < minPriorityWei) basePriorityWei = minPriorityWei;
    if (baseMaxFeeWei < basePriorityWei) baseMaxFeeWei = basePriorityWei;

    let extraBumpBps = 0n;

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      const txOptions: { maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint; gasLimit?: bigint } = {};

      // Set fixed gas limit to avoid eth_estimateGas call which can fail on stale state
      // Gas-optimized contract: commit ~74k, reveal ~85k (add buffer for first minter in epoch)
      const gasLimit = BigInt(this.config.gasLimit ?? 200_000);
      txOptions.gasLimit = method === 'commit' ? (gasLimit * 6n / 10n) : gasLimit; // commit ~60% of reveal limit

      // Bump gas by 50% on each retry to outbid stuck transactions
      const bumpBps = 10_000n + (BigInt(attempt) * 5_000n) + extraBumpBps;
      const maxFeeWei = (baseMaxFeeWei * bumpBps) / 10_000n;
      const priorityWei = (basePriorityWei * bumpBps) / 10_000n;
      if (attempt > 0) {
        const bumpPct = Number(bumpBps) / 100;
        this.logWarn(`Retry ${attempt}/${maxRetries} with ${Math.round(bumpPct)}% gas bump...`);
      }

      txOptions.maxFeePerGas = maxFeeWei;
      txOptions.maxPriorityFeePerGas = priorityWei;

      try {
        const maxFeeGwei = ethers.formatUnits(maxFeeWei, 'gwei');
        const priorityGwei = ethers.formatUnits(priorityWei, 'gwei');
        this.logInfo(`Sending ${method} tx: maxFee=${maxFeeGwei}gwei, priorityFee=${priorityGwei}gwei, gasLimit=${txOptions.gasLimit}`);

        // Wrap the transaction call with retry for network errors
        const tx = await retryAsync(
          async () => {
            const result = await (this.contract[method] as (...methodArgs: unknown[]) => Promise<TransactionResponse>)(...args, txOptions);
            return result;
          },
          { maxRetries: 3, baseDelayMs: 2000, maxDelayMs: 15000 },
          (retryAttempt, err, delayMs) => {
            this.logWarn(`Network error sending tx, retry ${retryAttempt}/3 in ${Math.round(delayMs/1000)}s: ${String(err).slice(0, 150)}`);
          }
        );

        this.logInfo(`${description} tx: ${tx.hash}`);
        if (typeof tx.nonce === 'number') {
          this.lastSelfPayTx = { nonce: tx.nonce, hash: tx.hash, sentAtMs: Date.now(), method };
        }
        return tx;
      } catch (error) {
        lastError = error;
        const errorMsg = (error as Error).message || '';
        this.logWarn(`Transaction error (attempt ${attempt + 1}/${maxRetries}): ${errorMsg}`);

        if (this.isInsufficientFundsError(error)) {
          throw new Error(`INSUFFICIENT_SELF_PAY_FUNDS:${description}`);
        }

        const errorStr = JSON.stringify(error);
        const errorText = `${errorMsg} ${errorStr}`;

        // Auto-retry on nonce/replacement errors
        if (errorStr.includes('REPLACEMENT_UNDERPRICED') ||
            errorStr.includes('NONCE_EXPIRED') ||
            errorText.toLowerCase().includes('nonce too low') ||
            this.isReplacementUnderpriced(errorText)) {
          if (this.isReplacementUnderpriced(errorText)) {
            extraBumpBps = 20_000n; // +200% fast bump for replacement underpriced
            this.logWarn('Replacement underpriced: enabling fast gas bump for retry.');
          }
          await this.maybeCancelStuckTx('nonce conflict', maxFeeWei, priorityWei);
          this.logWarn(`Transaction nonce conflict, waiting 3s before retry...`);
          await this.sleep(3000);
          continue;
        }

        // CALL_EXCEPTION with null data = likely RPC issue, not contract revert
        if (errorStr.includes('CALL_EXCEPTION') && errorStr.includes('data=null')) {
          this.logWarn(`RPC returned empty response, waiting 5s before retry...`);
          await this.sleep(5000);
          continue;
        }

        // CALL_EXCEPTION = contract would revert. Tag it for caller to handle gracefully.
        if (errorStr.includes('CALL_EXCEPTION') || errorStr.includes('gas required exceeds allowance')) {
          throw new Error(`CONTRACT_REVERT:${method}`);
        }

        throw error;
      }
    }

    throw lastError;
  }

  /**
   * Get the current epoch state from the contract (read-only, no writes).
   */
  async getEpochState(): Promise<EpochState> {
    const epoch = await this.rpcCall(
      () => this.contract.currentEpoch(),
      'currentEpoch'
    );

    // Get epoch info from ring buffer
    const [challenge, epochTarget, startTime, deadline, solveCount, finalized] =
      await this.rpcCall(
        () => this.contract.getEpochInfo(epoch),
        'getEpochInfo'
      );

    const now = BigInt(Math.floor(Date.now() / 1000));
    const commitEnd = startTime + BigInt(EPOCH_SECONDS);

    const commitSecondsRemaining = now < commitEnd ? Number(commitEnd - now) : 0;
    const revealSecondsRemaining = now < deadline ? Number(deadline - now) : 0;

    const canCommit = now >= startTime && now < commitEnd && !finalized;
    const canReveal = now >= commitEnd && now <= deadline && !finalized;

    return {
      epoch,
      challenge,
      target: epochTarget,
      startTime,
      deadline,
      solveCount,
      finalized,
      now,
      commitSecondsRemaining,
      revealSecondsRemaining,
      canCommit,
      canReveal,
    };
  }

  /**
   * Check if a nonce passes the prefilter (cheap keccak check).
   * This filters ~255/256 nonces before AL8 computation.
   */
  private prefilterPasses(challenge: string, minerAddress: string, nonce: bigint): boolean {
    if (this.config.skipPrefilter) return true;

    const hash = ethers.keccak256(
      ethers.solidityPacked(['bytes32', 'address', 'uint256'], [challenge, minerAddress, nonce])
    );
    return BigInt(hash) % PREFILTER_DIVISOR === 0n;
  }

  /**
   * Search for a valid nonce using prefilter optimization.
   *
   * @param startNonce - Starting nonce (default: random)
   * @returns MineResult if found, null if max attempts reached
   */
  async searchNonce(
    epoch: bigint,
    target: bigint,
    challenge: string,
    anchorBlock: bigint,
    route: MiningRoute,
    minerAddress: string,
    isSponsored: boolean,
    sponsorBeneficiary: string,
    startNonce?: bigint
  ): Promise<MineResult | null> {
    let nonce = startNonce ?? BigInt(Math.floor(Math.random() * Number.MAX_SAFE_INTEGER));

    this.stats = this.resetStats();

    this.logInfo(`Starting prefilter-optimized nonce search from ${nonce}...`);
    this.logInfo(`Miner address: ${minerAddress}`);
    this.logInfo(`Target: ${target.toString(16)}`);
    this.logInfo(`Prefilter divisor: ${PREFILTER_DIVISOR} (~1/${PREFILTER_DIVISOR} pass rate)`);

    while (this.stats.hashesChecked < this.config.maxAttempts) {
      for (let i = 0; i < this.config.batchSize && this.stats.hashesChecked < this.config.maxAttempts; i++) {
        this.stats.hashesChecked++;

        if (!this.prefilterPasses(challenge, minerAddress, nonce)) {
          nonce++;
          continue;
        }

        this.stats.prefilterPasses++;

        const y = al8(challenge, minerAddress, nonce, epoch);
        this.stats.al8Computations++;

        const binding = ethers.keccak256(
          ethers.solidityPacked(['bytes32', 'address', 'uint256'], [challenge, minerAddress, nonce])
        );
        const proofHash = ethers.keccak256(
          ethers.solidityPacked(['bytes32', 'bytes32'], [ethers.zeroPadValue(ethers.toBeHex(y), 32), binding])
        );

        const proofHashBn = BigInt(proofHash);

        if (proofHashBn < target) {
          this.stats.powPasses++;

          this.logInfo(`\nFound valid nonce after ${this.stats.hashesChecked} attempts`);
          this.logInfo(`  Prefilter passes: ${this.stats.prefilterPasses}`);
          this.logInfo(`  AL8 computations: ${this.stats.al8Computations}`);
          this.logInfo(`  Nonce: ${nonce}`);
          this.logInfo(`  y: ${y}`);
          this.logInfo(`  proofHash: ${proofHash}`);

          const secret = ethers.hexlify(ethers.randomBytes(32));
          // Commitment hash differs based on sponsored vs non-sponsored
          const commitment = isSponsored
            ? ethers.keccak256(
                ethers.solidityPacked(
                  ['uint256', 'bytes32', 'uint256', 'address', 'uint256', 'uint256', 'address'],
                  [nonce, secret, y, minerAddress, epoch, anchorBlock, sponsorBeneficiary]
                )
              )
            : ethers.keccak256(
                ethers.solidityPacked(
                  ['uint256', 'bytes32', 'uint256', 'address', 'uint256', 'uint256'],
                  [nonce, secret, y, minerAddress, epoch, anchorBlock]
                )
              );

          return {
            epoch,
            anchorBlock,
            nonce,
            y,
            proofHash,
            leadingZeros: countLeadingZeros(proofHash),
            secret,
            commitment,
            minerAddress,
            isSponsored,
          };
        }

        nonce++;
      }

      const elapsed = Math.max(1, (Date.now() - this.stats.startTime) / 1000);
      this.stats.hashRate = Math.floor(this.stats.hashesChecked / elapsed);

      // Update dashboard with grinding progress
      this.updateDashboard({
        phase: 'grinding',
        hashesChecked: this.stats.hashesChecked,
        hashRate: this.stats.hashRate,
      });

      if (this.config.logEverything) {
        const nowMs = Date.now();
        if (nowMs - this.lastProgressLogMs >= 1000) {
          const progress = `hashes=${this.stats.hashesChecked}, hashrate=${this.stats.hashRate}/s, prefilter=${this.stats.prefilterPasses}, al8=${this.stats.al8Computations}`;
          this.logInfo(`GRIND ${progress}`);
          this.lastProgressLogMs = nowMs;
        }
      }
    }

    this.logWarn(`Max attempts (${this.config.maxAttempts}) reached without finding valid nonce`);
    return null;
  }

  /**
   * Submit a commitment to the contract.
   */
  async commit(commitment: string, anchorBlock: bigint, isSponsored: boolean, route: MiningRoute): Promise<TransactionResponse> {
    this.logInfo(`Submitting commitment: ${commitment}`);
    this.logInfo(`Mode: ${isSponsored ? 'sponsored (10% cut)' : 'self-pay (no cut)'}`);
    // Use sponsoredCommit for gasless mining, regular commit for self-pay
    const method = isSponsored ? 'sponsoredCommit' : 'commit';
    return this.sendTransaction(method, [commitment, anchorBlock], 'Commit', route);
  }

  /**
   * Submit a reveal to the contract.
   * In the new contract, this mints tokens immediately.
   */
  async reveal(result: MineResult, route: MiningRoute): Promise<TransactionResponse> {
    this.logInfo(`Submitting reveal for epoch ${result.epoch}, nonce: ${result.nonce}`);
    // Use sponsoredReveal for sponsored commits, regular reveal for self-pay
    const method = result.isSponsored ? 'sponsoredReveal' : 'reveal';
    return this.sendTransaction(
      method,
      [result.epoch, result.nonce, result.secret],
      `Reveal epoch ${result.epoch}`,
      route
    );
  }

  /**
   * Wait until we're in the commit window of an epoch.
   */
  async waitForCommitWindow(): Promise<EpochState> {
    this.logInfo('Waiting for commit window...');

    while (true) {
      const state = await this.getEpochState();

      // Update dashboard with current epoch info
      this.updateDashboard({
        phase: 'waiting_commit',
        epoch: state.epoch,
        commitSecondsRemaining: state.commitSecondsRemaining,
        commitDone: false,
        revealDone: false,
      });

      // Require minimum time remaining to start commit (need time for nonce search + tx inclusion)
      const MIN_COMMIT_TIME_REMAINING = 20;
      if (state.canCommit && state.commitSecondsRemaining >= MIN_COMMIT_TIME_REMAINING) {
        this.logInfo(`Commit window open for epoch ${state.epoch} (${state.commitSecondsRemaining}s remaining)`);
        return state;
      }

      // If window is open but not enough time, wait for next epoch
      if (state.canCommit && state.commitSecondsRemaining < MIN_COMMIT_TIME_REMAINING) {
        this.logInfo(`Commit window has only ${state.commitSecondsRemaining}s left, waiting for epoch ${state.epoch + 1n}...`);
      }

      // Poll every 10s during commit window wait (60s window, no rush)
      await this.sleep(10000);
    }
  }

  /**
   * Wait until we're in the reveal window for a specific epoch.
   */
  async waitForRevealWindow(epoch: bigint, route: MiningRoute | null = null): Promise<EpochState> {
    this.logInfo(`Waiting for reveal window of epoch ${epoch}...`);

    // Track last known timing for fallback when RPC fails
    let lastKnownCommitEnd: bigint | null = null;
    let lastKnownDeadline: bigint | null = null;

    while (true) {
      const now = this.nowUnix();

      // Use cached deadline to detect expiry even if RPC is failing
      if (lastKnownDeadline && now > lastKnownDeadline) {
        this.logWarn(`Reveal deadline passed (cached deadline check) for epoch ${epoch}`);
        this.clearPendingReveal();
        throw new Error(`Reveal deadline passed for epoch ${epoch}`);
      }

      // Try to get epoch info with aggressive retries (15 attempts, 500ms-2s delays)
      try {
        const [, , startTime, deadline, , finalized] = await this.criticalRpcCall(
          () => this.contract.getEpochInfo(epoch),
          'getEpochInfo'
        );

        const commitEnd = startTime + BigInt(EPOCH_SECONDS);
        lastKnownCommitEnd = commitEnd;
        lastKnownDeadline = deadline;

        const revealOpensIn = now < commitEnd ? Number(commitEnd - now) : 0;

        // Update dashboard
        this.updateDashboard({
          phase: 'waiting_reveal',
          epoch,
          revealOpensIn,
          commitDone: true,
        });

        if (now >= commitEnd && now <= deadline && !finalized) {
          this.logInfo(`Reveal window open for epoch ${epoch}`);
          return this.getEpochState();
        }

        if (finalized) {
          this.logWarn(`Epoch ${epoch} already finalized, clearing state`);
          this.clearPendingReveal();
          throw new Error(`Epoch ${epoch} already finalized`);
        }

        if (now > deadline) {
          this.logWarn(`Reveal deadline passed for epoch ${epoch}, clearing state`);
          this.clearPendingReveal();
          throw new Error(`Reveal deadline passed for epoch ${epoch}`);
        }
      } catch (error) {
        const errorMsg = String(error);
        // If it's our own thrown error (state already cleared), re-throw it
        if (errorMsg.includes('deadline passed') || errorMsg.includes('already finalized')) {
          throw error;
        }

        // RPC failed even after 15 aggressive retries - this is serious
        // Check if we have cached timing info to make a decision
        if (lastKnownDeadline) {
          if (now > lastKnownDeadline) {
            this.logError(`RPC failed and cached deadline passed, clearing state`);
            this.clearPendingReveal();
            throw new Error(`Reveal deadline passed for epoch ${epoch}`);
          }
          if (lastKnownCommitEnd && now >= lastKnownCommitEnd && now <= lastKnownDeadline) {
            // We're in reveal window based on cached timing - try to proceed
            this.logWarn(`RPC failed but cached timing shows reveal window open, attempting reveal...`);
            return this.getEpochState(); // This might also fail, but worth trying
          }
        }

        // No cached timing or still in commit window - log and retry outer loop
        this.logWarn(`RPC failed after all retries, will retry outer loop: ${errorMsg.slice(0, 100)}`);
        this.updateDashboard({
          phase: 'waiting_reveal',
          epoch,
          warning: `RPC issues - retrying...`,
          commitDone: true,
        });
      }

      // Adaptive polling: less frequent when far from reveal, faster when close
      // Reveal window is only 30s, so we need to be responsive near the end
      const timeToReveal = lastKnownCommitEnd ? Number(lastKnownCommitEnd - now) : 60;
      if (timeToReveal > 15) {
        await this.sleep(10000); // Poll every 10s when >15s from reveal
      } else {
        await this.sleep(2000);  // Poll every 2s when close to or in reveal window
      }
    }
  }

  private extractRevealReward(receipt: TransactionReceipt | null | undefined): bigint {
    if (!receipt) return 0n;

    for (const log of receipt.logs) {
      try {
        const parsed = this.contract.interface.parseLog({
          topics: log.topics as string[],
          data: log.data,
        });
        if (parsed && parsed.name === 'Reveal') {
          return parsed.args.reward as bigint;
        }
        if (parsed && parsed.name === 'SponsoredReveal') {
          // For sponsored reveals, minerReward is what the miner receives (after sponsor cut)
          return parsed.args.minerReward as bigint;
        }
      } catch {
        // Not our event.
      }
    }

    return 0n;
  }

  private logRoute(route: MiningRoute): void {
    if (route === this.lastLoggedRoute) return;

    if (route === 'smart-wallet') {
      const paymasterInfo = this.paymasterHealth
        ? `${this.paymasterHealth.statusText}${this.paymasterHealth.remainingText ? ` (${this.paymasterHealth.remainingText})` : ''}`
        : 'unknown';
      this.logInfo(`Tx route: gasless smart wallet (paymaster: ${paymasterInfo})`);
    } else {
      const runway = this.selfPayBudgetCache ? `${this.selfPayBudgetCache.budget.minesRemaining} mined epochs` : 'unknown';
      this.logInfo(`Tx route: self-pay EOA (runway: ${runway})`);
    }

    this.lastLoggedRoute = route;
  }

  /**
   * Check if the selected miner address has an unrevealed commitment that blocks a new commit.
   */
  private async checkExistingCommitment(minerAddress: string): Promise<{ hasBlockingCommit: boolean; epoch?: bigint }> {
    try {
      const [storedEpoch, commitment, revealed] = await this.rpcCall(
        () => this.contract.minerStates(minerAddress),
        'minerStates'
      );
      const hasCommit = commitment !== ethers.ZeroHash;
      this.logInfo(`Checking ${minerAddress.slice(0, 10)}...: epoch=${storedEpoch}, hasCommit=${hasCommit}, revealed=${revealed}`);

      if (hasCommit && !revealed) {
        const deadline = await this.rpcCall(
          () => this.contract.epochDeadline(storedEpoch),
          'epochDeadline'
        );
        const now = this.nowUnix();
        if (now < deadline) {
          this.logInfo(`Found blocking commit: deadline=${deadline}, now=${now}`);
          return { hasBlockingCommit: true, epoch: storedEpoch };
        }
        this.logInfo(`Commit expired: deadline=${deadline}, now=${now}`);
      }
      return { hasBlockingCommit: false };
    } catch (e) {
      this.logWarn(`Error checking commitment for ${minerAddress}: ${e}`);
      return { hasBlockingCommit: false };
    }
  }

  /**
   * Run the full mining loop for one epoch.
   */
  async mineEpoch(): Promise<MineResult | null> {
    let state = await this.waitForCommitWindow();
    const route = await this.selectRouteForEpoch();
    if (route === 'self-pay') {
      const budget = await this.getSelfPayBudget(true);
      this.maybeWarnTopUp(budget);
    }
    this.logRoute(route);

    const minerAddress = this.getMinerAddress(route);

    // Check for existing unrevealed commitment that would block us
    // Loop until we have no blocking commits
    let blockCheckAttempts = 0;
    while (blockCheckAttempts < 5) {
      const existingCommit = await this.checkExistingCommitment(minerAddress);
      if (!existingCommit.hasBlockingCommit) {
        break; // No blocking commit, proceed to mining
      }

      blockCheckAttempts++;
      this.logWarn(`Existing unrevealed commitment for epoch ${existingCommit.epoch} blocks new commits (check ${blockCheckAttempts}/5).`);
      const deadline = await this.rpcCall(
        () => this.contract.epochDeadline(existingCommit.epoch!),
        'epochDeadline'
      );
      const now = this.nowUnix();

      if (now >= deadline) {
        // Deadline already passed, just wait briefly and re-check
        this.logInfo('Deadline already passed, waiting briefly before re-check...');
        await this.sleep(3000);
        continue;
      }

      // Wait with countdown (update dashboard every second, log every 30s)
      let lastLogTime = 0;
      while (true) {
        const remaining = Number(deadline - this.nowUnix());
        if (remaining <= 0) break;

        // Update dashboard every second
        this.updateDashboard({
          phase: 'waiting_reveal',
          warning: `Stuck commit expires in ${remaining}s`,
        });

        // Log every 30 seconds to avoid spam
        const nowMs = Date.now();
        if (nowMs - lastLogTime >= 30000) {
          this.logInfo(`Waiting for deadline to expire: ${remaining}s remaining...`);
          lastLogTime = nowMs;
        }

        await this.sleep(1000);
      }

      this.logInfo('Deadline expired, re-checking...');
      await this.sleep(3000); // Brief buffer after deadline

      // Re-get epoch state in case we're now in a new epoch
      state = await this.waitForCommitWindow();
    }

    if (blockCheckAttempts >= 5) {
      this.logError('Too many blocking commit checks, skipping this epoch');
      return null;
    }

    // Calculate effective target (custom difficulty overrides contract target)
    let effectiveTarget = state.target;
    if (this.config.difficulty !== undefined && this.config.difficulty > 0) {
      // difficulty = number of leading zero bits required
      // target = 2^(256 - difficulty)
      effectiveTarget = 1n << BigInt(256 - this.config.difficulty);
      this.logInfo(`\n=== Epoch ${state.epoch} - COMMIT (${state.commitSecondsRemaining}s left) ===`);
      this.logInfo(`Custom difficulty: ${this.config.difficulty} leading zero bits`);
      this.logInfo(`Effective target: ${effectiveTarget.toString(16)}`);
      this.logInfo(`Contract target: ${state.target.toString(16)}`);
    } else {
      this.logInfo(`\n=== Epoch ${state.epoch} - COMMIT (${state.commitSecondsRemaining}s left) ===`);
      this.logInfo(`Target: ${state.target.toString(16)}`);
    }

    if (route === 'self-pay') {
      const commitDeadline = state.startTime + BigInt(EPOCH_SECONDS);
      const hasFunds = await this.waitForSelfPayFunds(`commit for epoch ${state.epoch}`, 'commit', commitDeadline);
      if (!hasFunds) {
        return null;
      }
    }

    const latestBlock = await this.rpcCall(
      () => this.provider.getBlockNumber(),
      'getBlockNumber'
    );
    const anchorBlock = BigInt(Math.max(latestBlock - 1, 0));
    const challenge = await this.rpcCall(
      () => this.contract.challengeFor(state.epoch, anchorBlock),
      'challengeFor'
    );
    if (challenge === ethers.ZeroHash) {
      this.logWarn('Failed to derive challenge (anchor block too old or unavailable)');
      return null;
    }

    this.logInfo(`Anchor block: ${anchorBlock}`);
    this.logInfo(`Challenge: ${challenge}`);

    // Determine if this is a sponsored commit (gasless = sponsored, self-pay = not sponsored)
    const isSponsored = route === 'smart-wallet';

    // Get sponsorBeneficiary from contract for sponsored commits
    let sponsorBeneficiary = ethers.ZeroAddress;
    if (isSponsored) {
      try {
        sponsorBeneficiary = await this.rpcCall(
          () => this.contract.sponsorBeneficiary(),
          'sponsorBeneficiary'
        );
        this.logInfo(`Sponsor beneficiary: ${sponsorBeneficiary}`);
      } catch (e) {
        this.logWarn(`Failed to get sponsorBeneficiary from contract: ${e}`);
      }
    }

    const result = await this.searchNonce(state.epoch, effectiveTarget, challenge, anchorBlock, route, minerAddress, isSponsored, sponsorBeneficiary);
    if (!result) {
      this.logWarn('Failed to find valid nonce this epoch');
      return null;
    }

    state = await this.getEpochState();
    if (!state.canCommit) {
      this.logWarn('Commit window closed while searching, waiting for next epoch');
      return null;
    }

    // CRITICAL: Verify epoch hasn't changed while we were grinding
    if (state.epoch !== result.epoch) {
      this.logWarn(`Epoch changed from ${result.epoch} to ${state.epoch} while grinding. Aborting commit.`);
      return null;
    }

    // Now we're actually attempting this epoch
    this.session.epochsAttempted++;

    // Save state BEFORE committing so we can recover if commit succeeds but miner crashes/errors
    this.savePendingReveal(result, challenge, route);

    // Update dashboard: submitting commit
    this.updateDashboard({ phase: 'submitting_commit' });

    // Flag to track if commit succeeded (even through error handling)
    let commitSucceeded = false;

    try {
      const commitTx = await this.commit(result.commitment, result.anchorBlock, result.isSponsored, route);
      await commitTx.wait();
      commitSucceeded = true;
    } catch (error) {
      const errorMsg = (error as Error).message || '';

      // Contract revert - check why and self-heal
      if (errorMsg.includes('CONTRACT_REVERT')) {
        this.logWarn('Commit rejected by contract, checking on-chain state...');

        // Check if our commit actually succeeded despite the error
        const existingCommit = await this.checkExistingCommitment(minerAddress);
        if (existingCommit.hasBlockingCommit && existingCommit.epoch === result.epoch) {
          // Our commit actually went through! Continue to reveal.
          this.logInfo(`Commit actually succeeded for epoch ${result.epoch}, continuing to reveal...`);
          commitSucceeded = true;
          // Don't clear pending reveal, proceed to reveal phase below
        } else {
          // Clear pending reveal since commit didn't succeed for our epoch
          this.clearPendingReveal();

          if (existingCommit.hasBlockingCommit) {
            this.logWarn(`Found blocking commitment for epoch ${existingCommit.epoch}, waiting for deadline...`);
            const deadline = await this.rpcCall(
              () => this.contract.epochDeadline(existingCommit.epoch!),
              'epochDeadline'
            );

            // Wait with countdown
            let lastLogTime = 0;
            while (true) {
              const remaining = Number(deadline - this.nowUnix());
              if (remaining <= 0) break;

              this.updateDashboard({
                phase: 'waiting_reveal',
                warning: `Stuck commit expires in ${remaining}s`,
              });

              const now = Date.now();
              if (now - lastLogTime >= 30000) {
                this.logInfo(`Waiting for deadline: ${remaining}s remaining...`);
                lastLogTime = now;
              }

              await this.sleep(1000);
            }
            await this.sleep(5000); // Buffer after deadline
          } else {
            // No blocking commit found, wait a bit before retrying
            this.logWarn('No blocking commit found, waiting before retry...');
            await this.sleep(5000);
          }
          return null; // Skip to next epoch
        }
      } else if (route === 'self-pay' && this.isInsufficientFundsError(error)) {
        const commitDeadline = state.startTime + BigInt(EPOCH_SECONDS);
        const hasFunds = await this.waitForSelfPayFunds(`commit for epoch ${state.epoch}`, 'commit', commitDeadline);
        if (!hasFunds) {
          this.clearPendingReveal(); // Commit didn't happen
          return null;
        }

        state = await this.getEpochState();
        if (!state.canCommit) {
          this.logWarn('Commit window closed while waiting for top-up.');
          this.clearPendingReveal(); // Commit didn't happen
          return null;
        }

        const retryTx = await this.commit(result.commitment, result.anchorBlock, result.isSponsored, route);
        await retryTx.wait();
        commitSucceeded = true;
      } else {
        // Generic error - check if commit actually succeeded on-chain before giving up
        this.logWarn(`Commit error: ${errorMsg}, checking on-chain state...`);
        const existingCommit = await this.checkExistingCommitment(minerAddress);
        if (existingCommit.hasBlockingCommit && existingCommit.epoch === result.epoch) {
          // Commit actually succeeded! Continue to reveal.
          this.logInfo(`Commit actually succeeded for epoch ${result.epoch} despite error, continuing to reveal...`);
          commitSucceeded = true;
        } else {
          // Commit really failed - clear state and throw
          this.clearPendingReveal();
          throw error;
        }
      }
    }

    if (!commitSucceeded) {
      // Safety check - shouldn't reach here normally
      this.logWarn('Commit did not succeed, skipping to next epoch');
      return null;
    }

    this.session.commitsConfirmed++;
    this.updateDashboard({ commitDone: true });
    this.logInfo('Commitment confirmed');

    await this.waitForRevealWindow(result.epoch, route);
    this.logInfo(`\n=== Epoch ${result.epoch} - REVEAL ===`);

    if (route === 'self-pay') {
      const [, , , revealDeadline] = await this.criticalRpcCall(
        () => this.contract.getEpochInfo(result.epoch),
        'getEpochInfo'
      );
      const hasFunds = await this.waitForSelfPayFunds(`reveal for epoch ${result.epoch}`, 'reveal', revealDeadline);
      if (!hasFunds) {
        // Deadline passed waiting for funds - clear state
        this.clearPendingReveal();
        return null;
      }
    }

    const currentBlock = await this.criticalRpcCall(
      () => this.provider.getBlockNumber(),
      'getBlockNumber'
    );
    if (currentBlock - Number(result.anchorBlock) > 256) {
      this.logError('Anchor blockhash expired (>256 blocks). Clearing state and aborting reveal.');
      this.clearPendingReveal();
      return null;
    }

    const onChainChallenge = await this.criticalRpcCall(
      () => this.contract.challengeFor(result.epoch, result.anchorBlock),
      'challengeFor'
    );
    const [, onChainTarget] = await this.criticalRpcCall(
      () => this.contract.getEpochInfo(result.epoch),
      'getEpochInfo'
    );
    this.logInfo(`On-chain challenge: ${onChainChallenge}`);
    this.logInfo(`Our challenge: ${challenge}`);
    this.logInfo(`On-chain target: ${onChainTarget.toString(16)}`);

    if (onChainChallenge !== challenge) {
      this.logError('Challenge mismatch. Clearing state and aborting reveal.');
      this.clearPendingReveal();
      return null;
    }

    // Update dashboard: submitting reveal
    this.updateDashboard({ phase: 'submitting_reveal' });

    let receipt: TransactionReceipt | null = null;
    try {
      const revealTx = await this.reveal(result, route);
      receipt = await revealTx.wait();
    } catch (error) {
      const errorMsg = (error as Error).message || '';

      // Contract revert on reveal - likely deadline passed or already revealed
      if (errorMsg.includes('CONTRACT_REVERT')) {
        this.logWarn('Reveal rejected by contract, moving to next epoch...');
        this.clearPendingReveal();
        return null; // Skip to next epoch
      }

      if (route === 'self-pay' && this.isInsufficientFundsError(error)) {
        const [, , , revealDeadline] = await this.criticalRpcCall(
          () => this.contract.getEpochInfo(result.epoch),
          'getEpochInfo'
        );
        const hasFunds = await this.waitForSelfPayFunds(`reveal for epoch ${result.epoch}`, 'reveal', revealDeadline);
        if (!hasFunds) {
          // Deadline passed waiting for funds - clear state and continue
          this.clearPendingReveal();
          return null;
        }

        const retryTx = await this.reveal(result, route);
        receipt = await retryTx.wait();
      } else {
        // Unknown error - clear state to avoid stuck loop, then throw
        this.clearPendingReveal();
        throw error;
      }
    }
    this.session.revealsConfirmed++;

    // Clear saved state since reveal succeeded
    this.clearPendingReveal();

    const rewardWei = this.extractRevealReward(receipt);
    this.session.rewardsWei += rewardWei;
    this.session.epochsMined++;

    // Update dashboard: success!
    this.updateDashboard({
      phase: 'success',
      revealDone: true,
    });

    const totalMinedWei = await this.rpcCall(
      () => this.contract.totalMined() as Promise<bigint>,
      'totalMined'
    );

    this.logSuccess(`Epoch ${result.epoch} mined! Reward: ${ethers.formatEther(rewardWei)} BORE`);
    this.logInfo(`Session total: ${ethers.formatEther(this.session.rewardsWei)} BORE`);
    this.logInfo(`Protocol total: ${ethers.formatEther(totalMinedWei)} BORE`);

    return result;
  }

  /**
   * Run continuous mining loop.
   */
  async mine(): Promise<void> {
    const ownerAddress = this.wallet.address;
    const smartWalletAddress = this.config.smartWallet ? this.config.smartWallet.getAddress() : undefined;

    // Check for pending reveal from previous session
    const recovered = await this.recoverPendingReveal();
    if (recovered) {
      this.logInfo(`Recovered from previous session, continuing mining...`);
    }

    // Get initial balances
    const ethBalance = await this.rpcCall(
      () => this.provider.getBalance(ownerAddress),
      'getBalance'
    );

    // Initialize the dashboard
    this.initDashboard(ownerAddress, smartWalletAddress);
    this.updateDashboard({
      ethBalance,
      phase: 'initializing',
    });

    this.logInfo('Starting BoreAL8 miner...');
    this.logInfo(`Owner EOA: ${ownerAddress}`);
    if (smartWalletAddress) {
      this.logInfo(`Smart Wallet: ${smartWalletAddress}`);
    }
    this.logInfo(`EOA ETH Balance: ${ethers.formatEther(ethBalance)} ETH`);
    this.logInfo(`Contract: ${this.config.contractAddress}`);
    if (this.config.paymasterUrl) {
      this.logInfo(`Paymaster: ${this.config.paymasterUrl}`);
      await this.checkPaymasterHealth(true);
      if (this.paymasterHealth) {
        const healthInfo = this.paymasterHealth.remainingText
          ? `${this.paymasterHealth.statusText} (${this.paymasterHealth.remainingText})`
          : this.paymasterHealth.statusText;
        this.logInfo(`Paymaster health: ${healthInfo}`);
      }
    }
    const startupBudget = await this.getSelfPayBudget(true);
    this.logInfo(
      `Self-pay runway: ~${startupBudget.minesRemaining} mined epochs (warn at ${this.config.topupWarningMines})`
    );
    this.maybeWarnTopUp(startupBudget);
    this.logInfo(`Log mode: ${this.config.logEverything ? 'FULL_LOGS' : 'LIVE_STATUS'}`);
    this.logInfo('');

    while (true) {
      try {
        const result = await this.mineEpoch();
        if (result) {
          this.logInfo(`\nMined epoch ${result.epoch} with ${result.leadingZeros} leading zeros`);
          this.logInfo(`Hash stats: ${this.stats.hashesChecked} checked, ${this.stats.al8Computations} AL8 computations`);
          this.logInfo(`Session stats: ${this.session.epochsMined}/${this.session.epochsAttempted} epochs mined`);
        } else {
          // mineEpoch returned null (skipped/failed), wait before retry
          await this.sleep(2000);
        }
      } catch (error) {
        this.logError('Mining error:', error);
        await this.sleep(5000);
      }
    }
  }

  /**
   * Get current mining statistics.
   */
  getStats(): MiningStats {
    return { ...this.stats };
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
