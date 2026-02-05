import { ethers } from 'ethers';
import { AL8_K, AL8_N_MASK, AL8_M1, AL8_M2 } from './constants.js';

const U256_MASK = (1n << 256n) - 1n;

/**
 * Pure JavaScript implementation of AL8 (Keccak-based).
 *
 * @param challenge - bytes32 challenge (hex string)
 * @param miner - miner address (hex string)
 * @param nonce - nonce to test
 * @param epoch - epoch number
 * @returns y output (uint256)
 */
export function al8(challenge: string, miner: string, nonce: bigint, epoch: bigint): bigint {
  const e = ethers.keccak256(
    ethers.solidityPacked(
      ['bytes32', 'address', 'uint256', 'uint256', 'bytes32', 'bytes32'],
      [challenge, miner, nonce, epoch, AL8_M1, AL8_M2]
    )
  );

  let acc = 0n;
  for (let i = 0; i < AL8_K; i++) {
    const seed = ethers.keccak256(
      ethers.solidityPacked(['bytes32', 'uint256'], [e, i])
    );
    const idx = BigInt(seed) & BigInt(AL8_N_MASK);
    const r = ethers.keccak256(
      ethers.solidityPacked(
        ['uint256', 'uint256', 'bytes32', 'bytes32', 'bytes32'],
        [idx, epoch, challenge, AL8_M1, AL8_M2]
      )
    );
    acc = (acc + BigInt(r)) & U256_MASK;
  }

  const y = ethers.keccak256(
    ethers.solidityPacked(['uint256', 'bytes32', 'address'], [acc, e, miner])
  );

  return BigInt(y);
}

/**
 * Count leading zero bits in a hex string (without 0x prefix or with).
 */
export function countLeadingZeros(hexStr: string): number {
  const clean = hexStr.startsWith('0x') ? hexStr.slice(2) : hexStr;
  let zeros = 0;

  for (const char of clean) {
    const nibble = parseInt(char, 16);
    if (nibble === 0) {
      zeros += 4;
    } else {
      // Count leading zeros in the nibble
      if (nibble < 0x8) zeros += 1;
      if (nibble < 0x4) zeros += 1;
      if (nibble < 0x2) zeros += 1;
      if (nibble < 0x1) zeros += 1;
      break;
    }
  }

  return zeros;
}
