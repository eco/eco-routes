/* -*- c-basic-offset: 4 -*- */
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/**
 * @title ICoreWriter
 * @notice HyperEVM system contract that submits a HyperCore action for its caller
 * @dev Deployed by Hyperliquid at 0x3333333333333333333333333333333333333333. The action acts
 *      for the calling contract's own HyperCore account. `data` is one encoding-version byte,
 *      a three-byte big-endian action ID, then the ABI encoding of the action's fields.
 */
interface ICoreWriter {
    /**
     * @notice Emitted for every submitted action; HyperCore processes the log as the action
     * @param user Account the action acts for (the caller)
     * @param data Encoded action
     */
    event RawAction(address indexed user, bytes data);

    /**
     * @notice Submits an encoded HyperCore action on behalf of the caller
     * @param data Encoded action
     */
    function sendRawAction(bytes calldata data) external;
}
