#!/usr/bin/env node

import { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import { ethers } from 'ethers';
import * as fs from 'fs';
import * as path from 'path';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';

// Load .env from current directory
import 'dotenv/config';

import { BoreAL8Miner } from '../miner.js';
import { BoreSmartWallet, getSmartWalletAddress } from '../smartWallet.js';
import {
  DEFAULT_ADDRESSES,
  DEFAULT_RPC_URLS,
  DEFAULT_PAYMASTER_URL,
} from '../constants.js';
import {
  printHeader,
  formatBox,
  formatKeyValue,
  formatSection,
  formatSuccess,
  formatError,
  formatWarning,
  formatInfo,
} from '../ui.js';
import type { Address, Hex } from 'viem';

type Network = 'mainnet' | 'sepolia';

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

type CliOptions = Record<string, string | boolean | undefined>;

interface CliConfig {
  rpcUrl: string;
  privateKey?: string;
  contractAddress?: string;
  paymasterUrl?: string;
  batchSize: number;
  maxAttempts: number;
  gasless: boolean;
  logEverything: boolean;
  topupWarningMines: number;
  network: Network;
  maxFeePerGas?: number;
  maxPriorityFee?: number;
  logFile?: string;
  difficulty?: number;
  gasLimit?: number;
  autoCancelStuck?: boolean;
}

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

const BORE_DASHBOARD_ABI = [
  'function currentEpoch() view returns (uint256)',
  'function totalMined() view returns (uint256)',
  'function target() view returns (uint256)',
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
  'function balanceOf(address) view returns (uint256)',
] as const;

const VERSION = '0.2.0';

const HELP_HEADER = `
${chalk.cyan.bold('BORE Mining CLI')} ${chalk.gray(`v${VERSION}`)}
${chalk.gray('━'.repeat(50))}

${chalk.white('BORE is a miner-owned store of value secured by AL8 PoW.')}
${chalk.white('Hash-based, post-quantum-resistant mining on Base.')}
`;

const HELP_QUICK_START = `
${chalk.cyan.bold('QUICK START (Agent-Friendly)')}
${chalk.gray('─'.repeat(30))}

${chalk.yellow('1.')} Initialize a new wallet (creates .env file):
   ${chalk.green('npx bore-miner init')}

${chalk.yellow('2.')} Start continuous mining (gasless by default):
   ${chalk.green('npx bore-miner mine')}

${chalk.yellow('3.')} Check protocol status:
   ${chalk.green('npx bore-miner status')}
`;

const HELP_AGENT_GUIDE = `
${chalk.cyan.bold('AGENT INTEGRATION GUIDE')}
${chalk.gray('─'.repeat(30))}

${chalk.white('For AI agents and automated systems:')}

${chalk.yellow('Environment Variables (set in .env or shell):')}
  PRIVATE_KEY          Owner EOA private key (required for mining)
  RPC_URL              Base RPC endpoint (default: mainnet)
  GASLESS              true/false (default: true)
  PAYMASTER_URL        Custom paymaster URL (optional)
  LOG_EVERYTHING       true for pipe-friendly output

${chalk.yellow('Recommended Agent Workflow:')}
  1. Run ${chalk.green('bore-miner init --yes')} to auto-create wallet
  2. Run ${chalk.green('bore-miner mine --log-everything')} for parseable output
  3. Use ${chalk.green('bore-miner status')} to check epoch timing
  4. Use ${chalk.green('bore-miner balance')} to check earnings

${chalk.yellow('MCP Server (for tool-using agents):')}
  ${chalk.green('npx bore-miner-mcp')}
  Provides structured tools: bore_status, bore_stats, bore_mine_epoch, etc.

${chalk.yellow('Output Modes:')}
  ${chalk.gray('Default (TTY):')}    Live dashboard with progress bars
  ${chalk.gray('--log-everything:')} Line-by-line logs for piping/parsing
  ${chalk.gray('--log <file>:')}     Write detailed logs to file

${chalk.yellow('Exit Codes:')}
  0 = Success
  1 = Error (missing config, RPC failure, etc.)
`;

const HELP_DEFAULTS = `
${chalk.cyan.bold('DEFAULT CONFIGURATION')}
${chalk.gray('─'.repeat(30))}

  RPC URL:      ${chalk.white(DEFAULT_RPC_URLS.mainnet)}
  Network:      ${chalk.white('Base Mainnet')}
  Paymaster:    ${chalk.white(DEFAULT_PAYMASTER_URL)}
  Gas Mode:     ${chalk.white('Gasless (with self-pay fallback)')}
  Batch Size:   ${chalk.white('10,000 hashes')}
  Max Attempts: ${chalk.white('10,000,000 hashes per epoch')}
`;

const program = new Command();

program
  .name('bore-miner')
  .description('BORE mining CLI - agent-first, gasless by default, smart self-pay fallback')
  .version(VERSION)
  .addHelpText('before', HELP_HEADER)
  .addHelpText('after', HELP_QUICK_START + HELP_AGENT_GUIDE + HELP_DEFAULTS);

function parseBoolEnv(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  if (value.toLowerCase() === 'true') return true;
  if (value.toLowerCase() === 'false') return false;
  return undefined;
}

function detectNetworkFromRpc(rpcUrl: string): Network {
  if (rpcUrl.includes('mainnet') || rpcUrl.includes('8453')) {
    return 'mainnet';
  }
  return 'sepolia';
}

function detectContract(rpcUrl: string): string | undefined {
  const network = detectNetworkFromRpc(rpcUrl);
  const chainId = network === 'mainnet' ? 8453 : 84532;
  return DEFAULT_ADDRESSES[chainId].boreAL8;
}

function getConfig(options: CliOptions): CliConfig {
  const rpcUrl = (options.rpc as string) || process.env.RPC_URL || DEFAULT_RPC_URLS.mainnet;
  const network = ((options.network as Network | undefined) || detectNetworkFromRpc(rpcUrl));

  const envGasless = parseBoolEnv(process.env.GASLESS);
  const envLogEverything = parseBoolEnv(process.env.LOG_EVERYTHING);
  const envAutoCancel = parseBoolEnv(process.env.AUTO_CANCEL_STUCK);
  const topupWarningMines = parseInt(
    (options.topupWarningMines as string) || process.env.TOPUP_WARNING_MINES || '100',
    10
  );
  const gasless = options.selfPay === true
    ? false
    : options.gasless === true
      ? true
      : envGasless ?? true;

  const paymasterUrl = gasless
    ? ((options.paymaster as string) || process.env.PAYMASTER_URL || DEFAULT_PAYMASTER_URL)
    : ((options.paymaster as string) || process.env.PAYMASTER_URL);

  // Handle --log option: can be boolean (default file) or string (custom path)
  let logFile: string | undefined;
  if (options.log === true) {
    logFile = 'bore-miner.log';
  } else if (typeof options.log === 'string') {
    logFile = options.log;
  }

  return {
    rpcUrl,
    privateKey: (options.privateKey as string) || process.env.PRIVATE_KEY,
    contractAddress: (options.contract as string) || process.env.CONTRACT_ADDRESS || detectContract(rpcUrl),
    paymasterUrl,
    batchSize: parseInt((options.batchSize as string) || process.env.BATCH_SIZE || '10000', 10),
    maxAttempts: parseInt((options.maxAttempts as string) || process.env.MAX_ATTEMPTS || '10000000', 10),
    gasless,
    logEverything: options.logEverything === true || envLogEverything === true,
    topupWarningMines: Number.isFinite(topupWarningMines) && topupWarningMines > 0 ? topupWarningMines : 100,
    network,
    maxFeePerGas: (options.maxFee as string) || process.env.MAX_FEE_PER_GAS
      ? parseFloat((options.maxFee as string) || process.env.MAX_FEE_PER_GAS as string)
      : undefined,
    maxPriorityFee: (options.priorityFee as string) || process.env.MAX_PRIORITY_FEE
      ? parseFloat((options.priorityFee as string) || process.env.MAX_PRIORITY_FEE as string)
      : undefined,
    logFile,
    difficulty: options.difficulty ? parseInt(options.difficulty as string, 10) : undefined,
    gasLimit: options.gasLimit ? parseInt(options.gasLimit as string, 10) : 200000,
    autoCancelStuck: options.autoCancel === true || envAutoCancel === true,
  };
}

function chainIdForNetwork(network: Network): 8453 | 84532 {
  return network === 'mainnet' ? 8453 : 84532;
}

function formatBore(wei: bigint): string {
  return ethers.formatEther(wei);
}

function phaseFromEpoch(now: bigint, start: bigint, deadline: bigint, epochSeconds: bigint, finalized: boolean): string {
  const commitEnd = start + epochSeconds;
  if (finalized || now > deadline) return 'FINALIZED';
  if (now < start) return 'NOT_STARTED';
  if (now < commitEnd) return 'COMMIT';
  if (now <= deadline) return 'REVEAL';
  return 'WAITING';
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

async function promptBackup(wallet: { address: string; privateKey: string }, skipPrompt: boolean): Promise<boolean> {
  console.log(chalk.yellow('\nBack up this owner key now (controls your miner wallet):'));
  console.log(chalk.white(`Address: ${wallet.address}`));
  console.log(chalk.white(`Private Key: ${wallet.privateKey}`));

  if (skipPrompt || !process.stdin.isTTY) {
    return true;
  }

  const rl = createInterface({ input, output });
  try {
    const answer = await rl.question('Type BACKED_UP to continue: ');
    return answer.trim() === 'BACKED_UP';
  } finally {
    rl.close();
  }
}

/**
 * Initialize a new wallet and create .env file.
 */
program
  .command('init')
  .summary('Create wallet and config file')
  .description(`Initialize a new wallet and create .env configuration file.

${chalk.yellow('WHAT THIS DOES:')}
  1. Generates a new Ethereum wallet (private key + address)
  2. Computes the corresponding smart wallet address (for gasless mining)
  3. Creates a .env file with all necessary configuration

${chalk.yellow('IMPORTANT:')}
  Back up your private key! It controls your miner wallet and mined tokens.
  The smart wallet address is where tokens go in gasless mode.

${chalk.yellow('EXAMPLES:')}
  ${chalk.green('bore-miner init')}                    # Interactive init (prompts for backup)
  ${chalk.green('bore-miner init --yes')}              # Non-interactive (for agents)
  ${chalk.green('bore-miner init --self-pay')}         # Skip smart wallet, use EOA only
  ${chalk.green('bore-miner init --network mainnet')}  # Configure for Base mainnet`)
  .option('-r, --rpc <url>', 'RPC endpoint URL', DEFAULT_RPC_URLS.mainnet)
  .option('-n, --network <network>', 'Network: mainnet or sepolia', 'mainnet')
  .option('-p, --paymaster <url>', 'Paymaster URL for gas sponsorship', DEFAULT_PAYMASTER_URL)
  .option('--self-pay', 'Disable gasless mode, mine from owner EOA')
  .option('-f, --force', 'Overwrite existing .env file')
  .option('-y, --yes', 'Skip backup confirmation (for automated use)')
  .action(async (options) => {
    const envPath = path.resolve(process.cwd(), '.env');

    if (fs.existsSync(envPath) && !options.force) {
      console.log(chalk.yellow('.env already exists. Use --force to overwrite.'));
      console.log(chalk.gray(`Location: ${envPath}`));
      return;
    }

    const spinner = ora('Generating owner wallet...').start();
    const wallet = ethers.Wallet.createRandom();
    spinner.succeed('Owner wallet generated');

    const network = (options.network as Network) === 'sepolia' ? 'sepolia' : 'mainnet';
    const rpcUrl = (options.rpc as string) || DEFAULT_RPC_URLS[network];
    const gasless = options.selfPay !== true;

    const chainId = chainIdForNetwork(network);
    const contractAddress = DEFAULT_ADDRESSES[chainId]?.boreAL8 || ZERO_ADDRESS;
    const paymasterUrl = gasless ? ((options.paymaster as string) || DEFAULT_PAYMASTER_URL) : undefined;

    if (!(await promptBackup(wallet, options.yes === true))) {
      console.log(chalk.red('Aborted. Re-run init and back up your key before continuing.'));
      return;
    }

    let smartWalletAddress = '';
    if (gasless && paymasterUrl) {
      try {
        const spinner2 = ora('Computing smart wallet address...').start();
        smartWalletAddress = await getSmartWalletAddress(
          wallet.privateKey as Hex,
          rpcUrl,
          network
        );
        spinner2.succeed('Smart wallet address ready');
      } catch {
        console.log(chalk.yellow('Could not pre-compute smart wallet address (will derive at runtime).'));
      }
    }

    const envContent = `# BORE Miner Configuration
# Generated at ${new Date().toISOString()}

# Owner EOA private key (KEEP SECRET)
PRIVATE_KEY=${wallet.privateKey}

# Base RPC endpoint (default: mainnet, override for testnet)
RPC_URL=${rpcUrl}

# Mining mode (gasless uses paymaster, self-pay uses your ETH)
GASLESS=${gasless ? 'true' : 'false'}

# Paymaster URL (default: minebore.com, override for custom e.g. Coinbase)
${gasless && paymasterUrl ? `PAYMASTER_URL=${paymasterUrl}` : `# PAYMASTER_URL=${DEFAULT_PAYMASTER_URL}`}

# Mining parameters (optional)
# BATCH_SIZE=10000
# MAX_ATTEMPTS=10000000
# TOPUP_WARNING_MINES=100
# LOG_EVERYTHING=false
# AUTO_CANCEL_STUCK=false
`;

    fs.writeFileSync(envPath, envContent);

    console.log(formatSuccess('Wallet initialized successfully.'));
    console.log('');

    // Display wallet info in a formatted box
    const boxContent = [
      formatKeyValue('Owner EOA', wallet.address, 14),
    ];
    if (smartWalletAddress) {
      boxContent.push(formatKeyValue('Smart Wallet', smartWalletAddress, 14));
    }
    boxContent.push(formatKeyValue('Network', network, 14));
    boxContent.push(formatKeyValue('Gas Mode', gasless ? 'GASLESS' : 'SELF-PAY', 14));

    console.log(formatBox('New Wallet', boxContent, 'green'));

    if (smartWalletAddress) {
      console.log(chalk.gray('\nNote: Tokens mined in gasless mode are held by the smart wallet address.'));
    }

    console.log(chalk.gray(`\nConfig saved to: ${envPath}`));
    console.log(chalk.cyan('\nNext step: ') + chalk.white('bore-miner mine'));
  });

program
  .command('mine')
  .summary('Start continuous mining loop')
  .description(`Start continuous mining loop.

${chalk.yellow('MINING MODES:')}
  Gasless (default): Uses ERC-4337 smart wallet with paymaster sponsorship.
                     No ETH needed upfront. Falls back to self-pay if paymaster unavailable.
  Self-pay:          Direct transactions from EOA. Requires ETH for gas.

${chalk.yellow('MINING PHASES:')}
  COMMIT (0-60s):    Search for valid nonce, submit commitment hash
  REVEAL (60-90s):   Submit reveal to mint tokens

${chalk.yellow('EXAMPLES:')}
  ${chalk.green('bore-miner mine')}                           # Default gasless mining
  ${chalk.green('bore-miner mine --self-pay')}                # Force self-pay mode
  ${chalk.green('bore-miner mine --log output.log')}          # Log to file
  ${chalk.green('bore-miner mine --log-everything')}          # Verbose stdout for agents
  ${chalk.green('bore-miner mine --max-fee 0.01')}            # Set max gas price (gwei)`)
  .option('-r, --rpc <url>', `RPC endpoint URL`, DEFAULT_RPC_URLS.mainnet)
  .option('-n, --network <network>', 'Network: mainnet or sepolia')
  .option('-k, --private-key <key>', 'Owner private key (or PRIVATE_KEY env)')
  .option('-c, --contract <address>', 'BoreAL8 contract address')
  .option('-p, --paymaster <url>', 'Paymaster URL for gas sponsorship', DEFAULT_PAYMASTER_URL)
  .option('-g, --gasless', 'Force gasless mode (smart wallet + paymaster)')
  .option('--self-pay', 'Force self-pay mode from owner EOA')
  .option('-b, --batch-size <number>', 'Hashes per batch (default: 10000)', '10000')
  .option('-m, --max-attempts <number>', 'Max hash attempts per epoch (default: 10000000)', '10000000')
  .option('--topup-warning-mines <number>', 'Warn when self-pay runway below N epochs', '100')
  .option('--max-fee <gwei>', 'Max fee per gas in gwei (self-pay mode)')
  .option('--priority-fee <gwei>', 'Max priority fee in gwei (self-pay mode)')
  .option('--gas-limit <gas>', 'Gas limit for transactions (default: 200000)', '200000')
  .option('--auto-cancel', 'Auto-cancel stuck pending self-pay txs')
  .option('-d, --difficulty <zeros>', 'Min leading zero bits required (overrides contract target)')
  .option('--log [file]', 'Write detailed logs to file (default: bore-miner.log)')
  .option('--log-everything', 'Emit verbose logs to stdout (for piping/agents)')
  .action(async (options) => {
    const config = getConfig(options as CliOptions);

    if (!config.privateKey) {
      console.error(formatError('Private key required. Use -k or set PRIVATE_KEY in .env'));
      console.log(chalk.gray('Run `bore-miner init` to generate a wallet.'));
      process.exit(1);
    }

    const contractAddress = config.contractAddress || detectContract(config.rpcUrl);
    if (!contractAddress || contractAddress === ZERO_ADDRESS) {
      console.error(formatError('Contract address missing. Use -c or set CONTRACT_ADDRESS in .env'));
      process.exit(1);
    }

    // Print header for non-log-everything mode
    if (!config.logEverything) {
      printHeader(VERSION);
    }

    const spinner = ora('Initializing miner...').start();

    try {
      let smartWallet: BoreSmartWallet | null = null;
      let useGasless = config.gasless;

      if (useGasless && config.paymasterUrl) {
        try {
          smartWallet = new BoreSmartWallet({
            privateKey: config.privateKey as Hex,
            rpcUrl: config.rpcUrl,
            paymasterUrl: config.paymasterUrl,
            network: config.network,
            contractAddress: contractAddress as Address,
          });
          const walletInfo = await smartWallet.initialize();

          spinner.succeed('Smart wallet initialized');

          // Display wallet info in a box for visual appeal
          if (!config.logEverything) {
            console.log(formatBox('Wallet Configuration', [
              formatKeyValue('Owner EOA', walletInfo.ownerAddress, 16),
              formatKeyValue('Smart Wallet', walletInfo.smartWalletAddress, 16),
              formatKeyValue('Deployed', walletInfo.isDeployed ? 'Yes' : 'No (first tx)', 16),
              formatKeyValue('Mode', 'GASLESS', 16),
            ], 'green'));
          } else {
            console.log(formatInfo(`Owner EOA: ${walletInfo.ownerAddress}`));
            console.log(formatInfo(`Smart Wallet: ${walletInfo.smartWalletAddress}`));
            console.log(formatInfo(`Mode: GASLESS`));
          }
        } catch (error) {
          smartWallet = null;
          useGasless = false;
          spinner.warn('Gasless initialization failed, continuing in self-pay mode');
          console.log(formatWarning((error as Error).message));
        }
      } else if (useGasless && !config.paymasterUrl) {
        useGasless = false;
        spinner.warn('Gasless requested but no paymaster URL configured, using self-pay mode');
      } else {
        spinner.succeed('Miner initialized in self-pay mode');
      }

      // Show mining configuration
      if (!config.logEverything) {
        console.log(formatSection('Mining Configuration'));
        console.log(formatKeyValue('RPC', config.rpcUrl, 16));
        console.log(formatKeyValue('Contract', contractAddress, 16));
        console.log(formatKeyValue('Batch Size', config.batchSize.toLocaleString(), 16));
        console.log(formatKeyValue('Max Attempts', config.maxAttempts.toLocaleString(), 16));
        console.log(formatKeyValue('Tx Mode', useGasless ? 'GASLESS' : 'SELF-PAY', 16));
        if (config.logFile) {
          console.log(formatKeyValue('Log File', config.logFile, 16));
        }
        console.log('');
      }

      const miner = new BoreAL8Miner({
        rpcUrl: config.rpcUrl,
        privateKey: config.privateKey,
        contractAddress,
        paymasterUrl: config.paymasterUrl,
        batchSize: config.batchSize,
        maxAttempts: config.maxAttempts,
        logEverything: config.logEverything,
        topupWarningMines: config.topupWarningMines,
        maxFeePerGas: useGasless ? undefined : config.maxFeePerGas,
        maxPriorityFee: useGasless ? undefined : config.maxPriorityFee,
        smartWallet: smartWallet || undefined,
        logFile: config.logFile,
        difficulty: config.difficulty,
        autoCancelStuck: config.autoCancelStuck,
      });

      await miner.mine();
    } catch (error) {
      spinner.fail('Failed to initialize miner');
      console.error(formatError((error as Error).message));
      process.exit(1);
    }
  });

program
  .command('mine-epoch')
  .summary('Mine single epoch and exit')
  .description(`Mine a single epoch and exit. Useful for testing or cron jobs.

${chalk.yellow('PROCESS:')}
  1. Wait for commit window to open
  2. Search for valid nonce (grinding)
  3. Submit commitment during commit phase
  4. Wait for reveal window
  5. Submit reveal to mint tokens
  6. Exit

${chalk.yellow('EXIT CODES:')}
  0 = Successfully mined and revealed
  1 = Error or no valid proof found

${chalk.yellow('EXAMPLES:')}
  ${chalk.green('bore-miner mine-epoch')}                  # Mine one epoch
  ${chalk.green('bore-miner mine-epoch --log-everything')} # Verbose output for scripts`)
  .option('-r, --rpc <url>', 'RPC endpoint URL', DEFAULT_RPC_URLS.mainnet)
  .option('-n, --network <network>', 'Network: mainnet or sepolia')
  .option('-k, --private-key <key>', 'Owner private key (or PRIVATE_KEY env)')
  .option('-c, --contract <address>', 'BoreAL8 contract address')
  .option('-p, --paymaster <url>', 'Paymaster URL', DEFAULT_PAYMASTER_URL)
  .option('-g, --gasless', 'Force gasless mode')
  .option('--self-pay', 'Force self-pay mode')
  .option('-b, --batch-size <number>', 'Hashes per batch', '10000')
  .option('-m, --max-attempts <number>', 'Max hash attempts', '10000000')
  .option('--topup-warning-mines <number>', 'Warn when runway below N epochs', '100')
  .option('--max-fee <gwei>', 'Max fee per gas in gwei')
  .option('--priority-fee <gwei>', 'Max priority fee in gwei')
  .option('--gas-limit <gas>', 'Gas limit for transactions (default: 200000)', '200000')
  .option('--auto-cancel', 'Auto-cancel stuck pending self-pay txs')
  .option('--log [file]', 'Write detailed logs to file')
  .option('--log-everything', 'Verbose stdout output')
  .action(async (options) => {
    const config = getConfig(options as CliOptions);

    if (!config.privateKey) {
      console.error(chalk.red('Private key required. Use -k or set PRIVATE_KEY in .env'));
      process.exit(1);
    }

    const contractAddress = config.contractAddress || detectContract(config.rpcUrl);
    if (!contractAddress || contractAddress === ZERO_ADDRESS) {
      console.error(chalk.red('Contract address missing. Use -c or set CONTRACT_ADDRESS in .env'));
      process.exit(1);
    }

    const spinner = ora('Initializing miner...').start();

    try {
      let smartWallet: BoreSmartWallet | null = null;
      let useGasless = config.gasless;

      if (useGasless && config.paymasterUrl) {
        try {
          smartWallet = new BoreSmartWallet({
            privateKey: config.privateKey as Hex,
            rpcUrl: config.rpcUrl,
            paymasterUrl: config.paymasterUrl,
            network: config.network,
            contractAddress: contractAddress as Address,
          });
          await smartWallet.initialize();
          spinner.succeed('Smart wallet initialized');
        } catch (error) {
          smartWallet = null;
          useGasless = false;
          spinner.warn('Gasless init failed, mining this epoch with self-pay');
          console.log(chalk.yellow((error as Error).message));
        }
      } else {
        spinner.succeed('Miner initialized');
      }

      const miner = new BoreAL8Miner({
        rpcUrl: config.rpcUrl,
        privateKey: config.privateKey,
        contractAddress,
        paymasterUrl: config.paymasterUrl,
        batchSize: config.batchSize,
        maxAttempts: config.maxAttempts,
        logEverything: config.logEverything,
        topupWarningMines: config.topupWarningMines,
        maxFeePerGas: useGasless ? undefined : config.maxFeePerGas,
        maxPriorityFee: useGasless ? undefined : config.maxPriorityFee,
        smartWallet: smartWallet || undefined,
        logFile: config.logFile,
        difficulty: config.difficulty,
        autoCancelStuck: config.autoCancelStuck,
      });

      if (!config.logEverything) {
        console.log(formatSection('Mining Single Epoch'));
        console.log(formatKeyValue('Contract', contractAddress, 12));
        console.log(formatKeyValue('Mode', useGasless ? 'GASLESS' : 'SELF-PAY', 12));
        console.log('');
      }

      const result = await miner.mineEpoch();

      if (result) {
        console.log(formatSuccess('Mining completed successfully'));
        console.log(formatBox('Result', [
          formatKeyValue('Epoch', result.epoch.toString(), 14),
          formatKeyValue('Nonce', result.nonce.toString(), 14),
          formatKeyValue('Leading Zeros', result.leadingZeros.toString(), 14),
        ], 'green'));
      } else {
        console.log(formatWarning('No successful proof submitted in this run.'));
      }
    } catch (error) {
      spinner.fail('Mining failed');
      console.error(chalk.red((error as Error).message));
      process.exit(1);
    }
  });

program
  .command('status')
  .summary('Show current epoch status')
  .description(`Display current epoch phase, timers, and minted totals.

${chalk.yellow('OUTPUT INCLUDES:')}
  - Current epoch number
  - Mining phase (COMMIT, REVEAL, or FINALIZED)
  - Time remaining in current phase
  - Solve count and tokens minted this epoch
  - Total tokens mined across all epochs

${chalk.yellow('USEFUL FOR AGENTS:')}
  Use this to determine optimal mining timing.
  COMMIT phase (0-60s): Submit commitment hash
  REVEAL phase (60-90s): Submit reveal to mint

${chalk.yellow('EXAMPLES:')}
  ${chalk.green('bore-miner status')}                     # Check current status
  ${chalk.green('bore-miner status --rpc <custom>')}      # Use custom RPC`)
  .option('-r, --rpc <url>', 'RPC endpoint URL', DEFAULT_RPC_URLS.mainnet)
  .option('-c, --contract <address>', 'BoreAL8 contract address')
  .action(async (options) => {
    const config = getConfig(options as CliOptions);
    const contractAddress = config.contractAddress || detectContract(config.rpcUrl);

    if (!contractAddress || contractAddress === ZERO_ADDRESS) {
      console.error(chalk.red('Contract address missing. Use -c or set CONTRACT_ADDRESS in .env'));
      process.exit(1);
    }

    const spinner = ora('Fetching status...').start();

    try {
      const provider = new ethers.JsonRpcProvider(config.rpcUrl);
      const contract = new ethers.Contract(contractAddress, BORE_DASHBOARD_ABI, provider);

      const [latestBlock, currentEpoch] = await Promise.all([
        provider.getBlock('latest'),
        contract.currentEpoch() as Promise<bigint>,
      ]);

      const [epochInfo, epochSeconds, epochMinted, totalMined] = await Promise.all([
        contract.getEpochInfo(currentEpoch) as Promise<[string, bigint, bigint, bigint, bigint, boolean]>,
        contract.EPOCH_SECONDS() as Promise<bigint>,
        contract.epochMinted(currentEpoch) as Promise<bigint>,
        contract.totalMined() as Promise<bigint>,
      ]);

      spinner.stop();

      const [challenge, epochTarget, startTime, deadline, solveCount, finalized] = epochInfo;
      const now = BigInt(latestBlock?.timestamp ?? Math.floor(Date.now() / 1000));
      const phase = phaseFromEpoch(now, startTime, deadline, epochSeconds, finalized);
      const commitEnd = startTime + epochSeconds;

      const commitRemaining = now < commitEnd ? Number(commitEnd - now) : 0;
      const revealRemaining = now < deadline ? Number(deadline - now) : 0;

      // Determine phase color
      const phaseColor = phase === 'COMMIT' ? chalk.green : phase === 'REVEAL' ? chalk.cyan : chalk.gray;

      console.log(formatSection('Protocol Status'));
      console.log(formatKeyValue('Epoch', chalk.bold(currentEpoch.toString()), 18));
      console.log(formatKeyValue('Phase', phaseColor(phase), 18));

      if (phase === 'COMMIT') {
        console.log(formatKeyValue('Commit closes in', chalk.yellow(`${commitRemaining}s`), 18));
      } else if (phase === 'REVEAL') {
        console.log(formatKeyValue('Reveal closes in', chalk.yellow(`${revealRemaining}s`), 18));
      }

      console.log(formatKeyValue('Solve count', solveCount.toString(), 18));
      console.log(formatKeyValue('Epoch minted', `${formatBore(epochMinted)} BORE`, 18));
      console.log(formatKeyValue('Total mined', `${formatBore(totalMined)} BORE`, 18));

      console.log(formatSection('Technical Details'));
      console.log(formatKeyValue('Challenge', chalk.gray(challenge.slice(0, 18) + '...'), 18));
      console.log(formatKeyValue('Target', chalk.gray('0x' + epochTarget.toString(16).slice(0, 12) + '...'), 18));
      console.log(formatKeyValue('Contract', chalk.gray(contractAddress), 18));
    } catch (error) {
      spinner.fail('Failed to fetch status');
      console.error(chalk.red((error as Error).message));
      process.exit(1);
    }
  });

program
  .command('stats')
  .description('Show chain-level tokenomics and burn counters (RPC-only)')
  .option('-r, --rpc <url>', `RPC URL (default: ${DEFAULT_RPC_URLS.mainnet})`)
  .option('-c, --contract <address>', 'BoreAL8 contract address')
  .action(async (options) => {
    const config = getConfig(options as CliOptions);
    const contractAddress = config.contractAddress || detectContract(config.rpcUrl);

    if (!contractAddress || contractAddress === ZERO_ADDRESS) {
      console.error(chalk.red('Contract address missing. Use -c or set CONTRACT_ADDRESS in .env'));
      process.exit(1);
    }

    const spinner = ora('Fetching stats...').start();

    try {
      const provider = new ethers.JsonRpcProvider(config.rpcUrl);
      const contract = new ethers.Contract(contractAddress, BORE_DASHBOARD_ABI, provider);

      const [latestBlock, currentEpoch, totalMined, maxSupply, globalTarget] = await Promise.all([
        provider.getBlock('latest'),
        contract.currentEpoch() as Promise<bigint>,
        contract.totalMined() as Promise<bigint>,
        contract.MAX_SUPPLY() as Promise<bigint>,
        contract.getFunction('target').staticCall() as Promise<bigint>,
      ]);

      const [
        currentEpochMinted,
        currentEpochSolves,
        currentEpochTarget,
        epochSeconds,
        revealGraceSeconds,
        genesisTime,
        initialRateWeiPerSec,
        halvingIntervalSeconds,
        halvings,
      ] = await Promise.all([
        contract.epochMinted(currentEpoch) as Promise<bigint>,
        contract.epochSolveCount(currentEpoch) as Promise<bigint>,
        contract.epochTarget(currentEpoch) as Promise<bigint>,
        contract.EPOCH_SECONDS() as Promise<bigint>,
        contract.REVEAL_GRACE_SECONDS() as Promise<bigint>,
        contract.genesisTime() as Promise<bigint>,
        contract.INITIAL_RATE_WEI_PER_SEC() as Promise<bigint>,
        contract.HALVING_INTERVAL_SECONDS() as Promise<bigint>,
        contract.HALVINGS() as Promise<bigint>,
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

      const now = BigInt(latestBlock?.timestamp ?? Math.floor(Date.now() / 1000));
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

      spinner.stop();

      console.log(chalk.blue('\n=== BoreAL8 Chain Stats ==='));
      console.log(`RPC: ${chalk.gray(config.rpcUrl)}`);
      console.log(`Contract: ${chalk.gray(contractAddress)}`);
      console.log(`Current epoch: ${chalk.yellow(currentEpoch.toString())}`);
      console.log(`Total mined: ${chalk.yellow(formatBore(totalMined))} BORE`);
      console.log(`Max supply: ${chalk.yellow(formatBore(maxSupply))} BORE`);
      console.log(`Current target: ${chalk.gray('0x' + effectiveCurrentEpochTarget.toString(16))}`);
      console.log(`Current epoch solves: ${chalk.yellow(currentEpochSolves.toString())}`);
      console.log(`Current epoch cap: ${chalk.yellow(formatBore(currentEpochCap))} BORE`);
      console.log(`Current epoch minted: ${chalk.yellow(formatBore(currentEpochMinted))} BORE`);
      console.log(`Current epoch remaining: ${chalk.yellow(formatBore(currentEpochRemaining))} BORE`);
      console.log(`Theoretical minted-to-date: ${chalk.yellow(formatBore(theoreticalToDate))} BORE`);
      console.log(`Unminted-to-date: ${chalk.yellow(formatBore(unmintedToDate))} BORE`);
      console.log(`Permanently burned (finalized epochs): ${chalk.yellow(formatBore(permanentlyBurned))} BORE`);
    } catch (error) {
      spinner.fail('Failed to fetch stats');
      console.error(chalk.red((error as Error).message));
      process.exit(1);
    }
  });

program
  .command('balance')
  .summary('Show wallet balances')
  .description(`Display ETH and BORE balances for owner and smart wallet.

${chalk.yellow('SHOWS:')}
  - Owner EOA ETH balance (for self-pay gas)
  - Owner EOA BORE balance
  - Smart wallet BORE balance (if gasless mode configured)

${chalk.yellow('EXAMPLES:')}
  ${chalk.green('bore-miner balance')}                   # Check balances`)
  .option('-r, --rpc <url>', 'RPC endpoint URL', DEFAULT_RPC_URLS.mainnet)
  .option('-n, --network <network>', 'Network: mainnet or sepolia')
  .option('-k, --private-key <key>', 'Owner private key (or PRIVATE_KEY env)')
  .option('-c, --contract <address>', 'BoreAL8 contract address')
  .option('-p, --paymaster <url>', 'Paymaster URL', DEFAULT_PAYMASTER_URL)
  .action(async (options) => {
    const config = getConfig(options as CliOptions);

    if (!config.privateKey) {
      console.error(chalk.red('Private key required. Use -k or set PRIVATE_KEY in .env'));
      process.exit(1);
    }

    const contractAddress = config.contractAddress || detectContract(config.rpcUrl);

    if (!contractAddress || contractAddress === ZERO_ADDRESS) {
      console.error(chalk.red('Contract address missing. Use -c or set CONTRACT_ADDRESS in .env'));
      process.exit(1);
    }

    const spinner = ora('Fetching balances...').start();

    try {
      const provider = new ethers.JsonRpcProvider(config.rpcUrl);
      const wallet = new ethers.Wallet(config.privateKey, provider);
      const contract = new ethers.Contract(contractAddress, BORE_DASHBOARD_ABI, provider);

      const [ethBalance, ownerBoreBalance] = await Promise.all([
        provider.getBalance(wallet.address),
        contract.balanceOf(wallet.address) as Promise<bigint>,
      ]);

      let smartWalletAddress: string | null = null;
      let smartWalletBoreBalance = 0n;

      if (config.paymasterUrl) {
        try {
          smartWalletAddress = await getSmartWalletAddress(
            config.privateKey as Hex,
            config.rpcUrl,
            config.network
          );
          smartWalletBoreBalance = await withRetry(() => contract.balanceOf(smartWalletAddress) as Promise<bigint>);
        } catch {
          smartWalletAddress = null;
        }
      }

      spinner.stop();

      const ownerContent = [
        formatKeyValue('Address', wallet.address, 12),
        formatKeyValue('ETH', `${ethers.formatEther(ethBalance)} ETH`, 12),
        formatKeyValue('BORE', `${formatBore(ownerBoreBalance)} BORE`, 12),
      ];

      console.log(formatBox('Owner EOA', ownerContent, 'cyan'));

      if (smartWalletAddress) {
        const smartContent = [
          formatKeyValue('Address', smartWalletAddress, 12),
          formatKeyValue('BORE', `${formatBore(smartWalletBoreBalance)} BORE`, 12),
        ];
        console.log(formatBox('Smart Wallet', smartContent, 'green'));
      }

      if (ethBalance === 0n) {
        console.log('');
        console.log(formatWarning('Owner EOA has 0 ETH. Self-pay fallback will fail until funded.'));
      }
    } catch (error) {
      spinner.fail('Failed to fetch balances');
      console.error(chalk.red((error as Error).message));
      process.exit(1);
    }
  });

program.parse();
