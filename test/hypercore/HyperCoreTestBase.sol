// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test, Vm} from "forge-std/Test.sol";

import {HyperCoreLib} from "../../contracts/hypercore/HyperCoreLib.sol";
import {
    MockCoreWriter,
    MockCoreUserExistsPrecompile,
    MockHypeSystem,
    MockSpotBalancePrecompile,
    MockTokenInfoPrecompile
} from "../mocks/HyperCoreMocks.sol";

/**
 * @notice Installs HyperCore system-contract stand-ins at their HyperEVM addresses
 */
abstract contract HyperCoreTestBase is Test {
    /// @dev Mainnet HYPE index (live spotMeta)
    uint64 internal constant HYPE_INDEX = 150;
    /// @dev Mainnet USDT0 index (live spotMeta); Core 8 wei decimals, HyperEVM 6
    uint64 internal constant USDT0_INDEX = 268;
    /// @dev USDT0's system address, written out rather than derived
    address internal constant USDT0_SYSTEM_ADDRESS =
        0x200000000000000000000000000000000000010C;
    /// @dev A positive-offset token: Core 5 wei decimals, HyperEVM 18 (the docs' PURR example)
    uint64 internal constant PURR_INDEX = 1;
    /// @dev A token without a linked HyperEVM contract
    uint64 internal constant UNLINKED_INDEX = 400;

    event RawAction(address indexed user, bytes data);
    event Received(address indexed user, uint256 amount);

    MockTokenInfoPrecompile internal tokenInfoPrecompile;
    MockSpotBalancePrecompile internal spotBalancePrecompile;
    MockCoreUserExistsPrecompile internal coreUserExistsPrecompile;

    /// @dev Raw actions recorded since the last vm.recordLogs
    Vm.Log[] internal recordedLogs;
    bool internal recording;

    function _installHyperCore() internal {
        vm.etch(HyperCoreLib.CORE_WRITER, address(new MockCoreWriter()).code);
        vm.etch(
            HyperCoreLib.TOKEN_INFO_PRECOMPILE,
            address(new MockTokenInfoPrecompile()).code
        );
        vm.etch(
            HyperCoreLib.SPOT_BALANCE_PRECOMPILE,
            address(new MockSpotBalancePrecompile()).code
        );
        vm.etch(
            HyperCoreLib.CORE_USER_EXISTS_PRECOMPILE,
            address(new MockCoreUserExistsPrecompile()).code
        );
        vm.etch(
            HyperCoreLib.HYPE_SYSTEM_ADDRESS,
            address(new MockHypeSystem()).code
        );
        tokenInfoPrecompile = MockTokenInfoPrecompile(
            HyperCoreLib.TOKEN_INFO_PRECOMPILE
        );
        spotBalancePrecompile = MockSpotBalancePrecompile(
            HyperCoreLib.SPOT_BALANCE_PRECOMPILE
        );
        coreUserExistsPrecompile = MockCoreUserExistsPrecompile(
            HyperCoreLib.CORE_USER_EXISTS_PRECOMPILE
        );
    }

    function _setTokenInfo(
        uint64 index,
        address evmContract,
        int8 evmExtraWeiDecimals
    ) internal {
        HyperCoreLib.TokenInfo memory info;
        info.name = "TOKEN";
        info.spots = new uint64[](2);
        info.spots[0] = 1;
        info.spots[1] = 7;
        info.evmContract = evmContract;
        info.weiDecimals = 8;
        info.evmExtraWeiDecimals = evmExtraWeiDecimals;
        tokenInfoPrecompile.setTokenInfo(uint32(index), info);
    }

    function _setSpotBalance(
        address account,
        uint64 token,
        uint64 total,
        uint64 hold
    ) internal {
        spotBalancePrecompile.setSpotBalance(account, token, total, hold);
    }

    /// @dev Defaults every account to existing, like a chain where most accounts exist
    function _setCoreUserExists(address account, bool userExists) internal {
        coreUserExistsPrecompile.setCoreUserExists(account, userExists);
    }

    function _sendAsset(
        address destination,
        uint64 token,
        uint64 coreAmount
    ) internal pure returns (bytes memory) {
        return
            abi.encodePacked(
                uint8(1),
                uint24(13),
                abi.encode(
                    destination,
                    address(0),
                    type(uint32).max,
                    type(uint32).max,
                    token,
                    coreAmount
                )
            );
    }

    /// @dev The single RawAction logged by CoreWriter since vm.recordLogs
    function _onlyRawAction()
        internal
        returns (address user, bytes memory data)
    {
        return _onlyRawAction(vm.getRecordedLogs());
    }

    /// @dev The most recent RawAction in `logs`, decoded as a send-asset, fields only
    function _lastSendAssetFields()
        internal
        returns (
            address destination,
            address subAccount,
            uint32 sourceDex,
            uint32 destinationDex,
            uint64 token,
            uint64 coreAmount
        )
    {
        (, bytes memory data) = _onlyRawAction();
        (
            destination,
            subAccount,
            sourceDex,
            destinationDex,
            token,
            coreAmount
        ) = _decodeSendAsset(data);
    }

    /// @dev The single RawAction logged by CoreWriter in `logs`
    function _onlyRawAction(
        Vm.Log[] memory logs
    ) internal pure returns (address user, bytes memory data) {
        bytes32 topic = keccak256("RawAction(address,bytes)");
        uint256 found;
        for (uint256 i; i < logs.length; ++i) {
            if (
                logs[i].emitter == HyperCoreLib.CORE_WRITER &&
                logs[i].topics[0] == topic
            ) {
                user = address(uint160(uint256(logs[i].topics[1])));
                data = abi.decode(logs[i].data, (bytes));
                ++found;
            }
        }
        require(found == 1, "expected exactly one RawAction");
    }

    /// @dev The most recent RawAction in `logs`, decoded as a send-asset
    function _lastSendAsset()
        internal
        returns (
            address user,
            bytes memory data,
            address destination,
            address subAccount,
            uint32 sourceDex,
            uint32 destinationDex,
            uint64 token,
            uint64 coreAmount
        )
    {
        (user, data) = _onlyRawAction();
        (
            destination,
            subAccount,
            sourceDex,
            destinationDex,
            token,
            coreAmount
        ) = _decodeSendAsset(data);
    }

    function _decodeSendAsset(
        bytes memory data
    )
        internal
        pure
        returns (
            address destination,
            address subAccount,
            uint32 sourceDex,
            uint32 destinationDex,
            uint64 token,
            uint64 coreAmount
        )
    {
        require(data.length == 4 + 6 * 32, "send-asset length");
        require(
            data[0] == 0x01 &&
                data[1] == 0x00 &&
                data[2] == 0x00 &&
                data[3] == 0x0d,
            "send-asset header"
        );
        bytes memory body = new bytes(data.length - 4);
        for (uint256 i; i < body.length; ++i) body[i] = data[i + 4];
        return
            abi.decode(
                body,
                (address, address, uint32, uint32, uint64, uint64)
            );
    }
}
