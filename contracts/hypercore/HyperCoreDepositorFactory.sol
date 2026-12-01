/* -*- c-basic-offset: 4 -*- */
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Clones} from "../vault/Clones.sol";
import {HyperCoreLib} from "./HyperCoreLib.sol";
import {HyperCoreDepositor} from "./HyperCoreDepositor.sol";

/**
 * @title HyperCoreDepositorFactory
 * @notice Deploys one {HyperCoreDepositor} per HyperCore recipient at a deterministic address
 * @dev HyperEVM only. An intent's destination calls pay tokens to the predicted depositor and call
 *      {bridgeToCore} (or {bridgeAndForward}); the destination executor never holds a HyperCore
 *      balance. Every entry point is permissionless because each depositor only ever credits its
 *      own recipient.
 */
contract HyperCoreDepositorFactory {
    using Clones for address;

    // ============ Events ============

    /**
     * @notice Emitted when a depositor is deployed
     * @param recipient HyperCore account the depositor credits
     * @param depositor Address of the depositor
     */
    event DepositorDeployed(
        address indexed recipient,
        address indexed depositor
    );

    // ============ Errors ============

    error InvalidRecipient();

    /**
     * @notice Thrown when `recipient` is a HyperCore system address, a HyperEVM system
     *      contract or a precompile address, none of which can be a deposit recipient
     * @param recipient The refused address
     */
    error ReservedAddress(address recipient);

    // ============ Immutables ============

    /// @notice Depositor implementation the clones delegate to
    address public immutable DEPOSITOR_IMPLEMENTATION;

    // ============ Constructor ============

    /**
     * @param hypeTokenIndex HyperCore token index of HYPE on this network
     */
    constructor(uint64 hypeTokenIndex) {
        DEPOSITOR_IMPLEMENTATION = address(
            new HyperCoreDepositor(hypeTokenIndex)
        );
    }

    // ============ External Functions ============

    /**
     * @notice See {HyperCoreDepositor-bridgeToCore}; deploys the depositor if needed
     * @param recipient HyperCore account the depositor credits
     * @param token ERC20 token linked to `coreToken`
     * @param coreToken HyperCore token index
     * @return Amount credited, in core wei
     */
    function bridgeToCore(
        address recipient,
        address token,
        uint64 coreToken
    ) external returns (uint64) {
        return
            HyperCoreDepositor(payable(deploy(recipient))).bridgeToCore(
                token,
                coreToken
            );
    }

    /**
     * @notice See {HyperCoreDepositor-bridgeNativeToCore}; deploys the depositor if needed
     * @param recipient HyperCore account the depositor credits
     * @return Amount credited, in core wei
     */
    function bridgeNativeToCore(address recipient) external returns (uint64) {
        return
            HyperCoreDepositor(payable(deploy(recipient))).bridgeNativeToCore();
    }

    /**
     * @notice See {HyperCoreDepositor-forwardToCore}; deploys the depositor if needed
     * @param recipient HyperCore account the depositor credits
     * @param coreToken HyperCore token index
     * @param coreAmount Amount in core wei
     */
    function forwardToCore(
        address recipient,
        uint64 coreToken,
        uint64 coreAmount
    ) external {
        HyperCoreDepositor(payable(deploy(recipient))).forwardToCore(
            coreToken,
            coreAmount
        );
    }

    /**
     * @notice See {HyperCoreDepositor-bridgeAndForward}; deploys the depositor if needed
     * @param recipient HyperCore account the depositor credits
     * @param token ERC20 token linked to `coreToken`
     * @param coreToken HyperCore token index
     * @return Amount bridged and forwarded, in core wei
     */
    function bridgeAndForward(
        address recipient,
        address token,
        uint64 coreToken
    ) external returns (uint64) {
        return
            HyperCoreDepositor(payable(deploy(recipient))).bridgeAndForward(
                token,
                coreToken
            );
    }

    /**
     * @notice See {HyperCoreDepositor-bridgeNativeAndForward}; deploys the depositor if needed
     * @param recipient HyperCore account the depositor credits
     * @return Amount bridged and forwarded, in core wei
     */
    function bridgeNativeAndForward(
        address recipient
    ) external returns (uint64) {
        return
            HyperCoreDepositor(payable(deploy(recipient)))
                .bridgeNativeAndForward();
    }

    /**
     * @notice See {HyperCoreDepositor-rescueToRecipient}; deploys the depositor if needed
     * @param recipient HyperCore account the depositor credits
     * @param token ERC20 token to rescue
     * @return Amount rescued
     */
    function rescueToRecipient(
        address recipient,
        address token
    ) external returns (uint256) {
        return
            HyperCoreDepositor(payable(deploy(recipient))).rescueToRecipient(
                token
            );
    }

    /**
     * @notice See {HyperCoreDepositor-rescueNativeToRecipient}; deploys the depositor if needed
     * @param recipient HyperCore account the depositor credits
     * @return Amount rescued
     */
    function rescueNativeToRecipient(
        address recipient
    ) external returns (uint256) {
        return
            HyperCoreDepositor(payable(deploy(recipient)))
                .rescueNativeToRecipient();
    }

    /**
     * @notice Checks whether the depositor of `recipient` is deployed
     * @param recipient HyperCore account
     * @return True if the depositor has code
     */
    function isDeployed(address recipient) external view returns (bool) {
        return getDepositorAddress(recipient).code.length > 0;
    }

    // ============ Public Functions ============

    /**
     * @notice Returns the depositor of `recipient`, deploying and initializing it if needed
     * @param recipient HyperCore account the depositor credits
     * @return depositor Address of the depositor
     */
    function deploy(address recipient) public returns (address depositor) {
        _checkRecipient(recipient);

        depositor = getDepositorAddress(recipient);
        if (depositor.code.length > 0) return depositor;

        depositor = DEPOSITOR_IMPLEMENTATION.clone(_salt(recipient));
        HyperCoreDepositor(payable(depositor)).initialize(recipient);

        emit DepositorDeployed(recipient, depositor);
    }

    /**
     * @notice Predicts the depositor address of `recipient`
     * @param recipient HyperCore account
     * @return Deterministic depositor address
     */
    function getDepositorAddress(
        address recipient
    ) public view returns (address) {
        return DEPOSITOR_IMPLEMENTATION.predict(_salt(recipient), bytes1(0xff));
    }

    // ============ Internal Functions ============

    /**
     * @notice A recipient must be a plain address: not zero, not a HyperCore system address
     *      (first byte 0x20, the next 11 bytes zero — the Core spot balance of a system
     *      address is controlled by whoever holds that token index), not a HyperEVM system
     *      contract, and not a precompile
     * @param recipient HyperCore account the depositor credits
     */
    function _checkRecipient(address recipient) internal pure {
        if (recipient == address(0)) revert InvalidRecipient();

        uint256 addressValue = uint256(uint160(recipient));
        if (addressValue <= 0xffff) revert ReservedAddress(recipient);
        if (
            recipient == 0x2222222222222222222222222222222222222222 || // HYPE system
            recipient == 0x3333333333333333333333333333333333333333 // CoreWriter
        ) {
            revert ReservedAddress(recipient);
        }
        // System address: byte 0 is 0x20 (bits 152..159) and bytes 1..7 are zero (bits 64..151)
        bool isSystemAddress =
            (addressValue >> 152) == 0x20 &&
                ((addressValue & ((1 << 152) - 1)) >> 64) == 0;
        if (isSystemAddress) revert ReservedAddress(recipient);
    }

    /**
     * @notice CREATE2 salt of the depositor of `recipient`
     * @param recipient HyperCore account
     * @return Salt
     */
    function _salt(address recipient) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked(recipient));
    }
}
