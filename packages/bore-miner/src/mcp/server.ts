#!/usr/bin/env node
/**
 * BORE Mining MCP Server
 *
 * Agent-facing tools for:
 * - live protocol status
 * - tokenomics/burn accounting
 * - recent mining activity
 * - balances and wallet bootstrap
 * - optional gasless readiness checks
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { ethers } from 'ethers';
import { BoreAL8Miner } from '../miner.js';
import { BoreSmartWallet, getSmartWalletAddress } from '../smartWallet.js';
import { DEFAULT_ADDRESSES } from '../constants.js';
import type { Address, Hex } from 'viem';

import 'dotenv/config';

const DEFAULT_RPC_URL = 'https://mainnet.base.org';
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

/**
 * Simple retry wrapper for RPC calls with exponential backoff
 */
async function withRetry<T>(
  fn: () => Promise<T>,
  maxRetries = 5,
  baseDelayMs = 1000
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const errorStr = String(error).toLowerCase();
      const isRetryable =
        errorStr.includes('rate limit') ||
        errorStr.includes('too many requests') ||
        errorStr.includes('timeout') ||
        errorStr.includes('econnreset') ||
        errorStr.includes('socket hang up') ||
        errorStr.includes('missing revert data') ||
        errorStr.includes('server error') ||
        errorStr.includes('bad gateway') ||
        (errorStr.includes('call_exception') && errorStr.includes('data=null'));

      if (!isRetryable || attempt === maxRetries) throw error;

      const delay = Math.min(baseDelayMs * Math.pow(2, attempt), 30000);
      await new Promise(r => setTimeout(r, delay + Math.random() * delay * 0.3));
    }
  }
  throw lastError;
}

type Network = 'mainnet' | 'sepolia';

type Config = {
  rpcUrl: string;
  privateKey?: string;
  contractAddress: string;
  paymasterUrl?: string;
  networkHint: Network;
};

const BORE_DASHBOARD_ABI = [
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function balanceOf(address) view returns (uint256)',
  'function currentEpoch() view returns (uint256)',
  'function target() view returns (uint256)',
  'function totalMined() view returns (uint256)',
  'function epochMinted(uint256 epoch) view returns (uint256)',
  'function epochSolveCount(uint256 epoch) view returns (uint256)',
  'function epochTarget(uint256 epoch) view returns (uint256)',
  'function getEpochInfo(uint256 epoch) view returns (bytes32 challenge, uint256 epochTarget, uint256 startTime, uint256 deadline, uint256 solveCount, bool finalized)',
  'function genesisTime() view returns (uint256)',
  'function EPOCH_SECONDS() view returns (uint256)',
  'function REVEAL_GRACE_SECONDS() view returns (uint256)',
  'function INITIAL_RATE_WEI_PER_SEC() view returns (uint256)',
  'function HALVING_INTERVAL_SECONDS() view returns (uint256)',
  'function HALVINGS() view returns (uint256)',
  'function MAX_SUPPLY() view returns (uint256)',
  'event Commit(uint256 indexed epoch, address indexed miner, bytes32 commitment, uint256 anchorBlock)',
  'event Reveal(uint256 indexed epoch, address indexed miner, uint256 nonce, uint256 y, bytes32 proofHash, uint256 leadingZeros, uint256 reward)',
  'event EpochFinalized(uint256 indexed epoch, uint256 solves, uint256 nextTarget)',
  'event Transfer(address indexed from, address indexed to, uint256 amount)',
] as const;

const server = new Server(
  {
    name: 'bore-miner',
    version: '0.2.0',
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

const TOOLS: Tool[] = [
  {
    name: 'bore_contract_probe',
    description: 'Probe chain + contract health (code present, network, latest block, and basic read calls)',
    inputSchema: {
      type: 'object',
      properties: {
        rpc_url: { type: 'string', description: 'RPC URL (optional)' },
        contract: { type: 'string', description: 'BoreAL8 address (optional)' },
      },
    },
  },
  {
    name: 'bore_status',
    description: 'Get current or specific epoch status: phase windows, challenge, target, solves, minted',
    inputSchema: {
      type: 'object',
      properties: {
        rpc_url: { type: 'string', description: 'RPC URL (optional)' },
        contract: { type: 'string', description: 'BoreAL8 address (optional)' },
        epoch: { type: 'string', description: 'Epoch number override (optional)' },
      },
    },
  },
  {
    name: 'bore_stats',
    description: 'Get tokenomics stats including theoretical emission, unminted-to-date, and permanently burned (finalized epochs)',
    inputSchema: {
      type: 'object',
      properties: {
        rpc_url: { type: 'string', description: 'RPC URL (optional)' },
        contract: { type: 'string', description: 'BoreAL8 address (optional)' },
      },
    },
  },
  {
    name: 'bore_recent_events',
    description: 'Fetch recent on-chain activity (commit/reveal/finalized/transfer) from RPC logs without an indexer',
    inputSchema: {
      type: 'object',
      properties: {
        rpc_url: { type: 'string', description: 'RPC URL (optional)' },
        contract: { type: 'string', description: 'BoreAL8 address (optional)' },
        lookback_blocks: { type: 'number', description: 'How many latest blocks to scan (default 2000, max 10000)' },
        limit: { type: 'number', description: 'Max rows returned (default 25, max 100)' },
        event_type: {
          type: 'string',
          enum: ['all', 'commit', 'reveal', 'epochfinalized', 'transfer'],
          description: 'Optional event filter',
        },
      },
    },
  },
  {
    name: 'bore_balance',
    description: 'Check ETH + BORE balances for owner wallet and smart wallet (if paymaster mode configured)',
    inputSchema: {
      type: 'object',
      properties: {
        rpc_url: { type: 'string', description: 'RPC URL (optional)' },
        private_key: { type: 'string', description: 'Private key (optional, falls back to PRIVATE_KEY env)' },
        contract: { type: 'string', description: 'BoreAL8 address (optional)' },
      },
    },
  },
  {
    name: 'bore_gasless_health',
    description: 'Check paymaster/proxy configuration and derive smart wallet address for gas-sponsored mining',
    inputSchema: {
      type: 'object',
      properties: {
        rpc_url: { type: 'string', description: 'RPC URL (optional)' },
        private_key: { type: 'string', description: 'Private key (optional, for smart-wallet derivation)' },
        paymaster_url: { type: 'string', description: 'Paymaster/proxy URL override (optional)' },
      },
    },
  },
  {
    name: 'bore_mine_epoch',
    description: 'Mine one epoch (commit + reveal). Supports gasless mode when PAYMASTER_URL is configured.',
    inputSchema: {
      type: 'object',
      properties: {
        rpc_url: { type: 'string', description: 'RPC URL (optional)' },
        private_key: { type: 'string', description: 'Private key (optional, falls back to PRIVATE_KEY env)' },
        contract: { type: 'string', description: 'BoreAL8 address (optional)' },
        gasless: { type: 'boolean', description: 'Use smart wallet + paymaster flow' },
        max_attempts: { type: 'number', description: 'Nonce search upper bound (default 10000000)' },
      },
    },
  },
  {
    name: 'bore_init_wallet',
    description: 'Generate a new wallet for mining. Optionally return corresponding smart-wallet address.',
    inputSchema: {
      type: 'object',
      properties: {
        gasless: { type: 'boolean', description: 'Also derive smart-wallet address' },
        network: {
          type: 'string',
          enum: ['mainnet', 'sepolia'],
          description: 'Network hint for smart-wallet derivation',
        },
      },
    },
  },
];

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function parseInteger(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number.parseInt(value, 10);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function detectContract(rpcUrl: string): string {
  if (rpcUrl.includes('mainnet') || rpcUrl.includes('8453')) {
    return DEFAULT_ADDRESSES[8453].boreAL8;
  }
  return DEFAULT_ADDRESSES[84532].boreAL8;
}

function detectNetworkHint(rpcUrl: string): Network {
  if (rpcUrl.includes('mainnet') || rpcUrl.includes('8453')) return 'mainnet';
  return 'sepolia';
}

function getConfig(args: Record<string, unknown>): Config {
  const rpcUrl = asString(args.rpc_url) || process.env.RPC_URL || DEFAULT_RPC_URL;
  const privateKey = asString(args.private_key) || process.env.PRIVATE_KEY;
  const paymasterUrl = asString(args.paymaster_url) || process.env.PAYMASTER_URL;
  const networkHint = detectNetworkHint(rpcUrl);

  let contractAddress = asString(args.contract) || process.env.CONTRACT_ADDRESS || detectContract(rpcUrl);
  if (!ethers.isAddress(contractAddress)) {
    contractAddress = ZERO_ADDRESS;
  }

  return { rpcUrl, privateKey, paymasterUrl, contractAddress, networkHint };
}

function formatWei(wei: bigint): string {
  return ethers.formatEther(wei);
}

function epochEmissionForEpoch(
  epoch: bigint,
  initialRateWeiPerSec: bigint,
  halvingIntervalSeconds: bigint,
  epochSeconds: bigint,
  halvings: bigint
): bigint {
  if (epochSeconds === 0n || halvingIntervalSeconds === 0n) return 0n;

  const timestampOffset = epoch * epochSeconds;
  const era = timestampOffset / halvingIntervalSeconds;
  if (era >= halvings) return 0n;

  const rate = initialRateWeiPerSec >> era;
  if (rate === 0n) return 0n;

  return rate * epochSeconds;
}

function emissionBetween(
  startEpoch: bigint,
  endEpochExclusive: bigint,
  initialRateWeiPerSec: bigint,
  halvingIntervalSeconds: bigint,
  epochSeconds: bigint,
  halvings: bigint
): bigint {
  if (endEpochExclusive <= startEpoch || epochSeconds === 0n || halvingIntervalSeconds === 0n) return 0n;

  let cursor = startEpoch;
  let total = 0n;
  const halvingIntervalEpochs = halvingIntervalSeconds / epochSeconds;
  if (halvingIntervalEpochs === 0n) return 0n;

  while (cursor < endEpochExclusive) {
    const era = cursor / halvingIntervalEpochs;
    if (era >= halvings) break;

    const nextEraEpoch = (era + 1n) * halvingIntervalEpochs;
    const stop = endEpochExclusive < nextEraEpoch ? endEpochExclusive : nextEraEpoch;
    const epochsInChunk = stop - cursor;

    const rate = initialRateWeiPerSec >> era;
    if (rate === 0n) break;

    total += epochsInChunk * rate * epochSeconds;
    cursor = stop;
  }

  return total;
}

async function readChainContext(provider: ethers.JsonRpcProvider, contractAddress: string) {
  const [network, latestBlock, code] = await Promise.all([
    provider.getNetwork(),
    provider.getBlock('latest'),
    provider.getCode(contractAddress),
  ]);

  return {
    chainId: Number(network.chainId),
    latestBlockNumber: latestBlock?.number ?? 0,
    latestBlockTimestamp: latestBlock?.timestamp ?? 0,
    hasCode: code !== '0x',
    codeBytes: code === '0x' ? 0 : Math.floor((code.length - 2) / 2),
  };
}

function phaseFromWindow(
  now: bigint,
  startTime: bigint,
  deadline: bigint,
  epochSeconds: bigint,
  finalized: boolean
): string {
  const commitEnd = startTime + epochSeconds;
  if (finalized || now > deadline) return 'FINALIZED';
  if (now < startTime) return 'NOT_STARTED';
  if (now < commitEnd) return 'COMMIT';
  if (now <= deadline) return 'REVEAL';
  return 'WAITING';
}

async function handleContractProbe(args: Record<string, unknown>) {
  const config = getConfig(args);
  const provider = new ethers.JsonRpcProvider(config.rpcUrl);
  const chain = await readChainContext(provider, config.contractAddress);

  if (!chain.hasCode) {
    return {
      ok: false,
      message: 'No contract code at this address on the selected RPC network.',
      rpcUrl: config.rpcUrl,
      contract: config.contractAddress,
      chainId: chain.chainId,
      latestBlock: chain.latestBlockNumber,
    };
  }

  const contract = new ethers.Contract(config.contractAddress, BORE_DASHBOARD_ABI, provider);
  const [name, symbol, currentEpoch, totalMined] = await Promise.all([
    contract.name() as Promise<string>,
    contract.symbol() as Promise<string>,
    contract.currentEpoch() as Promise<bigint>,
    contract.totalMined() as Promise<bigint>,
  ]);

  return {
    ok: true,
    rpcUrl: config.rpcUrl,
    contract: config.contractAddress,
    chainId: chain.chainId,
    codeBytes: chain.codeBytes,
    latestBlock: chain.latestBlockNumber,
    token: { name, symbol },
    currentEpoch: currentEpoch.toString(),
    totalMinedWei: totalMined.toString(),
    totalMined: formatWei(totalMined),
  };
}

async function handleStatus(args: Record<string, unknown>) {
  const config = getConfig(args);
  const provider = new ethers.JsonRpcProvider(config.rpcUrl);
  const chain = await readChainContext(provider, config.contractAddress);

  if (!chain.hasCode) {
    return {
      error: 'No contract code at this address on selected RPC network.',
      rpcUrl: config.rpcUrl,
      contract: config.contractAddress,
      chainId: chain.chainId,
    };
  }

  const contract = new ethers.Contract(config.contractAddress, BORE_DASHBOARD_ABI, provider);
  const currentEpoch = await withRetry(() => contract.currentEpoch() as Promise<bigint>);
  const epochArg = asString(args.epoch);
  const epoch = epochArg ? BigInt(epochArg) : currentEpoch;

  const [epochInfo, epochSeconds, epochMinted, totalMined, currentTarget] = await Promise.all([
    withRetry(() => contract.getEpochInfo(epoch) as Promise<[string, bigint, bigint, bigint, bigint, boolean]>),
    withRetry(() => contract.EPOCH_SECONDS() as Promise<bigint>),
    withRetry(() => contract.epochMinted(epoch) as Promise<bigint>),
    withRetry(() => contract.totalMined() as Promise<bigint>),
    withRetry(() => contract.getFunction('target').staticCall() as Promise<bigint>),
  ]);

  const [challenge, epochTarget, startTime, deadline, solveCount, finalized] = epochInfo;
  const now = BigInt(chain.latestBlockTimestamp);
  const phase = phaseFromWindow(now, startTime, deadline, epochSeconds, finalized);
  const commitEnd = startTime + epochSeconds;

  const secondsToCommitClose = now < commitEnd ? Number(commitEnd - now) : 0;
  const secondsToRevealClose = now < deadline ? Number(deadline - now) : 0;

  return {
    rpcUrl: config.rpcUrl,
    chainId: chain.chainId,
    contract: config.contractAddress,
    latestBlock: chain.latestBlockNumber,
    currentEpoch: currentEpoch.toString(),
    epoch: epoch.toString(),
    phase,
    challenge,
    targetHex: `0x${epochTarget.toString(16)}`,
    globalTargetHex: `0x${currentTarget.toString(16)}`,
    startTime: startTime.toString(),
    deadline: deadline.toString(),
    solveCount: solveCount.toString(),
    epochMintedWei: epochMinted.toString(),
    epochMinted: formatWei(epochMinted),
    totalMinedWei: totalMined.toString(),
    totalMined: formatWei(totalMined),
    secondsToCommitClose,
    secondsToRevealClose,
    finalized,
  };
}

async function handleStats(args: Record<string, unknown>) {
  const config = getConfig(args);
  const provider = new ethers.JsonRpcProvider(config.rpcUrl);
  const chain = await readChainContext(provider, config.contractAddress);

  if (!chain.hasCode) {
    return {
      error: 'No contract code at this address on selected RPC network.',
      rpcUrl: config.rpcUrl,
      contract: config.contractAddress,
      chainId: chain.chainId,
    };
  }

  const contract = new ethers.Contract(config.contractAddress, BORE_DASHBOARD_ABI, provider);

  const [
    currentEpoch,
    totalMined,
    maxSupply,
    globalTarget,
    epochSeconds,
    revealGraceSeconds,
    genesisTime,
    initialRateWeiPerSec,
    halvingIntervalSeconds,
    halvings,
  ] = await Promise.all([
    contract.currentEpoch() as Promise<bigint>,
    contract.totalMined() as Promise<bigint>,
    contract.MAX_SUPPLY() as Promise<bigint>,
    contract.getFunction('target').staticCall() as Promise<bigint>,
    contract.EPOCH_SECONDS() as Promise<bigint>,
    contract.REVEAL_GRACE_SECONDS() as Promise<bigint>,
    contract.genesisTime() as Promise<bigint>,
    contract.INITIAL_RATE_WEI_PER_SEC() as Promise<bigint>,
    contract.HALVING_INTERVAL_SECONDS() as Promise<bigint>,
    contract.HALVINGS() as Promise<bigint>,
  ]);

  const [currentEpochMinted, currentEpochSolves, currentEpochTarget] = await Promise.all([
    contract.epochMinted(currentEpoch) as Promise<bigint>,
    contract.epochSolveCount(currentEpoch) as Promise<bigint>,
    contract.epochTarget(currentEpoch) as Promise<bigint>,
  ]);
  const effectiveCurrentEpochTarget = currentEpochTarget === 0n ? globalTarget : currentEpochTarget;

  const epochNowExclusive = currentEpoch + 1n;
  const theoreticalToDate = emissionBetween(
    0n,
    epochNowExclusive,
    initialRateWeiPerSec,
    halvingIntervalSeconds,
    epochSeconds,
    halvings
  );
  const unmintedToDate = theoreticalToDate > totalMined ? theoreticalToDate - totalMined : 0n;

  const now = BigInt(chain.latestBlockTimestamp);
  const finalizedExclusiveRaw =
    now > genesisTime + epochSeconds + revealGraceSeconds
      ? ((now - 1n - genesisTime - epochSeconds - revealGraceSeconds) / epochSeconds) + 1n
      : 0n;
  const finalizedExclusive = finalizedExclusiveRaw > epochNowExclusive ? epochNowExclusive : finalizedExclusiveRaw;

  let mintedUnfinalized = 0n;
  for (let epoch = finalizedExclusive; epoch < epochNowExclusive; epoch++) {
    mintedUnfinalized += await withRetry(() => contract.epochMinted(epoch) as Promise<bigint>);
  }

  const mintedFinalized = totalMined > mintedUnfinalized ? totalMined - mintedUnfinalized : 0n;
  const theoreticalFinalized = emissionBetween(
    0n,
    finalizedExclusive,
    initialRateWeiPerSec,
    halvingIntervalSeconds,
    epochSeconds,
    halvings
  );
  const permanentlyBurned = theoreticalFinalized > mintedFinalized ? theoreticalFinalized - mintedFinalized : 0n;

  const currentEpochCap = epochEmissionForEpoch(
    currentEpoch,
    initialRateWeiPerSec,
    halvingIntervalSeconds,
    epochSeconds,
    halvings
  );
  const currentEpochRemaining = currentEpochCap > currentEpochMinted ? currentEpochCap - currentEpochMinted : 0n;

  return {
    rpcUrl: config.rpcUrl,
    chainId: chain.chainId,
    contract: config.contractAddress,
    latestBlock: chain.latestBlockNumber,
    currentEpoch: currentEpoch.toString(),
    globalTargetHex: `0x${globalTarget.toString(16)}`,
    totalMinedWei: totalMined.toString(),
    totalMined: formatWei(totalMined),
    maxSupplyWei: maxSupply.toString(),
    maxSupply: formatWei(maxSupply),
    currentEpochMetrics: {
      epoch: currentEpoch.toString(),
      targetHex: `0x${effectiveCurrentEpochTarget.toString(16)}`,
      targetSource: currentEpochTarget === 0n ? 'globalTarget' : 'epochTarget',
      solves: currentEpochSolves.toString(),
      capWei: currentEpochCap.toString(),
      cap: formatWei(currentEpochCap),
      mintedWei: currentEpochMinted.toString(),
      minted: formatWei(currentEpochMinted),
      remainingWei: currentEpochRemaining.toString(),
      remaining: formatWei(currentEpochRemaining),
    },
    tokenomics: {
      epochSeconds: epochSeconds.toString(),
      revealGraceSeconds: revealGraceSeconds.toString(),
      halvingIntervalSeconds: halvingIntervalSeconds.toString(),
      initialRateWeiPerSec: initialRateWeiPerSec.toString(),
      halvings: halvings.toString(),
    },
    burn: {
      theoreticalToDateWei: theoreticalToDate.toString(),
      theoreticalToDate: formatWei(theoreticalToDate),
      unmintedToDateWei: unmintedToDate.toString(),
      unmintedToDate: formatWei(unmintedToDate),
      finalizedEpochsExclusive: finalizedExclusive.toString(),
      theoreticalFinalizedWei: theoreticalFinalized.toString(),
      theoreticalFinalized: formatWei(theoreticalFinalized),
      mintedFinalizedWei: mintedFinalized.toString(),
      mintedFinalized: formatWei(mintedFinalized),
      permanentlyBurnedWei: permanentlyBurned.toString(),
      permanentlyBurned: formatWei(permanentlyBurned),
    },
  };
}

type SupportedEvent = 'all' | 'commit' | 'reveal' | 'epochfinalized' | 'transfer';

function normalizeEventType(value: unknown): SupportedEvent {
  const s = asString(value)?.toLowerCase();
  if (s === 'commit' || s === 'reveal' || s === 'epochfinalized' || s === 'transfer') return s;
  return 'all';
}

async function handleRecentEvents(args: Record<string, unknown>) {
  const config = getConfig(args);
  const provider = new ethers.JsonRpcProvider(config.rpcUrl);
  const chain = await readChainContext(provider, config.contractAddress);
  const eventType = normalizeEventType(args.event_type);

  if (!chain.hasCode) {
    return {
      error: 'No contract code at this address on selected RPC network.',
      rpcUrl: config.rpcUrl,
      contract: config.contractAddress,
      chainId: chain.chainId,
    };
  }

  const lookback = clamp(parseInteger(args.lookback_blocks) ?? 2000, 1, 10000);
  const limit = clamp(parseInteger(args.limit) ?? 25, 1, 100);

  const latestBlock = chain.latestBlockNumber;
  const fromBlock = Math.max(0, latestBlock - lookback);
  const iface = new ethers.Interface(BORE_DASHBOARD_ABI);

  const rawLogs = await provider.getLogs({
    address: config.contractAddress,
    fromBlock,
    toBlock: latestBlock,
  });

  const rows: Array<Record<string, unknown>> = [];
  for (const log of rawLogs) {
    let parsed: ethers.LogDescription | null = null;
    try {
      parsed = iface.parseLog(log);
    } catch {
      parsed = null;
    }
    if (!parsed) continue;

    const nameLower = parsed.name.toLowerCase();
    if (eventType !== 'all' && eventType !== nameLower) continue;

    const base = {
      event: parsed.name,
      blockNumber: Number(log.blockNumber),
      transactionHash: log.transactionHash,
      logIndex: Number(log.index),
    };

    if (parsed.name === 'Commit') {
      rows.push({
        ...base,
        epoch: (parsed.args.epoch as bigint).toString(),
        miner: parsed.args.miner as string,
        commitment: parsed.args.commitment as string,
        anchorBlock: (parsed.args.anchorBlock as bigint).toString(),
      });
      continue;
    }

    if (parsed.name === 'Reveal') {
      const reward = parsed.args.reward as bigint;
      rows.push({
        ...base,
        epoch: (parsed.args.epoch as bigint).toString(),
        miner: parsed.args.miner as string,
        nonce: (parsed.args.nonce as bigint).toString(),
        leadingZeros: (parsed.args.leadingZeros as bigint).toString(),
        rewardWei: reward.toString(),
        reward: formatWei(reward),
        proofHash: parsed.args.proofHash as string,
      });
      continue;
    }

    if (parsed.name === 'EpochFinalized') {
      rows.push({
        ...base,
        epoch: (parsed.args.epoch as bigint).toString(),
        solves: (parsed.args.solves as bigint).toString(),
        nextTargetHex: `0x${(parsed.args.nextTarget as bigint).toString(16)}`,
      });
      continue;
    }

    if (parsed.name === 'Transfer') {
      const amount = parsed.args.amount as bigint;
      rows.push({
        ...base,
        from: parsed.args.from as string,
        to: parsed.args.to as string,
        amountWei: amount.toString(),
        amount: formatWei(amount),
      });
    }
  }

  rows.sort((a, b) => {
    const blockA = Number(a.blockNumber);
    const blockB = Number(b.blockNumber);
    if (blockA !== blockB) return blockB - blockA;
    return Number(b.logIndex) - Number(a.logIndex);
  });

  return {
    rpcUrl: config.rpcUrl,
    chainId: chain.chainId,
    contract: config.contractAddress,
    latestBlock,
    fromBlock,
    lookbackBlocks: lookback,
    eventType,
    totalMatches: rows.length,
    rows: rows.slice(0, limit),
  };
}

async function handleBalance(args: Record<string, unknown>) {
  const config = getConfig(args);
  if (!config.privateKey) {
    return { error: 'Private key required. Provide private_key or set PRIVATE_KEY.' };
  }

  const provider = new ethers.JsonRpcProvider(config.rpcUrl);
  const chain = await readChainContext(provider, config.contractAddress);
  const wallet = new ethers.Wallet(config.privateKey, provider);
  const ownerAddress = wallet.address;

  const ethBalance = await withRetry(() => provider.getBalance(ownerAddress));
  let boreBalance = 0n;

  if (chain.hasCode) {
    const contract = new ethers.Contract(config.contractAddress, BORE_DASHBOARD_ABI, provider);
    boreBalance = await withRetry(() => contract.balanceOf(ownerAddress) as Promise<bigint>);
  }

  let smartWalletAddress: string | undefined;
  let smartWalletBoreBalance: bigint | undefined;
  if (config.paymasterUrl) {
    try {
      smartWalletAddress = await getSmartWalletAddress(
        config.privateKey as Hex,
        config.rpcUrl,
        config.networkHint
      );
      if (chain.hasCode && smartWalletAddress) {
        const contract = new ethers.Contract(config.contractAddress, BORE_DASHBOARD_ABI, provider);
        smartWalletBoreBalance = await withRetry(() => contract.balanceOf(smartWalletAddress) as Promise<bigint>);
      }
    } catch {
      smartWalletAddress = undefined;
    }
  }

  return {
    rpcUrl: config.rpcUrl,
    chainId: chain.chainId,
    contract: config.contractAddress,
    owner: {
      address: ownerAddress,
      eth: ethers.formatEther(ethBalance),
      bore: formatWei(boreBalance),
    },
    smartWallet: smartWalletAddress
      ? {
          address: smartWalletAddress,
          bore: formatWei(smartWalletBoreBalance ?? 0n),
        }
      : undefined,
  };
}

function deriveHealthUrl(paymasterUrl: string): string {
  if (paymasterUrl.endsWith('/api/sponsor')) {
    return paymasterUrl.replace('/api/sponsor', '/api/health');
  }
  return paymasterUrl;
}

async function handleGaslessHealth(args: Record<string, unknown>) {
  const config = getConfig(args);
  const paymasterUrl = asString(args.paymaster_url) || config.paymasterUrl;

  const response: Record<string, unknown> = {
    rpcUrl: config.rpcUrl,
    contract: config.contractAddress,
    paymasterConfigured: Boolean(paymasterUrl),
  };

  if (!paymasterUrl) {
    response.message = 'PAYMASTER_URL not set.';
    return response;
  }

  const healthUrl = deriveHealthUrl(paymasterUrl);
  response.paymasterUrl = paymasterUrl;
  response.healthProbeUrl = healthUrl;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);

  try {
    const health = await fetch(healthUrl, { method: 'GET', signal: controller.signal });
    clearTimeout(timer);

    response.httpStatus = health.status;
    response.ok = health.ok;

    const text = await health.text();
    try {
      response.payload = JSON.parse(text);
    } catch {
      response.payload = text.slice(0, 500);
    }
  } catch (error) {
    clearTimeout(timer);
    response.ok = false;
    response.error = (error as Error).message;
  }

  const privateKey = asString(args.private_key) || config.privateKey;
  if (privateKey) {
    try {
      const smartWallet = await getSmartWalletAddress(
        privateKey as Hex,
        config.rpcUrl,
        config.networkHint
      );
      response.smartWalletAddress = smartWallet;
    } catch (error) {
      response.smartWalletError = (error as Error).message;
    }
  }

  return response;
}

async function handleMineEpoch(args: Record<string, unknown>) {
  const config = getConfig(args);
  const gasless = asBoolean(args.gasless) ?? (process.env.GASLESS === 'true');
  const maxAttempts = clamp(parseInteger(args.max_attempts) ?? 10_000_000, 1_000, 100_000_000);

  if (!config.privateKey) {
    return { error: 'Private key required. Provide private_key or set PRIVATE_KEY.' };
  }

  if (config.contractAddress === ZERO_ADDRESS) {
    return { error: 'Contract address missing/invalid. Provide contract or set CONTRACT_ADDRESS.' };
  }

  if (gasless && !config.paymasterUrl) {
    return { error: 'Gasless mode requested but PAYMASTER_URL is not configured.' };
  }

  let smartWallet: BoreSmartWallet | undefined;
  if (gasless && config.paymasterUrl) {
    smartWallet = new BoreSmartWallet({
      privateKey: config.privateKey as Hex,
      rpcUrl: config.rpcUrl,
      paymasterUrl: config.paymasterUrl,
      network: config.networkHint,
      contractAddress: config.contractAddress as Address,
    });
    await smartWallet.initialize();
  }

  const miner = new BoreAL8Miner({
    rpcUrl: config.rpcUrl,
    privateKey: config.privateKey,
    contractAddress: config.contractAddress,
    maxAttempts,
    smartWallet,
  });

  const result = await miner.mineEpoch();
  if (!result) {
    return {
      success: false,
      gasless,
      message: 'No valid proof submitted in this run (window closed or search exhausted).',
    };
  }

  return {
    success: true,
    gasless,
    epoch: result.epoch.toString(),
    anchorBlock: result.anchorBlock.toString(),
    nonce: result.nonce.toString(),
    y: result.y.toString(),
    leadingZeros: result.leadingZeros,
    proofHash: result.proofHash,
    message: `Mined epoch ${result.epoch} with ${result.leadingZeros} leading zeros.`,
  };
}

async function handleInitWallet(args: Record<string, unknown>) {
  const gasless = asBoolean(args.gasless) ?? false;
  const network = (asString(args.network) as Network | undefined) || 'sepolia';
  const rpcUrl = network === 'mainnet' ? 'https://mainnet.base.org' : 'https://sepolia.base.org';

  const wallet = ethers.Wallet.createRandom();
  const contractAddress = DEFAULT_ADDRESSES[network === 'mainnet' ? 8453 : 84532].boreAL8;

  const result: Record<string, unknown> = {
    address: wallet.address,
    privateKey: wallet.privateKey,
    network,
    rpcUrl,
    contract: contractAddress,
  };

  if (gasless) {
    try {
      const smartWalletAddress = await getSmartWalletAddress(
        wallet.privateKey as Hex,
        rpcUrl,
        network
      );
      result.smartWalletAddress = smartWalletAddress;
      result.note = 'Tokens mined in gasless mode are held at the smart-wallet address.';
    } catch (error) {
      result.smartWalletError = (error as Error).message;
    }
  }

  return result;
}

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const name = request.params.name;
  const args = (request.params.arguments ?? {}) as Record<string, unknown>;

  try {
    let result: unknown;

    switch (name) {
      case 'bore_contract_probe':
        result = await handleContractProbe(args);
        break;
      case 'bore_status':
        result = await handleStatus(args);
        break;
      case 'bore_stats':
        result = await handleStats(args);
        break;
      case 'bore_recent_events':
        result = await handleRecentEvents(args);
        break;
      case 'bore_balance':
        result = await handleBalance(args);
        break;
      case 'bore_gasless_health':
        result = await handleGaslessHealth(args);
        break;
      case 'bore_mine_epoch':
        result = await handleMineEpoch(args);
        break;
      case 'bore_init_wallet':
        result = await handleInitWallet(args);
        break;
      default:
        return {
          content: [{ type: 'text', text: `Unknown tool: ${name}` }],
          isError: true,
        };
    }

    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    };
  } catch (error) {
    return {
      content: [{ type: 'text', text: `Error: ${(error as Error).message}` }],
      isError: true,
    };
  }
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('BORE MCP Server running on stdio');
}

main().catch((error) => {
  console.error('Failed to start MCP server:', error);
  process.exit(1);
});
