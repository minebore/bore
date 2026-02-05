/**
 * Smart Wallet support for gasless mining via ERC-4337
 *
 * Agents can create a smart wallet controlled by their private key,
 * then use a paymaster to sponsor gas for mining transactions.
 */

import {
  createPublicClient,
  createWalletClient,
  http,
  encodeFunctionData,
  parseAbi,
  type Hex,
  type Address,
  type Chain,
  type PublicClient,
  type TransactionReceipt,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia, base } from 'viem/chains';
import {
  createSmartAccountClient,
  type SmartAccountClient,
} from 'permissionless';
import {
  toSimpleSmartAccount,
} from 'permissionless/accounts';
import {
  createPimlicoClient,
} from 'permissionless/clients/pimlico';
import { entryPoint06Address, type SmartAccount } from 'viem/account-abstraction';

import { BORE_AL8_ABI } from './constants.js';

// Parse the human-readable ABI into viem-compatible format
const PARSED_ABI = parseAbi(BORE_AL8_ABI);

// Simple Account Factory for Base (compatible with Coinbase paymaster)
// From Base cookbook: https://docs.base.org/cookbook/go-gasless
const SIMPLE_ACCOUNT_FACTORY_ADDRESS = '0x15Ba39375ee2Ab563E8873C8390be6f2E2F50232' as Address;

export interface SmartWalletConfig {
  /** Owner's private key (controls the smart wallet) */
  privateKey: Hex;
  /** RPC URL for the chain */
  rpcUrl: string;
  /** Paymaster URL (your proxy or direct bundler) */
  paymasterUrl: string;
  /** Chain: 'mainnet' or 'sepolia' */
  network?: 'mainnet' | 'sepolia';
  /** BoreAL8 contract address */
  contractAddress: Address;
}

export interface SmartWalletInfo {
  /** The owner's EOA address (signer) */
  ownerAddress: Address;
  /** The smart wallet's address (counterfactual - may not be deployed yet) */
  smartWalletAddress: Address;
  /** Whether the smart wallet is already deployed */
  isDeployed: boolean;
}

/**
 * Smart Wallet client for gasless BORE mining
 */
export class BoreSmartWallet {
  private publicClient: PublicClient;
  private smartAccountClient: SmartAccountClient | null = null;
  private smartAccount: SmartAccount | null = null;
  private config: SmartWalletConfig;
  private chain: Chain;

  constructor(config: SmartWalletConfig) {
    this.config = config;
    this.chain = config.network === 'mainnet' ? base : baseSepolia;

    this.publicClient = createPublicClient({
      chain: this.chain,
      transport: http(config.rpcUrl),
    });
  }

  /**
   * Initialize the smart wallet (creates account client)
   */
  async initialize(): Promise<SmartWalletInfo> {
    const owner = privateKeyToAccount(this.config.privateKey);

    // Create the smart account (counterfactual - doesn't deploy yet)
    this.smartAccount = await toSimpleSmartAccount({
      client: this.publicClient,
      owner,
      entryPoint: {
        address: entryPoint06Address,
        version: '0.6',
      },
      factoryAddress: SIMPLE_ACCOUNT_FACTORY_ADDRESS,
    });

    // Create paymaster client pointing to our proxy
    const paymasterClient = createPimlicoClient({
      transport: http(this.config.paymasterUrl),
      entryPoint: {
        address: entryPoint06Address,
        version: '0.6',
      },
    });

    // Create the smart account client with paymaster sponsorship
    this.smartAccountClient = createSmartAccountClient({
      account: this.smartAccount,
      chain: this.chain,
      bundlerTransport: http(this.config.paymasterUrl),
      paymaster: paymasterClient,
    });

    // Check if already deployed
    const code = await this.publicClient.getBytecode({
      address: this.smartAccount.address,
    });
    const isDeployed = !!code && code !== '0x';

    return {
      ownerAddress: owner.address,
      smartWalletAddress: this.smartAccount.address,
      isDeployed,
    };
  }

  /**
   * Get the smart wallet address (can be called before deployment)
   */
  getAddress(): Address {
    if (!this.smartAccount) {
      throw new Error('Smart wallet not initialized. Call initialize() first.');
    }
    return this.smartAccount.address;
  }

  /**
   * Send a sponsored transaction to the BoreAL8 contract
   */
  async sendTransaction(
    functionName: string,
    args: unknown[]
  ): Promise<Hex> {
    if (!this.smartAccountClient || !this.smartAccount) {
      throw new Error('Smart wallet not initialized. Call initialize() first.');
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const callData = encodeFunctionData({
      abi: PARSED_ABI,
      functionName: functionName as any,
      args: args as any,
    });

    // Send via the smart account client (paymaster sponsors gas)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const txHash = await (this.smartAccountClient as any).sendTransaction({
      account: this.smartAccount,
      chain: this.chain,
      to: this.config.contractAddress,
      data: callData,
      value: 0n,
    });

    return txHash as Hex;
  }

  /**
   * Wait for a transaction to be confirmed
   */
  async waitForTransaction(txHash: Hex): Promise<TransactionReceipt> {
    return this.publicClient.waitForTransactionReceipt({ hash: txHash });
  }

  /**
   * Call commit() to submit a commitment (sponsored)
   */
  async commit(commitment: Hex, anchorBlock: bigint, sponsor: Address): Promise<Hex> {
    console.log('Calling commit() via smart wallet (sponsored)...');
    return this.sendTransaction('commit', [commitment, anchorBlock, sponsor]);
  }

  /**
   * Call reveal() to reveal and mint (sponsored)
   */
  async reveal(
    epoch: bigint,
    nonce: bigint,
    secret: Hex
  ): Promise<Hex> {
    console.log('Calling reveal() via smart wallet (sponsored)...');
    return this.sendTransaction('reveal', [
      epoch,
      nonce,
      secret,
    ]);
  }
}

/**
 * Get the predicted smart wallet address for a given owner key
 * (without initializing the full client)
 */
export async function getSmartWalletAddress(
  privateKey: Hex,
  rpcUrl: string,
  network: 'mainnet' | 'sepolia' = 'sepolia'
): Promise<Address> {
  const chain = network === 'mainnet' ? base : baseSepolia;
  const publicClient = createPublicClient({
    chain,
    transport: http(rpcUrl),
  });

  const owner = privateKeyToAccount(privateKey);

  const smartAccount = await toSimpleSmartAccount({
    client: publicClient,
    owner,
    entryPoint: {
      address: entryPoint06Address,
      version: '0.6',
    },
    factoryAddress: SIMPLE_ACCOUNT_FACTORY_ADDRESS,
  });

  return smartAccount.address;
}
