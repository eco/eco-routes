/* -*- c-basic-offset: 4 -*- */
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {ISemver} from "./interfaces/ISemver.sol";

import {IntentSource} from "./IntentSource.sol";
import {Inbox} from "./Inbox.sol";
import {Vault} from "./vault/Vault.sol";

/**
 * @title Portal
 * @notice Portal contract combining IntentSource and Inbox functionality
 * @dev Main entry point for intent publishing, fulfillment, and proving
 */
contract Portal is IntentSource, Inbox, ISemver {
    /**
     * @notice Initializes the Portal contract
     * @dev Creates a unified entry point combining source and destination chain functionality
     * @param nativeErc20 ERC20 token address aliased to this deployment's native asset, or
     *        `address(0)` if none. See {IntentSource-NATIVE_ERC20}.
     */
    constructor(
        address nativeErc20
    ) IntentSource(address(new Vault()), bytes1(0xff), nativeErc20) {}

    /**
     * @notice Returns the semantic version of this contract
     * @dev Defined here rather than in a shared base, so changing this
     *      contract's version leaves every other contract's bytecode unchanged
     * @return Version string in semantic format
     */
    function version() external pure returns (string memory) {
        return "0.0.0";
    }
}
