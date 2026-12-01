/* -*- c-basic-offset: 4 -*- */
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Clones} from "../vault/Clones.sol";
import {HyperCoreLib} from "./HyperCoreLib.sol";
import {HyperCoreVaultFunder} from "./HyperCoreVaultFunder.sol";

/**
 * @title HyperCoreVaultFunderFactory
 * @notice Deploys one {HyperCoreVaultFunder} per intent vault at a deterministic address
 * @dev HyperEVM only. The funder address is known before deployment, so a user can send HyperCore
 *      tokens to it first; anyone can then deploy it and move the tokens into the vault. Every
 *      entry point is permissionless because each funder only ever pays its own vault.
 */
contract HyperCoreVaultFunderFactory {
    using Clones for address;

    // ============ Events ============

    /**
     * @notice Emitted when a funder is deployed
     * @param vault Intent vault the funder pays
     * @param funder Address of the funder
     */
    event FunderDeployed(address indexed vault, address indexed funder);

    // ============ Errors ============

    error InvalidVault();

    /**
     * @notice Thrown when `vault` is a HyperCore system address, a HyperEVM system contract
     *      or a precompile address, none of which can be an intent vault
     * @param vault The refused address
     */
    error ReservedAddress(address vault);

    // ============ Immutables ============

    /// @notice Funder implementation the clones delegate to
    address public immutable FUNDER_IMPLEMENTATION;

    // ============ Constructor ============

    /**
     * @param hypeTokenIndex HyperCore token index of HYPE on this network
     */
    constructor(uint64 hypeTokenIndex) {
        FUNDER_IMPLEMENTATION = address(
            new HyperCoreVaultFunder(hypeTokenIndex)
        );
    }

    // ============ External Functions ============

    /**
     * @notice Moves the funder's whole HyperCore spot `token` balance to its HyperEVM address,
     *      deploying it if needed
     * @param vault Intent vault the funder pays
     * @param token HyperCore token index
     */
    function sweepToEvm(address vault, uint64 token) external payable {
        HyperCoreVaultFunder(payable(deploy(vault))).sweepToEvm{
            value: msg.value
        }(token);
    }

    /**
     * @notice Pays the funder's whole `token` balance to its vault, deploying it if needed
     * @param vault Intent vault the funder pays
     * @param token ERC20 token
     * @return Amount paid
     */
    function forward(address vault, address token) external returns (uint256) {
        return HyperCoreVaultFunder(payable(deploy(vault))).forward(token);
    }

    /**
     * @notice Pays the funder's whole native balance to its vault, deploying it if needed
     * @param vault Intent vault the funder pays
     * @return Amount paid
     */
    function forwardNative(address vault) external returns (uint256) {
        return HyperCoreVaultFunder(payable(deploy(vault))).forwardNative();
    }

    /**
     * @notice Minimum value to attach to {sweepToEvm}
     * @dev Same formula as {HyperCoreVaultFunder.coreToEvmFeeFloor}, readable before the
     *      funder clone exists (clones deploy lazily inside sweepToEvm)
     * @return The floor, in HyperEVM wei
     */
    function coreToEvmFeeFloor() external view returns (uint256) {
        return HyperCoreLib.coreToEvmFeeFloor();
    }

    /**
     * @notice Checks whether the funder of `vault` is deployed
     * @param vault Intent vault
     * @return True if the funder has code
     */
    function isDeployed(address vault) external view returns (bool) {
        return getFunderAddress(vault).code.length > 0;
    }

    // ============ Public Functions ============

    /**
     * @notice Returns the funder of `vault`, deploying and initializing it if needed
     * @param vault Intent vault the funder pays
     * @return funder Address of the funder
     */
    function deploy(address vault) public returns (address funder) {
        _checkVault(vault);

        funder = getFunderAddress(vault);
        if (funder.code.length > 0) return funder;

        funder = FUNDER_IMPLEMENTATION.clone(_salt(vault));
        HyperCoreVaultFunder(payable(funder)).initialize(vault);

        emit FunderDeployed(vault, funder);
    }

    /**
     * @notice Predicts the funder address of `vault`
     * @param vault Intent vault
     * @return Deterministic funder address
     */
    function getFunderAddress(address vault) public view returns (address) {
        return FUNDER_IMPLEMENTATION.predict(_salt(vault), bytes1(0xff));
    }

    // ============ Internal Functions ============

    /**
     * @notice A vault must be a plain address: not zero, not a HyperCore system address (first
     *      byte 0x20, the next 11 bytes zero — the Core spot balance of a system address is
     *      controlled by whoever holds that token index), not a HyperEVM system contract, and
     *      not a precompile
     * @param vault Intent vault the funder pays
     */
    function _checkVault(address vault) internal pure {
        if (vault == address(0)) revert InvalidVault();

        uint256 addressValue = uint256(uint160(vault));
        if (addressValue <= 0xffff) revert ReservedAddress(vault);
        if (
            vault == 0x2222222222222222222222222222222222222222 || // HYPE system
            vault == 0x3333333333333333333333333333333333333333 // CoreWriter
        ) {
            revert ReservedAddress(vault);
        }
        // System address: byte 0 is 0x20 (bits 152..159) and bytes 1..7 are zero (bits 64..151)
        bool isSystemAddress =
            (addressValue >> 152) == 0x20 &&
                ((addressValue & ((1 << 152) - 1)) >> 64) == 0;
        if (isSystemAddress) revert ReservedAddress(vault);
    }

    /**
     * @notice CREATE2 salt of the funder of `vault`
     * @param vault Intent vault
     * @return Salt
     */
    function _salt(address vault) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked(vault));
    }
}
