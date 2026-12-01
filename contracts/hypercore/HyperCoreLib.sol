/* -*- c-basic-offset: 4 -*- */
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {ICoreWriter} from "../interfaces/hypercore/ICoreWriter.sol";

/**
 * @title HyperCoreLib
 * @notice HyperEVM primitives for moving a contract's own HyperCore spot balance
 * @dev Addresses, action layout and precompile structs follow Hyperliquid's published
 *      CoreWriter.sol and L1Read.sol. Every write acts for the calling contract's own HyperCore
 *      account, so nothing here can move another account's balance.
 *
 *      Unit conventions: a HyperCore amount ("core wei") uses the token's `weiDecimals`; its
 *      HyperEVM amount uses `weiDecimals + evmExtraWeiDecimals` decimals. A transfer whose amount
 *      does not convert exactly loses the remainder, so callers convert with the helpers below.
 */
library HyperCoreLib {
    /// @notice CoreWriter system contract
    address internal constant CORE_WRITER =
        0x3333333333333333333333333333333333333333;

    /// @notice HYPE's system address; every other token's is derived by {systemAddress}
    address internal constant HYPE_SYSTEM_ADDRESS =
        0x2222222222222222222222222222222222222222;

    /// @notice Read precompile returning a token's HyperCore metadata
    address internal constant TOKEN_INFO_PRECOMPILE =
        0x000000000000000000000000000000000000080C;

    /// @notice Read precompile returning an account's HyperCore spot balance
    address internal constant SPOT_BALANCE_PRECOMPILE =
        0x0000000000000000000000000000000000000801;

    /// @notice Read precompile reporting whether an account exists on HyperCore
    address internal constant CORE_USER_EXISTS_PRECOMPILE =
        0x0000000000000000000000000000000000000810;

    /// @notice CoreWriter encoding version
    uint8 internal constant ENCODING_VERSION = 1;

    /// @notice CoreWriter action ID of "Send asset"
    uint24 internal constant SEND_ASSET_ACTION = 13;

    /// @notice Dex value that selects the spot balance in a send-asset action
    uint32 internal constant SPOT_DEX = type(uint32).max;

    /// @notice Native HYPE has 8 HyperCore wei decimals and 18 HyperEVM decimals
    int8 internal constant HYPE_EVM_EXTRA_WEI_DECIMALS = 10;

    /// @notice Official Core→EVM transfer cost: 200k gas at the next block's base fee
    uint256 internal constant CORE_TO_EVM_GAS = 200_000;

    /// @notice HyperCore wei of HYPE per HyperEVM wei: 10^|HYPE_EVM_EXTRA_WEI_DECIMALS|
    uint256 internal constant HYPE_UNIT = 1e10;
    /**
     * @notice Spot balance returned by the spot-balance precompile (L1Read.sol layout)
     * @param total Total spot balance, in core wei
     * @param hold Balance on hold, in core wei
     */
    struct SpotBalance {
        uint64 total;
        uint64 hold;
        uint64 entryNtl;
    }

    /**
     * @notice Token metadata returned by the token-info precompile (L1Read.sol layout)
     * @param evmContract Linked HyperEVM contract, zero when the token is not linked
     * @param evmExtraWeiDecimals HyperEVM decimals minus HyperCore wei decimals
     */
    struct TokenInfo {
        string name;
        uint64[] spots;
        uint64 deployerTradingFeeShare;
        address deployer;
        address evmContract;
        uint8 szDecimals;
        uint8 weiDecimals;
        int8 evmExtraWeiDecimals;
    }

    /**
     * @notice Thrown when a read precompile call fails
     * @param precompile Address of the precompile
     */
    error PrecompileCallFailed(address precompile);

    /**
     * @notice Thrown when an amount does not fit HyperCore's uint64 wei
     * @param amount The oversized amount
     */
    error CoreAmountOverflow(uint256 amount);

    /**
     * @notice Returns a token's HyperCore system address
     * @dev First byte 0x20, then zeros, with the token index big-endian in the low bytes.
     *      Not valid for HYPE, which uses {HYPE_SYSTEM_ADDRESS}.
     * @param tokenIndex HyperCore token index
     * @return The token's system address
     */
    function systemAddress(uint64 tokenIndex) internal pure returns (address) {
        return address(uint160((uint256(0x20) << 152) | uint256(tokenIndex)));
    }

    /**
     * @notice Encodes a spot-sourced send-asset action for CoreWriter
     * @param destination HyperCore account, or a system address to move tokens to HyperEVM
     * @param destinationDex Receiving dex, {SPOT_DEX} for spot
     * @param token HyperCore token index
     * @param coreAmount Amount in core wei
     * @return Encoded action
     */
    function encodeSendAsset(
        address destination,
        uint32 destinationDex,
        uint64 token,
        uint64 coreAmount
    ) internal pure returns (bytes memory) {
        return
            abi.encodePacked(
                ENCODING_VERSION,
                SEND_ASSET_ACTION,
                abi.encode(
                    destination,
                    address(0),
                    SPOT_DEX,
                    destinationDex,
                    token,
                    coreAmount
                )
            );
    }

    /**
     * @notice Sends this contract's spot `token` balance to `destination` on HyperCore
     * @dev The action executes on HyperCore after this transaction; a rejected action leaves
     *      the balance where it was
     * @param destination HyperCore account, or a system address to move tokens to HyperEVM
     * @param destinationDex Receiving dex, {SPOT_DEX} for spot
     * @param token HyperCore token index
     * @param coreAmount Amount in core wei
     */
    function sendAsset(
        address destination,
        uint32 destinationDex,
        uint64 token,
        uint64 coreAmount
    ) internal {
        ICoreWriter(CORE_WRITER).sendRawAction(
            encodeSendAsset(destination, destinationDex, token, coreAmount)
        );
    }

    /**
     * @notice Reads a token's HyperCore metadata
     * @dev Values match HyperCore state when the current HyperEVM block was built
     * @param token HyperCore token index
     * @return info Token metadata
     */
    function tokenInfo(
        uint32 token
    ) internal view returns (TokenInfo memory info) {
        (bool success, bytes memory result) = TOKEN_INFO_PRECOMPILE.staticcall(
            abi.encode(token)
        );
        if (!success) revert PrecompileCallFailed(TOKEN_INFO_PRECOMPILE);
        info = abi.decode(result, (TokenInfo));
    }

    /**
     * @notice Reads an account's available HyperCore spot balance for a token
     * @dev Values match HyperCore state when the current HyperEVM block was built, so value
     *      credited by this transaction's own EVM→Core transfers is not included
     * @param account HyperCore account
     * @param token HyperCore token index
     * @return total The available balance (total minus hold), in core wei
     */
    function spotAvailable(
        address account,
        uint64 token
    ) internal view returns (uint64) {
        (bool success, bytes memory result) = SPOT_BALANCE_PRECOMPILE
            .staticcall(abi.encode(account, token));
        if (!success) revert PrecompileCallFailed(SPOT_BALANCE_PRECOMPILE);
        SpotBalance memory balance = abi.decode(result, (SpotBalance));
        return balance.total - balance.hold;
    }

    /**
     * @notice Whether `account` exists on HyperCore
     * @dev An account that did not exist when the block was built cannot submit CoreWriter
     *      actions, and a first inbound transaction costs a quote token
     */
    function coreUserExists(address account) internal view returns (bool) {
        (bool success, bytes memory result) = CORE_USER_EXISTS_PRECOMPILE
            .staticcall(abi.encode(account));
        if (!success) revert PrecompileCallFailed(CORE_USER_EXISTS_PRECOMPILE);
        return abi.decode(result, (bool));
    }

    /**
     * @notice Whether a core-wei amount arrives on HyperEVM without a remainder
     * @param coreAmount Amount in core wei
     * @param evmExtraWeiDecimals HyperEVM decimals minus HyperCore wei decimals
     * @return True when the HyperEVM amount is exact
     */
    function isCoreAmountExact(
        uint64 coreAmount,
        int8 evmExtraWeiDecimals
    ) internal pure returns (bool) {
        if (evmExtraWeiDecimals >= 0) return true;
        return coreAmount % _scale(evmExtraWeiDecimals) == 0;
    }

    /**
     * @notice Splits a HyperEVM amount into the part that converts exactly to core wei
     * @param evmAmount Amount in HyperEVM units
     * @param evmExtraWeiDecimals HyperEVM decimals minus HyperCore wei decimals
     * @return exactEvmAmount Largest amount not above `evmAmount` that converts exactly
     * @return coreAmount `exactEvmAmount` in core wei
     */
    function evmToCoreAmount(
        uint256 evmAmount,
        int8 evmExtraWeiDecimals
    ) internal pure returns (uint256 exactEvmAmount, uint64 coreAmount) {
        uint256 scale = _scale(evmExtraWeiDecimals);
        uint256 core;
        if (evmExtraWeiDecimals >= 0) {
            core = evmAmount / scale;
            exactEvmAmount = core * scale;
        } else {
            core = evmAmount * scale;
            exactEvmAmount = evmAmount;
        }
        if (core > type(uint64).max) revert CoreAmountOverflow(core);
        coreAmount = uint64(core);
    }

    /**
     * @notice Minimum value to attach to a Core→EVM sweep so the caller, not the swept
     *      balance, pays the transfer's fee
     * @dev Covers the official 200k-gas Core→EVM fee at the next block's base fee, with a 9/8
     *      margin, rounded UP to a whole 1e10 (one HyperCore wei of HYPE is 1e10 HyperEVM wei),
     *      so the fee never falls back to the swept token
     * @return The floor, in HyperEVM wei
     */
    function coreToEvmFeeFloor() internal view returns (uint256) {
        uint256 fee = (CORE_TO_EVM_GAS * block.basefee * 9) / 8;
        return ((fee + HYPE_UNIT - 1) / HYPE_UNIT) * HYPE_UNIT;
    }

    /**
     * @notice 10 to the power of the magnitude of `evmExtraWeiDecimals`
     * @param evmExtraWeiDecimals HyperEVM decimals minus HyperCore wei decimals
     * @return Scale factor between the two units
     */
    function _scale(int8 evmExtraWeiDecimals) private pure returns (uint256) {
        int256 extra = int256(evmExtraWeiDecimals);
        return 10 ** uint256(extra < 0 ? -extra : extra);
    }
}
