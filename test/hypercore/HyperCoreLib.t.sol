// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";

import {HyperCoreLib} from "../../contracts/hypercore/HyperCoreLib.sol";

contract HyperCoreLibHarness {
    function systemAddress(uint64 tokenIndex) external pure returns (address) {
        return HyperCoreLib.systemAddress(tokenIndex);
    }

    function encodeSendAsset(
        address destination,
        uint32 destinationDex,
        uint64 token,
        uint64 coreAmount
    ) external pure returns (bytes memory) {
        return
            HyperCoreLib.encodeSendAsset(
                destination,
                destinationDex,
                token,
                coreAmount
            );
    }

    function isCoreAmountExact(
        uint64 coreAmount,
        int8 evmExtraWeiDecimals
    ) external pure returns (bool) {
        return HyperCoreLib.isCoreAmountExact(coreAmount, evmExtraWeiDecimals);
    }

    function evmToCoreAmount(
        uint256 evmAmount,
        int8 evmExtraWeiDecimals
    ) external pure returns (uint256, uint64) {
        return HyperCoreLib.evmToCoreAmount(evmAmount, evmExtraWeiDecimals);
    }
}

contract HyperCoreLibTest is Test {
    HyperCoreLibHarness internal lib;

    function setUp() public {
        lib = new HyperCoreLibHarness();
    }

    function test_systemAddress_matchesDocumentedLayout() public view {
        // Hyperliquid's documented example: index 200
        assertEq(
            lib.systemAddress(200),
            0x20000000000000000000000000000000000000C8
        );
        // USDT0 (index 268) and USDC (index 0) on mainnet
        assertEq(
            lib.systemAddress(268),
            0x200000000000000000000000000000000000010C
        );
        assertEq(
            lib.systemAddress(0),
            0x2000000000000000000000000000000000000000
        );
    }

    function test_encodeSendAsset_usesVersionOneActionThirteenFromSpot()
        public
        view
    {
        address destination = address(0xBEEF);
        bytes memory data = lib.encodeSendAsset(
            destination,
            type(uint32).max,
            268,
            123_456_700
        );

        assertEq(data.length, 4 + 6 * 32);
        assertEq(uint8(data[0]), 1);
        assertEq(uint8(data[1]), 0);
        assertEq(uint8(data[2]), 0);
        assertEq(uint8(data[3]), 13);

        bytes memory expectedBody = abi.encode(
            destination,
            address(0),
            type(uint32).max,
            type(uint32).max,
            uint64(268),
            uint64(123_456_700)
        );
        for (uint256 i; i < expectedBody.length; ++i) {
            assertEq(data[i + 4], expectedBody[i]);
        }
    }

    function test_isCoreAmountExact_negativeOffsetNeedsWholeEvmUnits()
        public
        view
    {
        assertTrue(lib.isCoreAmountExact(100, -2));
        assertTrue(lib.isCoreAmountExact(123_456_700, -2));
        assertFalse(lib.isCoreAmountExact(123, -2));
        assertFalse(lib.isCoreAmountExact(1, -1));
    }

    function test_isCoreAmountExact_nonNegativeOffsetIsAlwaysExact()
        public
        view
    {
        assertTrue(lib.isCoreAmountExact(1, 0));
        assertTrue(lib.isCoreAmountExact(1, 10));
        assertTrue(lib.isCoreAmountExact(type(uint64).max, 18));
    }

    function test_evmToCoreAmount_negativeOffsetScalesUp() public view {
        (uint256 exact, uint64 core) = lib.evmToCoreAmount(1_234_567, -2);
        assertEq(exact, 1_234_567);
        assertEq(core, 123_456_700);
    }

    function test_evmToCoreAmount_positiveOffsetFloorsToWholeCoreWei()
        public
        view
    {
        // Docs' PURR example: Core 5 wei decimals, HyperEVM 18
        (uint256 exact, uint64 core) = lib.evmToCoreAmount(5e13 + 7, 13);
        assertEq(exact, 5e13);
        assertEq(core, 5);

        // Native HYPE: 18 HyperEVM decimals, 8 core wei decimals
        (exact, core) = lib.evmToCoreAmount(1e18 + 5, 10);
        assertEq(exact, 1e18);
        assertEq(core, 1e8);

        (exact, core) = lib.evmToCoreAmount(42, 0);
        assertEq(exact, 42);
        assertEq(core, 42);
    }

    function test_evmToCoreAmount_belowOneCoreWeiIsZero() public view {
        (uint256 exact, uint64 core) = lib.evmToCoreAmount(9_999_999_999, 10);
        assertEq(exact, 0);
        assertEq(core, 0);
    }

    function test_evmToCoreAmount_revertsAboveUint64() public {
        uint256 tooLarge = uint256(type(uint64).max);
        vm.expectRevert(
            abi.encodeWithSelector(
                HyperCoreLib.CoreAmountOverflow.selector,
                tooLarge * 100
            )
        );
        lib.evmToCoreAmount(tooLarge, -2);
    }
}
