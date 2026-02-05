// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "solmate/tokens/ERC20.sol";

/// @title BORE (PQ PoW, AL8, No-Roll)
/// @notice Miners commit to a nonce/secret and reveal; challenge is derived from a recent blockhash.
/// @dev Challenge: keccak256(anchorId, epoch, blockhash(anchorBlock)) where anchorBlock is recent (<= 256 blocks).
/// @dev No global roll; epochs are derived from genesisTime timestamps.
contract BoreAL8 is ERC20 {
    /*//////////////////////////////////////////////////////////////
                                CONSTANTS
    //////////////////////////////////////////////////////////////*/

    // Epoch timing
    uint256 public constant EPOCH_SECONDS = 60;
    uint256 public constant REVEAL_GRACE_SECONDS = 30; // 30 seconds

    // Recent blockhash window
    uint256 public constant ANCHOR_WINDOW = 256;

    // Supply cap
    uint256 public constant MAX_SUPPLY = 21_000_000 ether;

    // Halving schedule over ~200 years
    uint256 public constant HALVINGS = 64;
    uint256 public constant YEAR_SECONDS = 31_557_600; // 365.25 days
    uint256 public constant YEARS = 200;
    uint256 public constant TOTAL_SECONDS = YEAR_SECONDS * YEARS;
    uint256 public constant HALVING_INTERVAL_SECONDS = TOTAL_SECONDS / HALVINGS; // ~3.125 years

    // Initial emission rate (wei per second)
    uint256 public constant INITIAL_RATE_WEI_PER_SEC = MAX_SUPPLY / (2 * HALVING_INTERVAL_SECONDS);

    // Difficulty bounds (lower = harder)
    uint256 public constant MIN_TARGET = 2 ** 200;
    uint256 public constant MAX_TARGET = 2 ** 255;

    // Baseline target solves per epoch (used for reward sizing + retargeting floor)
    uint256 public constant TARGET_SOLVES_PER_EPOCH = 10;
    uint256 public constant MAX_TARGET_SOLVES_PER_EPOCH = 200;
    uint256 public constant TARGET_SOLVES_DIVISOR = 8; // target ≈ active commits / 8
    uint256 public constant TARGET_LOOKBACK_EPOCHS = 5;
    uint256 public constant FINALIZATION_LAG_EPOCHS = 1 + (REVEAL_GRACE_SECONDS / EPOCH_SECONDS);
    uint256 public constant FAST_EASE_MIN_GAP_EPOCHS = 30;
    uint256 public constant FAST_EASE_MAX_STEPS = 8;

    // Retarget behavior
    uint256 public constant EASE_NUM = 5; // +25% when low
    uint256 public constant EASE_DEN = 4;
    uint256 public constant HARDEN_NUM = 4; // -20% when high
    uint256 public constant HARDEN_DEN = 5;

    // Score from leading zeros (used only to scale reward)
    uint256 public constant MAX_SCORE_LZ = 20;

    // Prefilter for miner-side optimization (off-chain only, not enforced on-chain)
    uint256 public constant PREFILTER_DIVISOR = 256;

    // Sponsor cut for gasless mining (basis points, 1000 = 10%)
    uint256 public constant SPONSOR_CUT_BPS = 1000;
    uint256 public constant BPS_DENOMINATOR = 10000;

    // AL8 parameters (EVM-friendly)
    uint256 public constant AL8_K = 8;
    uint256 public constant AL8_N = 1 << 20; // 1,048,576
    uint256 public constant AL8_N_MASK = AL8_N - 1;

    // Fixed salts (32 bytes each) used to domain-separate hashes
    bytes32 public constant AL8_M1 = 0x6175746f6c796b6f732d6c6974652d6d312d736565642d303030303030303030;
    bytes32 public constant AL8_M2 = 0x6175746f6c796b6f732d6c6974652d6d322d736565642d303030303030303030;

    /*//////////////////////////////////////////////////////////////
                                 STATE
    //////////////////////////////////////////////////////////////*/

    /// @notice Genesis time used for epoch numbering.
    uint256 public immutable genesisTime;

    /// @notice Seed for blockhash-based challenge.
    bytes32 public immutable anchorId;

    /// @notice Beneficiary for sponsored mining (receives SPONSOR_CUT_BPS of rewards)
    address public immutable sponsorBeneficiary;

    /// @notice Current target (used for new epochs).
    uint256 public target;

    /// @notice Total minted
    uint256 public totalMined;

    /// @notice Last epoch used for retargeting.
    uint256 public lastRetargetEpoch;

    struct MinerState {
        bytes32 commitment;
        uint256 packed; // epoch (low 32 bits) | anchorBlock (next 64 bits) | revealed flag | sponsored flag
    }

    mapping(address => MinerState) private minerStateByAddr;

    // Packed epoch data: target (slot N), stats (slot N+1)
    // Stats packing: commitCount (64 bits) | solveCount (64 bits) | minted (128 bits)
    mapping(uint256 => uint256) public epochTarget;
    mapping(uint256 => uint256) private epochStats; // packed: commits | solves | minted

    uint256 private constant MINER_EPOCH_BITS = 32;
    uint256 private constant MINER_EPOCH_MASK = (1 << MINER_EPOCH_BITS) - 1;
    uint256 private constant MINER_ANCHOR_BITS = 64;
    uint256 private constant MINER_ANCHOR_MASK = (1 << MINER_ANCHOR_BITS) - 1;
    uint256 private constant MINER_ANCHOR_SHIFT = MINER_EPOCH_BITS;
    uint256 private constant MINER_REVEALED_BIT = 1 << (MINER_ANCHOR_SHIFT + MINER_ANCHOR_BITS);
    uint256 private constant MINER_SPONSORED_BIT = 1 << (MINER_ANCHOR_SHIFT + MINER_ANCHOR_BITS + 1);

    // Epoch stats packing constants
    uint256 private constant STATS_COMMITS_MASK = (1 << 64) - 1;
    uint256 private constant STATS_SOLVES_SHIFT = 64;
    uint256 private constant STATS_SOLVES_MASK = (1 << 64) - 1;
    uint256 private constant STATS_MINTED_SHIFT = 128;

    /*//////////////////////////////////////////////////////////////
                                 EVENTS
    //////////////////////////////////////////////////////////////*/

    event Commit(uint256 indexed epoch, address indexed miner, bytes32 commitment, uint256 anchorBlock);
    event SponsoredCommit(uint256 indexed epoch, address indexed miner, bytes32 commitment, uint256 anchorBlock, address sponsor);
    event Reveal(
        uint256 indexed epoch,
        address indexed miner,
        uint256 nonce,
        uint256 y,
        bytes32 proofHash,
        uint256 leadingZeros,
        uint256 reward
    );
    event SponsoredReveal(
        uint256 indexed epoch,
        address indexed miner,
        uint256 nonce,
        uint256 y,
        bytes32 proofHash,
        uint256 leadingZeros,
        uint256 minerReward,
        address sponsor,
        uint256 sponsorReward
    );
    event EpochFinalized(uint256 indexed epoch, uint256 solves, uint256 nextTarget);

    /*//////////////////////////////////////////////////////////////
                                 ERRORS
    //////////////////////////////////////////////////////////////*/

    error CommitClosed();
    error RevealNotOpen();
    error RevealClosed();
    error AlreadyCommitted();
    error NotCommitted();
    error BadCommit();
    error AlreadyRevealed();
    error AlreadyParticipated();
    error EpochCapReached();
    error NotSponsored();
    error IsSponsored();

    error PoWFail();
    error MaxSupplyReached();
    error BadAnchorBlock();

    /*//////////////////////////////////////////////////////////////
                               CONSTRUCTOR
    //////////////////////////////////////////////////////////////*/

    constructor() ERC20("BORE", "BORE", 18) {
        genesisTime = _alignTime(block.timestamp);
        anchorId = keccak256(abi.encodePacked(block.prevrandao, block.number, block.timestamp, address(this)));
        sponsorBeneficiary = msg.sender; // Deployer receives sponsor cut

        // Start very easy; retarget adapts.
        target = 2 ** 252;
        epochTarget[0] = target;
        lastRetargetEpoch = 0;
    }

    /*//////////////////////////////////////////////////////////////
                              TOKEN METADATA
    //////////////////////////////////////////////////////////////*/

    /// @notice Returns the contract-level metadata URI (ERC-7572)
    function contractURI() external pure returns (string memory) {
        return "https://www.minebore.com/metadata.json";
    }

    /*//////////////////////////////////////////////////////////////
                              EPOCH HELPERS
    //////////////////////////////////////////////////////////////*/

    function currentEpoch() public view returns (uint256) {
        if (block.timestamp <= genesisTime) return 0;
        return (block.timestamp - genesisTime) / EPOCH_SECONDS;
    }

    function epochStart(uint256 epoch) public view returns (uint256) {
        return genesisTime + epoch * EPOCH_SECONDS;
    }

    function epochDeadline(uint256 epoch) public view returns (uint256) {
        return epochStart(epoch) + EPOCH_SECONDS + REVEAL_GRACE_SECONDS;
    }

    function _alignTime(uint256 t) internal pure returns (uint256) {
        return (t / EPOCH_SECONDS) * EPOCH_SECONDS;
    }

    /// @notice Compute the epoch challenge from a recent blockhash.
    function challengeFor(uint256 epoch, uint256 anchorBlock) public view returns (bytes32) {
        if (anchorBlock >= block.number) return bytes32(0);
        bytes32 bh = blockhash(anchorBlock);
        if (bh == bytes32(0)) return bytes32(0);
        return keccak256(abi.encodePacked(anchorId, epoch, bh));
    }

    /// @notice Get current epoch info for miners (challenge uses block.number-1 as a default).
    function getEpochInfo(uint256 epoch)
        external
        view
        returns (
            bytes32 challenge,
            uint256 epochTargetValue,
            uint256 startTime,
            uint256 deadline,
            uint256 solveCount,
            bool finalized
        )
    {
        startTime = epochStart(epoch);
        deadline = startTime + EPOCH_SECONDS + REVEAL_GRACE_SECONDS;
        solveCount = epochSolveCount(epoch);
        finalized = block.timestamp > deadline;

        uint256 anchorBlock = block.number > 0 ? block.number - 1 : 0;
        challenge = challengeFor(epoch, anchorBlock);
        epochTargetValue = epochTarget[epoch] == 0 ? target : epochTarget[epoch];
    }

    /*//////////////////////////////////////////////////////////////
                          EPOCH STATS ACCESSORS
    //////////////////////////////////////////////////////////////*/

    function epochCommitCount(uint256 epoch) public view returns (uint256) {
        return epochStats[epoch] & STATS_COMMITS_MASK;
    }

    function epochSolveCount(uint256 epoch) public view returns (uint256) {
        return (epochStats[epoch] >> STATS_SOLVES_SHIFT) & STATS_SOLVES_MASK;
    }

    function epochMinted(uint256 epoch) public view returns (uint256) {
        return epochStats[epoch] >> STATS_MINTED_SHIFT;
    }

    function _incrementCommitCount(uint256 epoch) internal {
        epochStats[epoch] += 1; // commits are in low bits, simple increment
    }

    function _incrementSolveCount(uint256 epoch) internal {
        epochStats[epoch] += (1 << STATS_SOLVES_SHIFT);
    }

    function _addMinted(uint256 epoch, uint256 amount) internal {
        epochStats[epoch] += (amount << STATS_MINTED_SHIFT);
    }

    /*//////////////////////////////////////////////////////////////
                              COMMIT/REVEAL
    //////////////////////////////////////////////////////////////*/

    /// @notice Commit for the current epoch (self-pay, no sponsor cut)
    /// @dev commitment = keccak256(nonce || secret || y || miner || epoch || anchorBlock)
    function commit(bytes32 commitment, uint256 anchorBlock) external {
        uint256 ep = currentEpoch();
        uint256 start = epochStart(ep);
        if (block.timestamp >= start + EPOCH_SECONDS) revert CommitClosed();

        if (commitment == bytes32(0)) revert BadCommit();
        if (anchorBlock >= block.number) revert BadAnchorBlock();
        if (block.number - anchorBlock > ANCHOR_WINDOW) revert BadAnchorBlock();
        if (blockhash(anchorBlock) == bytes32(0)) revert BadAnchorBlock();

        MinerState storage st = minerStateByAddr[msg.sender];
        (uint256 stEpoch,, bool stRevealed,) = _unpackMinerState(st.packed);
        if (stEpoch == ep) {
            if (stRevealed) revert AlreadyParticipated();
            if (st.commitment != bytes32(0)) revert AlreadyCommitted();
        }
        if (st.commitment != bytes32(0) && !stRevealed) {
            if (block.timestamp <= epochDeadline(stEpoch)) revert AlreadyCommitted();
        }

        // Snapshot target for this epoch if not yet set
        if (epochTarget[ep] == 0) {
            epochTarget[ep] = target;
        }

        st.packed = _packMinerState(ep, anchorBlock, false, false);
        st.commitment = commitment;
        _incrementCommitCount(ep);
        emit Commit(ep, msg.sender, commitment, anchorBlock);
    }

    /// @notice Sponsored commit for gasless mining (sponsor cut enforced on reveal)
    /// @dev commitment = keccak256(nonce || secret || y || miner || epoch || anchorBlock || sponsorBeneficiary)
    /// @dev Only this function should be whitelisted in paymaster for gasless mining
    function sponsoredCommit(bytes32 commitment, uint256 anchorBlock) external {
        uint256 ep = currentEpoch();
        uint256 start = epochStart(ep);
        if (block.timestamp >= start + EPOCH_SECONDS) revert CommitClosed();

        if (commitment == bytes32(0)) revert BadCommit();
        if (anchorBlock >= block.number) revert BadAnchorBlock();
        if (block.number - anchorBlock > ANCHOR_WINDOW) revert BadAnchorBlock();
        if (blockhash(anchorBlock) == bytes32(0)) revert BadAnchorBlock();

        MinerState storage st = minerStateByAddr[msg.sender];
        (uint256 stEpoch,, bool stRevealed,) = _unpackMinerState(st.packed);
        if (stEpoch == ep) {
            if (stRevealed) revert AlreadyParticipated();
            if (st.commitment != bytes32(0)) revert AlreadyCommitted();
        }
        if (st.commitment != bytes32(0) && !stRevealed) {
            if (block.timestamp <= epochDeadline(stEpoch)) revert AlreadyCommitted();
        }

        // Snapshot target for this epoch if not yet set
        if (epochTarget[ep] == 0) {
            epochTarget[ep] = target;
        }

        st.packed = _packMinerState(ep, anchorBlock, false, true); // sponsored = true
        st.commitment = commitment;
        _incrementCommitCount(ep);
        emit SponsoredCommit(ep, msg.sender, commitment, anchorBlock, sponsorBeneficiary);
    }

    /// @notice Reveal for a non-sponsored commit; mints full reward to miner
    function reveal(uint256 epoch, uint256 nonce, bytes32 secret) external {
        _maybeRetarget();

        uint256 start = epochStart(epoch);
        if (block.timestamp < start + EPOCH_SECONDS) revert RevealNotOpen();
        if (block.timestamp > start + EPOCH_SECONDS + REVEAL_GRACE_SECONDS) revert RevealClosed();

        MinerState storage st = minerStateByAddr[msg.sender];
        (uint256 stEpoch, uint256 stAnchorBlock, bool stRevealed, bool stSponsored) = _unpackMinerState(st.packed);
        if (stEpoch != epoch) revert NotCommitted();
        if (stRevealed) revert AlreadyRevealed();
        if (stSponsored) revert IsSponsored(); // Must use sponsoredReveal for sponsored commits
        bytes32 comm = st.commitment;
        if (comm == bytes32(0)) revert NotCommitted();

        if (block.number <= stAnchorBlock) revert BadAnchorBlock();
        if (block.number - stAnchorBlock > ANCHOR_WINDOW) revert BadAnchorBlock();

        bytes32 challenge = challengeFor(epoch, stAnchorBlock);
        if (challenge == bytes32(0)) revert BadAnchorBlock();

        uint256 y = al8(challenge, msg.sender, nonce, epoch);
        // Non-sponsored commitment hash (no sponsor in hash)
        bytes32 expected = keccak256(abi.encodePacked(nonce, secret, y, msg.sender, epoch, stAnchorBlock));
        if (expected != comm) revert BadCommit();

        // On-chain PoW check
        bytes32 binding = keccak256(abi.encodePacked(challenge, msg.sender, nonce));
        bytes32 proofHash = keccak256(abi.encodePacked(bytes32(y), binding));

        uint256 epochTargetValue = epochTarget[epoch] == 0 ? target : epochTarget[epoch];
        if (uint256(proofHash) >= epochTargetValue) revert PoWFail();

        // Mark revealed
        st.packed = _packMinerState(epoch, stAnchorBlock, true, false);
        st.commitment = bytes32(0);

        _incrementSolveCount(epoch);

        uint256 lz = _countLeadingZeros(proofHash);
        if (lz > MAX_SCORE_LZ) lz = MAX_SCORE_LZ;

        uint256 reward = _calculateReward(epoch, lz);
        if (reward == 0) revert EpochCapReached();

        _addMinted(epoch, reward);
        totalMined += reward;
        _mint(msg.sender, reward);

        emit Reveal(epoch, msg.sender, nonce, y, proofHash, lz, reward);
    }

    /// @notice Reveal for a sponsored commit; splits reward between miner and sponsor
    /// @dev Only this function should be whitelisted in paymaster for gasless mining
    function sponsoredReveal(uint256 epoch, uint256 nonce, bytes32 secret) external {
        _maybeRetarget();

        uint256 start = epochStart(epoch);
        if (block.timestamp < start + EPOCH_SECONDS) revert RevealNotOpen();
        if (block.timestamp > start + EPOCH_SECONDS + REVEAL_GRACE_SECONDS) revert RevealClosed();

        MinerState storage st = minerStateByAddr[msg.sender];
        (uint256 stEpoch, uint256 stAnchorBlock, bool stRevealed, bool stSponsored) = _unpackMinerState(st.packed);
        if (stEpoch != epoch) revert NotCommitted();
        if (stRevealed) revert AlreadyRevealed();
        if (!stSponsored) revert NotSponsored(); // Must use reveal for non-sponsored commits
        bytes32 comm = st.commitment;
        if (comm == bytes32(0)) revert NotCommitted();

        if (block.number <= stAnchorBlock) revert BadAnchorBlock();
        if (block.number - stAnchorBlock > ANCHOR_WINDOW) revert BadAnchorBlock();

        bytes32 challenge = challengeFor(epoch, stAnchorBlock);
        if (challenge == bytes32(0)) revert BadAnchorBlock();

        uint256 y = al8(challenge, msg.sender, nonce, epoch);
        // Sponsored commitment hash (includes sponsorBeneficiary)
        bytes32 expected = keccak256(abi.encodePacked(nonce, secret, y, msg.sender, epoch, stAnchorBlock, sponsorBeneficiary));
        if (expected != comm) revert BadCommit();

        // On-chain PoW check
        bytes32 binding = keccak256(abi.encodePacked(challenge, msg.sender, nonce));
        bytes32 proofHash = keccak256(abi.encodePacked(bytes32(y), binding));

        uint256 epochTargetValue = epochTarget[epoch] == 0 ? target : epochTarget[epoch];
        if (uint256(proofHash) >= epochTargetValue) revert PoWFail();

        // Mark revealed
        st.packed = _packMinerState(epoch, stAnchorBlock, true, true);
        st.commitment = bytes32(0);

        _incrementSolveCount(epoch);

        uint256 lz = _countLeadingZeros(proofHash);
        if (lz > MAX_SCORE_LZ) lz = MAX_SCORE_LZ;

        uint256 reward = _calculateReward(epoch, lz);
        if (reward == 0) revert EpochCapReached();

        _addMinted(epoch, reward);
        totalMined += reward;

        // Split reward: sponsor gets SPONSOR_CUT_BPS, miner gets the rest
        uint256 sponsorReward = (reward * SPONSOR_CUT_BPS) / BPS_DENOMINATOR;
        uint256 minerReward = reward - sponsorReward;

        _mint(sponsorBeneficiary, sponsorReward);
        _mint(msg.sender, minerReward);

        emit SponsoredReveal(epoch, msg.sender, nonce, y, proofHash, lz, minerReward, sponsorBeneficiary, sponsorReward);
    }

    /// @notice Calculate reward for a reveal
    function _calculateReward(uint256 epoch, uint256 lz) internal view returns (uint256) {
        if (totalMined >= MAX_SUPPLY) revert MaxSupplyReached();
        uint256 epochCap = _epochEmissionForEpoch(epoch);
        if (epochCap == 0) return 0;

        uint256 targetSolves = _targetSolvesForEpoch(epoch);
        uint256 base = epochCap / targetSolves;
        uint256 reward = (base * (lz + 1)) / (MAX_SCORE_LZ + 1);

        uint256 minted = epochMinted(epoch);
        uint256 remaining = epochCap - minted;
        if (remaining == 0) return 0;
        if (reward > remaining) reward = remaining;

        if (totalMined + reward > MAX_SUPPLY) reward = MAX_SUPPLY - totalMined;
        return reward;
    }

    /// @notice Trigger difficulty retargeting without mining.
    function triggerRetarget() external {
        _maybeRetarget();
    }

    /*//////////////////////////////////////////////////////////////
                              EMISSIONS
    //////////////////////////////////////////////////////////////*/

    function _epochEmissionForEpoch(uint256 epoch) internal view returns (uint256) {
        uint256 t = genesisTime + epoch * EPOCH_SECONDS;
        uint256 era = (t - genesisTime) / HALVING_INTERVAL_SECONDS;
        if (era >= HALVINGS) return 0;

        uint256 rate = INITIAL_RATE_WEI_PER_SEC >> era;
        if (rate == 0) return 0;

        return rate * EPOCH_SECONDS;
    }

    /*//////////////////////////////////////////////////////////////
                          MINER HELPERS (VIEW)
    //////////////////////////////////////////////////////////////*/

    /// @notice Compute the prefilter hash for a (challenge, miner, nonce) tuple.
    function prefilterHash(bytes32 challenge, address miner, uint256 nonce) external pure returns (bytes32) {
        return keccak256(abi.encodePacked(challenge, miner, nonce));
    }

    /// @notice Check if a nonce passes the prefilter.
    function prefilterPasses(bytes32 challenge, address miner, uint256 nonce) external pure returns (bool) {
        bytes32 h = keccak256(abi.encodePacked(challenge, miner, nonce));
        return uint256(h) % PREFILTER_DIVISOR == 0;
    }

    /// @notice Compute the full PoW hash (for off-chain verification).
    function computePoWHash(bytes32 challenge, address miner, uint256 nonce, uint256 y)
        external
        pure
        returns (bytes32)
    {
        bytes32 binding = keccak256(abi.encodePacked(challenge, miner, nonce));
        return keccak256(abi.encodePacked(bytes32(y), binding));
    }

    /// @notice AL8 output (hash-based, PQ-friendly).
    function al8(bytes32 challenge, address miner, uint256 nonce, uint256 epoch)
        public
        pure
        returns (uint256 y)
    {
        bytes32 e = keccak256(abi.encodePacked(challenge, miner, nonce, epoch, AL8_M1, AL8_M2));

        uint256 acc = 0;
        for (uint256 i = 0; i < AL8_K;) {
            bytes32 seed = keccak256(abi.encodePacked(e, i));
            uint256 idx = uint256(seed) & AL8_N_MASK;
            bytes32 r = keccak256(abi.encodePacked(idx, epoch, challenge, AL8_M1, AL8_M2));
            unchecked {
                acc += uint256(r);
            }
            unchecked {
                ++i;
            }
        }

        return uint256(keccak256(abi.encodePacked(acc, e, miner)));
    }

    /// @notice Backwards-compatible getter for miner state.
    function minerStates(address miner) public view returns (uint256 epoch, bytes32 commitment, bool revealed) {
        MinerState storage st = minerStateByAddr[miner];
        (epoch,, revealed,) = _unpackMinerState(st.packed);
        commitment = st.commitment;
    }

    /// @notice Check if a miner's current commit is sponsored.
    function isSponsored(address miner) public view returns (bool) {
        MinerState storage st = minerStateByAddr[miner];
        (,,, bool sponsored) = _unpackMinerState(st.packed);
        return sponsored;
    }

    /// @notice Dynamic target solves for reward calculation.
    function targetSolvesForEpoch(uint256 epoch) public view returns (uint256) {
        return _targetSolvesForEpoch(epoch);
    }

    /*//////////////////////////////////////////////////////////////
                              INTERNALS
    //////////////////////////////////////////////////////////////*/

    function _packMinerState(uint256 epoch, uint256 anchorBlock, bool revealed, bool sponsored) internal pure returns (uint256 packed) {
        packed = epoch & MINER_EPOCH_MASK;
        packed |= (anchorBlock & MINER_ANCHOR_MASK) << MINER_ANCHOR_SHIFT;
        if (revealed) packed |= MINER_REVEALED_BIT;
        if (sponsored) packed |= MINER_SPONSORED_BIT;
    }

    function _unpackMinerState(uint256 packed)
        internal
        pure
        returns (uint256 epoch, uint256 anchorBlock, bool revealed, bool sponsored)
    {
        epoch = packed & MINER_EPOCH_MASK;
        anchorBlock = (packed >> MINER_ANCHOR_SHIFT) & MINER_ANCHOR_MASK;
        revealed = (packed & MINER_REVEALED_BIT) != 0;
        sponsored = (packed & MINER_SPONSORED_BIT) != 0;
    }

    function _countLeadingZeros(bytes32 h) internal pure returns (uint256 zeros) {
        for (uint256 i = 0; i < 32;) {
            uint8 b8 = uint8(h[i]);
            if (b8 == 0) {
                zeros += 8;
            } else {
                if (b8 < 0x10) zeros += 4;
                b8 <<= 4;
                if (b8 < 0x40) zeros += 2;
                b8 <<= 2;
                if (b8 < 0x80) zeros += 1;
                break;
            }
            unchecked {
                ++i;
            }
        }
    }

    function _avgSolves(uint256 lastEpoch) internal view returns (uint256) {
        uint256 sum = 0;
        uint256 count = 0;

        for (uint256 i = 0; i < TARGET_LOOKBACK_EPOCHS; i++) {
            if (lastEpoch < i) break;
            uint256 ep = lastEpoch - i;
            sum += epochSolveCount(ep);
            count += 1;
        }

        if (count == 0) return 0;
        return sum / count;
    }

    function _avgCommits(uint256 lastEpoch) internal view returns (uint256) {
        uint256 sum = 0;
        uint256 count = 0;

        for (uint256 i = 0; i < TARGET_LOOKBACK_EPOCHS; i++) {
            if (lastEpoch < i) break;
            uint256 ep = lastEpoch - i;
            sum += epochCommitCount(ep);
            count += 1;
        }

        if (count == 0) return 0;
        return sum / count;
    }

    function _targetSolvesFromAvgCommits(uint256 avgCommits) internal pure returns (uint256) {
        uint256 targetSolves = avgCommits / TARGET_SOLVES_DIVISOR;
        if (targetSolves < TARGET_SOLVES_PER_EPOCH) return TARGET_SOLVES_PER_EPOCH;
        if (targetSolves > MAX_TARGET_SOLVES_PER_EPOCH) return MAX_TARGET_SOLVES_PER_EPOCH;
        return targetSolves;
    }

    function _targetSolvesForEpoch(uint256 epoch) internal view returns (uint256) {
        if (epoch == 0) return TARGET_SOLVES_PER_EPOCH;
        uint256 avgCommits = _avgCommits(epoch - 1);
        return _targetSolvesFromAvgCommits(avgCommits);
    }

    function _maybeRetarget() internal {
        uint256 nowEpoch = currentEpoch();
        if (nowEpoch < FINALIZATION_LAG_EPOCHS) return;

        uint256 lastEpochToConsider = nowEpoch - FINALIZATION_LAG_EPOCHS;
        if (lastEpochToConsider <= lastRetargetEpoch) return;

        // Ensure the epoch is fully past its reveal grace window.
        uint256 deadline = genesisTime + (lastEpochToConsider + 1) * EPOCH_SECONDS + REVEAL_GRACE_SECONDS;
        if (block.timestamp <= deadline) return;

        uint256 solves = _avgSolves(lastEpochToConsider);
        uint256 targetSolves = _targetSolvesFromAvgCommits(_avgCommits(lastEpochToConsider));
        uint256 newTarget = target;

        if (solves == 0) {
            uint256 gap = lastEpochToConsider - lastRetargetEpoch;
            uint256 steps = 1;
            if (gap >= FAST_EASE_MIN_GAP_EPOCHS) {
                steps = gap;
                if (steps > FAST_EASE_MAX_STEPS) steps = FAST_EASE_MAX_STEPS;
            }

            for (uint256 i = 0; i < steps;) {
                if (newTarget <= MAX_TARGET / 2) {
                    newTarget = newTarget * 2;
                } else {
                    newTarget = MAX_TARGET;
                    break;
                }
                unchecked {
                    ++i;
                }
            }
        } else if (solves < targetSolves) {
            uint256 maxSafe = type(uint256).max / EASE_NUM;
            if (newTarget <= maxSafe) {
                newTarget = (newTarget * EASE_NUM) / EASE_DEN;
            } else {
                newTarget = MAX_TARGET;
            }
        } else if (solves > targetSolves) {
            uint256 maxSafeHarden = type(uint256).max / HARDEN_NUM;
            if (newTarget <= maxSafeHarden) {
                newTarget = (newTarget * HARDEN_NUM) / HARDEN_DEN;
            } else {
                newTarget = (newTarget / HARDEN_DEN) * HARDEN_NUM;
            }
        }

        if (newTarget < MIN_TARGET) newTarget = MIN_TARGET;
        if (newTarget > MAX_TARGET) newTarget = MAX_TARGET;

        target = newTarget;
        lastRetargetEpoch = lastEpochToConsider;

        emit EpochFinalized(lastEpochToConsider, solves, newTarget);
    }
}
