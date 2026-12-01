/* -*- c-basic-offset: 4 -*- */
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {HyperCoreLib} from "./HyperCoreLib.sol";

/**
 * @title HyperCoreVaultFunder
 * @notice Moves HyperCore spot tokens into one intent vault on HyperEVM
 * @dev One clone per vault, deployed by {HyperCoreVaultFunderFactory}. A user funds the vault by
 *      sending a linked HyperCore token to this contract's HyperCore account. Anyone may then
 *      sweep that whole balance to this contract's HyperEVM address ({sweepToEvm}) and pay it to
 *      the vault ({forward}, {forwardNative}). HyperCore credits a HyperCore→HyperEVM transfer to
 *      the sender's own HyperEVM address, and the vault is the only HyperEVM recipient this
 *      contract ever pays, so no caller can redirect the funds.
 *
 *      Sweep economics: the caller pays the Core→EVM transfer fee in native HYPE moved to this
 *      account's Core balance first ({coreToEvmFeeFloor} is the minimum). The swept amount is
 *      the start-of-block spot balance minus holds, so the caller's own fee HYPE — which
 *      HyperCore credits before CoreWriter actions of the same block — is never swept by its
 *      own transaction, and one sweep per token per block keeps two requests from sharing one
 *      fee payment.
 */
contract HyperCoreVaultFunder is ReentrancyGuard {
    using SafeERC20 for IERC20;

    // ============ Immutables ============

    /// @notice Factory allowed to initialize clones of this implementation
    address private immutable FACTORY;

    /// @notice HyperCore token index of HYPE on this network
    uint64 public immutable HYPE_TOKEN_INDEX;

    // ============ Storage ============

    /// @notice Intent vault this funder pays
    address public vault;

    /// @notice Initialization flag
    bool private initialized;

    /// @notice HyperEVM block number of the last sweep request per token
    mapping(uint64 => uint256) public lastSweepBlock;

    // ============ Events ============

    /**
     * @notice Emitted when a HyperCore→HyperEVM transfer is requested
     * @dev A request, not a completion: CoreWriter actions run on HyperCore after this
     *      transaction and can be rejected. Prove completion from balance reads.
     * @param vault Intent vault the funds are destined for, repeated so an indexer can
     *      attribute the event without a factory lookup
     * @param token HyperCore token index
     * @param coreAmount Requested amount in core wei: the floored start-of-block spot balance
     * @param gasHype Native HYPE (HyperEVM units) moved to this account's HyperCore balance first
     */
    event CoreToEvmRequested(
        address indexed vault,
        uint64 indexed token,
        uint64 coreAmount,
        uint256 gasHype
    );

    /**
     * @notice Emitted when an ERC20 balance is paid to the vault
     * @param vault Intent vault the funds are destined for, repeated so an indexer can
     *      attribute the event without a factory lookup
     * @param token ERC20 token
     * @param amount Amount paid
     */
    event Forwarded(
        address indexed vault,
        address indexed token,
        uint256 amount
    );

    /**
     * @notice Emitted when the native balance is paid to the vault
     * @param vault Intent vault the funds are destined for, repeated so an indexer can
     *      attribute the event without a factory lookup
     * @param amount Amount paid
     */
    event NativeForwarded(address indexed vault, uint256 amount);

    // ============ Errors ============

    error AlreadyInitialized();
    error NotInitialized();
    error OnlyFactory();
    error InvalidVault();
    error ZeroAmount();

    /**
     * @notice Thrown when this contract's HyperCore account does not exist yet, so it cannot
     *      submit CoreWriter actions
     */
    error CoreAccountMissing();

    /**
     * @notice Thrown when a sweep of `token` was already requested in this HyperEVM block
     * @param token HyperCore token index
     */
    error SweepAlreadyRequested(uint64 token);

    /**
     * @notice Thrown when the attached value is below the minimum Core→EVM fee
     * @param provided Value attached, in HyperEVM wei
     * @param required Minimum value, from {coreToEvmFeeFloor}
     */
    error InsufficientFee(uint256 provided, uint256 required);

    /**
     * @notice Thrown for a token index the token-info precompile cannot take
     * @param token HyperCore token index
     */
    error TokenIndexOutOfRange(uint64 token);

    /**
     * @notice Thrown for a token without a linked HyperEVM contract
     * @param token HyperCore token index
     */
    error TokenNotLinked(uint64 token);

    /**
     * @notice Thrown for an amount that would lose a remainder in the decimal conversion
     * @param token HyperCore token index
     * @param amount Amount in the unit of the side it was given on
     */
    error AmountNotExact(uint64 token, uint256 amount);

    /**
     * @notice Thrown when a native transfer fails
     * @param to Recipient
     * @param amount Amount
     */
    error NativeTransferFailed(address to, uint256 amount);

    // ============ Constructor ============

    /**
     * @param hypeTokenIndex HyperCore token index of HYPE on this network
     */
    constructor(uint64 hypeTokenIndex) {
        FACTORY = msg.sender;
        HYPE_TOKEN_INDEX = hypeTokenIndex;
    }

    // ============ External Functions ============

    /**
     * @notice Binds this clone to its vault (called once by the factory)
     * @param _vault Intent vault this funder pays
     */
    function initialize(address _vault) external {
        if (initialized) revert AlreadyInitialized();
        if (msg.sender != FACTORY) revert OnlyFactory();
        if (_vault == address(0)) revert InvalidVault();

        vault = _vault;
        initialized = true;
    }

    /**
     * @notice Minimum value that must be attached to {sweepToEvm}
     * @dev See {HyperCoreLib.coreToEvmFeeFloor}; exposed here so callers can read the funder's
     *      own floor, and on the factory before this clone exists
     * @return The floor, in HyperEVM wei
     */
    function coreToEvmFeeFloor() public view returns (uint256) {
        return HyperCoreLib.coreToEvmFeeFloor();
    }

    /**
     * @notice Moves this account's whole HyperCore spot `token` balance to its HyperEVM address
     * @dev Permissionless. The amount is this account's start-of-block spot balance minus holds
     *      ({HyperCoreLib.spotAvailable}), floored to an exact HyperEVM-unit multiple, so a
     *      sub-unit remainder stays on Core and the caller's own fee HYPE — credited to this
     *      account's Core balance before CoreWriter actions of the same block — is never swept
     *      by its own transaction. The fee floor makes the caller, not the user's deposit, pay
     *      the Core→EVM gas. The action executes on HyperCore after this transaction and is a
     *      request only: it can still be rejected on HyperCore.
     *      One sweep per token per block, so the fee HYPE of a sweep in flight cannot be spent
     *      by another request in the same block.
     * @param token HyperCore token index
     */
    function sweepToEvm(uint64 token) external payable nonReentrant {
        if (!initialized) revert NotInitialized();
        if (msg.value < coreToEvmFeeFloor()) {
            revert InsufficientFee(msg.value, coreToEvmFeeFloor());
        }
        (uint256 exactValue, ) = HyperCoreLib.evmToCoreAmount(
            msg.value,
            HyperCoreLib.HYPE_EVM_EXTRA_WEI_DECIMALS
        );
        if (exactValue != msg.value) {
            revert AmountNotExact(HYPE_TOKEN_INDEX, msg.value);
        }
        if (lastSweepBlock[token] == block.number) {
            revert SweepAlreadyRequested(token);
        }
        if (!HyperCoreLib.coreUserExists(address(this))) {
            revert CoreAccountMissing();
        }

        lastSweepBlock[token] = block.number;
        _sendNative(HyperCoreLib.HYPE_SYSTEM_ADDRESS, msg.value);

        uint64 coreAmount = _sweepableAmount(token);
        if (coreAmount == 0) revert ZeroAmount();

        HyperCoreLib.sendAsset(
            _systemAddressFor(token),
            HyperCoreLib.SPOT_DEX,
            token,
            coreAmount
        );

        emit CoreToEvmRequested(vault, token, coreAmount, msg.value);
    }

    /**
     * @notice Pays this contract's whole `token` balance to the vault
     * @param token ERC20 token
     * @return amount Amount paid
     */
    function forward(
        address token
    ) external nonReentrant returns (uint256 amount) {
        address destination = _boundVault();
        amount = IERC20(token).balanceOf(address(this));
        if (amount == 0) revert ZeroAmount();

        IERC20(token).safeTransfer(destination, amount);

        emit Forwarded(vault, token, amount);
    }

    /**
     * @notice Pays this contract's whole native balance to the vault
     * @return amount Amount paid
     */
    function forwardNative() external nonReentrant returns (uint256 amount) {
        address destination = _boundVault();
        amount = address(this).balance;
        if (amount == 0) revert ZeroAmount();

        _sendNative(destination, amount);

        emit NativeForwarded(vault, amount);
    }

    /**
     * @notice Accepts native HYPE, including HyperCore→HyperEVM HYPE credits
     */
    receive() external payable {}

    // ============ Internal Functions ============

    /**
     * @notice Returns the bound vault
     * @return The vault this funder pays
     */
    function _boundVault() internal view returns (address) {
        if (!initialized) revert NotInitialized();
        return vault;
    }

    /**
     * @notice The start-of-block spot balance of `token` this funder can sweep
     * @dev Total minus hold from the spot-balance precompile (start-of-block state), floored
     *      to an exact multiple of 10^|evmExtraWeiDecimals| when HyperEVM has fewer decimals
     *      than HyperCore; a sub-unit remainder would be lost by the transfer, so it stays
     *      on Core. Native HYPE needs no token-info read: its HyperEVM wei is always exact.
     * @param token HyperCore token index
     * @return The sweepable amount in core wei
     */
    function _sweepableAmount(uint64 token) internal view returns (uint64) {
        if (token > type(uint32).max) revert TokenIndexOutOfRange(token);

        uint64 available = HyperCoreLib.spotAvailable(address(this), token);
        if (token == HYPE_TOKEN_INDEX) return available;

        HyperCoreLib.TokenInfo memory info = HyperCoreLib.tokenInfo(
            uint32(token)
        );
        if (info.evmContract == address(0)) revert TokenNotLinked(token);

        if (info.evmExtraWeiDecimals >= 0) return available;

        uint256 scale = 10 ** uint256(-int256(info.evmExtraWeiDecimals));
        return uint64((available / scale) * scale);
    }

    /**
     * @notice Resolves the system address a HyperCore→HyperEVM transfer of `token` goes to
     * @dev Refuses a token without a linked HyperEVM contract
     * @param token HyperCore token index
     * @return The token's system address
     */
    function _systemAddressFor(uint64 token) internal view returns (address) {
        if (token == HYPE_TOKEN_INDEX) return HyperCoreLib.HYPE_SYSTEM_ADDRESS;
        if (token > type(uint32).max) revert TokenIndexOutOfRange(token);

        HyperCoreLib.TokenInfo memory info = HyperCoreLib.tokenInfo(
            uint32(token)
        );
        if (info.evmContract == address(0)) revert TokenNotLinked(token);

        return HyperCoreLib.systemAddress(token);
    }

    /**
     * @notice Sends native value
     * @param to Recipient
     * @param amount Amount
     */
    function _sendNative(address to, uint256 amount) internal {
        (bool success, ) = to.call{value: amount}("");
        if (!success) revert NativeTransferFailed(to, amount);
    }
}
