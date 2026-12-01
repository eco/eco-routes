/* -*- c-basic-offset: 4 -*- */
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {HyperCoreLib} from "./HyperCoreLib.sol";

/**
 * @title HyperCoreDepositor
 * @notice Credits linked tokens received on HyperEVM to one fixed HyperCore account's spot balance
 * @dev One clone per recipient, deployed by {HyperCoreDepositorFactory}. Tokens paid to this
 *      contract on HyperEVM are moved to its own HyperCore account ({bridgeToCore},
 *      {bridgeNativeToCore}), then sent on HyperCore to the recipient ({forwardToCore}). The
 *      recipient is fixed at initialization and is the only HyperCore destination this contract
 *      ever pays, so every entry point is permissionless.
 *
 *      Activation: both this contract and the recipient must already exist on HyperCore before
 *      any entry point works — an account that did not exist when the HyperEVM block was built
 *      cannot submit CoreWriter actions, and a first inbound transaction to a fresh account costs
 *      a quote token. Activate each side with a Core-side transfer before first use; a bridge
 *      into an unactivated account could be held latent on HyperCore, so the entry points refuse
 *      instead of stranding the deposit.
 *
 *      HyperCore only lets an account that existed when the HyperEVM block was built submit
 *      CoreWriter actions. The first bridge into an existing depositor whose forward targets an
 *      existing recipient still needs the recipient activated; afterwards {bridgeAndForward} does
 *      both steps in one transaction, because HyperEVM→HyperCore transfers settle before
 *      CoreWriter actions of the same block.
 *
 *      Spot only: HyperCore moves only a perp dex's collateral token into that dex. USDC keeps
 *      Circle's CoreDepositWallet path (the USDC index links to it, not to the USDC ERC-20, so
 *      bridgeToCore refuses USDC).
 */
contract HyperCoreDepositor is ReentrancyGuard {
    using SafeERC20 for IERC20;

    // ============ Immutables ============

    /// @notice Factory allowed to initialize clones of this implementation
    address private immutable FACTORY;

    /// @notice HyperCore token index of HYPE on this network
    uint64 public immutable HYPE_TOKEN_INDEX;

    // ============ Storage ============

    /// @notice HyperCore account credited by this depositor
    address public recipient;

    /// @notice Initialization flag
    bool private initialized;

    // ============ Events ============

    /**
     * @notice Emitted when a HyperEVM balance has been moved to this account's HyperCore balance
     * @dev The ERC-20 transfer to the token's system address and the HYPE transfer to its system
     *      contract are synchronous with this transaction, so this event reports a completed
     *      HyperEVM-side move; whether HyperCore credits this contract's Core account (and when)
     *      is proven only by Core balance reads.
     * @param recipient HyperCore account credited, repeated so an indexer can attribute the
     *      event without a factory lookup
     * @param token ERC20 token, or zero for native HYPE
     * @param coreToken HyperCore token index
     * @param evmAmount Amount moved, in HyperEVM units
     * @param coreAmount The same amount in core wei
     */
    event BridgedToCore(
        address indexed recipient,
        address indexed token,
        uint64 indexed coreToken,
        uint256 evmAmount,
        uint64 coreAmount
    );

    /**
     * @notice Emitted when a HyperCore transfer to the recipient is requested
     * @dev A request, not a completion: CoreWriter actions run on HyperCore after this
     *      transaction and can be rejected. Prove completion from Core balance reads.
     * @param recipient HyperCore account credited, repeated so an indexer can attribute the
     *      event without a factory lookup
     * @param coreToken HyperCore token index
     * @param coreAmount Requested amount in core wei
     */
    event ForwardToCoreRequested(
        address indexed recipient,
        uint64 indexed coreToken,
        uint64 coreAmount
    );

    // ============ Errors ============

    error AlreadyInitialized();
    error NotInitialized();
    error OnlyFactory();
    error InvalidRecipient();
    error ZeroAmount();

    /**
     * @notice Thrown when `account` does not exist on HyperCore, so it cannot submit CoreWriter
     *      actions (this contract) or receive spot sends (the recipient)
     * @param account The missing account
     */
    error CoreAccountMissing(address account);

    /**
     * @notice Thrown when HYPE is bridged through the ERC-20 path; HYPE has no linked ERC-20
     *      and must use {bridgeNativeToCore}
     * @param coreToken The refused token index
     */
    error HypeMustUseNativeBridge(uint64 coreToken);

    /**
     * @notice Thrown when the HYPE system contract has no code, i.e. the chain is not HyperEVM
     */
    error HypeSystemContractMissing();

    /**
     * @notice Thrown for a token index the token-info precompile cannot take
     * @param coreToken HyperCore token index
     */
    error TokenIndexOutOfRange(uint64 coreToken);

    /**
     * @notice Thrown when `token` is not the HyperEVM contract linked to `coreToken`
     * @param coreToken HyperCore token index
     * @param token ERC20 token given
     * @param linked Contract HyperCore links to `coreToken`
     */
    error TokenMismatch(uint64 coreToken, address token, address linked);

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
     * @notice Binds this clone to its recipient (called once by the factory)
     * @param _recipient HyperCore account credited by this depositor
     */
    function initialize(address _recipient) external {
        if (initialized) revert AlreadyInitialized();
        if (msg.sender != FACTORY) revert OnlyFactory();
        if (_recipient == address(0)) revert InvalidRecipient();

        recipient = _recipient;
        initialized = true;
    }

    /**
     * @notice Moves this contract's `token` balance to its own HyperCore spot balance
     * @dev Moves the largest part that converts exactly to core wei; any remainder stays here
     * @param token ERC20 token linked to `coreToken`
     * @param coreToken HyperCore token index
     * @return coreAmount Amount credited, in core wei
     */
    function bridgeToCore(
        address token,
        uint64 coreToken
    ) external nonReentrant returns (uint64 coreAmount) {
        return _bridgeToCore(token, coreToken);
    }

    /**
     * @notice Moves this contract's native HYPE to its own HyperCore spot balance
     * @return coreAmount Amount credited, in core wei
     */
    function bridgeNativeToCore()
        external
        nonReentrant
        returns (uint64 coreAmount)
    {
        return _bridgeNativeToCore();
    }

    /**
     * @notice Sends `coreAmount` of this account's HyperCore spot `coreToken` to the recipient
     * @param coreToken HyperCore token index
     * @param coreAmount Amount in core wei
     */
    function forwardToCore(
        uint64 coreToken,
        uint64 coreAmount
    ) external nonReentrant {
        _forwardToCore(coreToken, coreAmount);
    }

    /**
     * @notice {bridgeToCore} then {forwardToCore} of the bridged amount
     * @dev Only for a depositor and recipient that both exist on HyperCore
     * @param token ERC20 token linked to `coreToken`
     * @param coreToken HyperCore token index
     * @return coreAmount Amount bridged and forwarded, in core wei
     */
    function bridgeAndForward(
        address token,
        uint64 coreToken
    ) external nonReentrant returns (uint64 coreAmount) {
        coreAmount = _bridgeToCore(token, coreToken);
        _forwardToCore(coreToken, coreAmount);
    }

    /**
     * @notice {bridgeNativeToCore} then {forwardToCore} of the bridged HYPE
     * @dev Only for a depositor and recipient that both exist on HyperCore
     * @return coreAmount Amount bridged and forwarded, in core wei
     */
    function bridgeNativeAndForward()
        external
        nonReentrant
        returns (uint64 coreAmount)
    {
        coreAmount = _bridgeNativeToCore();
        _forwardToCore(HYPE_TOKEN_INDEX, coreAmount);
    }

    /**
     * @notice Pays this contract's whole `token` balance to the recipient on HyperEVM
     * @dev Rescue for balances this contract cannot bridge: ERC-20s with no HyperCore link
     *      (including Circle USDC, whose index links to Circle's CoreDepositWallet, not the
     *      USDC ERC-20) and sub-unit dust. Recipient-only because a permissionless rescue
     *      would let anyone divert a pending deposit from Core back to HyperEVM before the
     *      deposit's own bridge-and-forward runs.
     * @param token ERC20 token to rescue
     * @return amount Amount paid
     */
    function rescueToRecipient(
        address token
    ) external nonReentrant returns (uint256 amount) {
        amount = IERC20(token).balanceOf(address(this));
        if (amount == 0) revert ZeroAmount();
        if (msg.sender != recipient) revert InvalidRecipient();

        IERC20(token).safeTransfer(recipient, amount);
    }

    /**
     * @notice Pays this contract's whole native balance to the recipient on HyperEVM
     * @dev See {rescueToRecipient} for why this is recipient-only
     * @return amount Amount paid
     */
    function rescueNativeToRecipient()
        external
        nonReentrant
        returns (uint256 amount)
    {
        amount = address(this).balance;
        if (amount == 0) revert ZeroAmount();
        if (msg.sender != recipient) revert InvalidRecipient();

        (bool success, ) = recipient.call{value: amount}("");
        if (!success) revert NativeTransferFailed(recipient, amount);
    }

    /**
     * @notice Accepts native HYPE to be bridged
     */
    receive() external payable {}

    // ============ Internal Functions ============

    /**
     * @notice See {bridgeToCore}
     * @param token ERC20 token linked to `coreToken`
     * @param coreToken HyperCore token index
     * @return coreAmount Amount credited, in core wei
     */
    function _bridgeToCore(
        address token,
        uint64 coreToken
    ) internal returns (uint64 coreAmount) {
        if (!initialized) revert NotInitialized();
        if (coreToken == HYPE_TOKEN_INDEX) {
            revert HypeMustUseNativeBridge(coreToken);
        }
        if (coreToken > type(uint32).max)
            revert TokenIndexOutOfRange(coreToken);
        if (!HyperCoreLib.coreUserExists(address(this))) {
            revert CoreAccountMissing(address(this));
        }

        HyperCoreLib.TokenInfo memory info = HyperCoreLib.tokenInfo(
            uint32(coreToken)
        );
        if (token == address(0) || info.evmContract != token) {
            revert TokenMismatch(coreToken, token, info.evmContract);
        }

        uint256 evmAmount;
        (evmAmount, coreAmount) = HyperCoreLib.evmToCoreAmount(
            IERC20(token).balanceOf(address(this)),
            info.evmExtraWeiDecimals
        );
        if (coreAmount == 0) revert ZeroAmount();

        IERC20(token).safeTransfer(
            HyperCoreLib.systemAddress(coreToken),
            evmAmount
        );

        emit BridgedToCore(recipient, token, coreToken, evmAmount, coreAmount);
    }

    /**
     * @notice See {bridgeNativeToCore}
     * @return coreAmount Amount credited, in core wei
     */
    function _bridgeNativeToCore() internal returns (uint64 coreAmount) {
        if (!initialized) revert NotInitialized();
        if (!HyperCoreLib.coreUserExists(address(this))) {
            revert CoreAccountMissing(address(this));
        }
        // Fail closed off HyperEVM: on any other chain this call would just send
        // native value to a codeless address nobody controls
        if (HyperCoreLib.HYPE_SYSTEM_ADDRESS.code.length == 0) {
            revert HypeSystemContractMissing();
        }

        uint256 evmAmount;
        (evmAmount, coreAmount) = HyperCoreLib.evmToCoreAmount(
            address(this).balance,
            HyperCoreLib.HYPE_EVM_EXTRA_WEI_DECIMALS
        );
        if (coreAmount == 0) revert ZeroAmount();

        (bool success, ) = HyperCoreLib.HYPE_SYSTEM_ADDRESS.call{
            value: evmAmount
        }("");
        if (!success) {
            revert NativeTransferFailed(
                HyperCoreLib.HYPE_SYSTEM_ADDRESS,
                evmAmount
            );
        }

        emit BridgedToCore(
            recipient,
            address(0),
            HYPE_TOKEN_INDEX,
            evmAmount,
            coreAmount
        );
    }

    /**
     * @notice See {forwardToCore}
     * @param coreToken HyperCore token index
     * @param coreAmount Amount in core wei
     */
    function _forwardToCore(uint64 coreToken, uint64 coreAmount) internal {
        if (!initialized) revert NotInitialized();
        if (coreAmount == 0) revert ZeroAmount();
        if (!HyperCoreLib.coreUserExists(address(this))) {
            revert CoreAccountMissing(address(this));
        }
        if (!HyperCoreLib.coreUserExists(recipient)) {
            revert CoreAccountMissing(recipient);
        }

        HyperCoreLib.sendAsset(
            recipient,
            HyperCoreLib.SPOT_DEX,
            coreToken,
            coreAmount
        );

        emit ForwardToCoreRequested(recipient, coreToken, coreAmount);
    }
}
