// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Vm} from "forge-std/Test.sol";

import {HyperCoreTestBase} from "./HyperCoreTestBase.sol";
import {HyperCoreLib} from "../../contracts/hypercore/HyperCoreLib.sol";
import {HyperCoreVaultFunder} from "../../contracts/hypercore/HyperCoreVaultFunder.sol";
import {HyperCoreVaultFunderFactory} from "../../contracts/hypercore/HyperCoreVaultFunderFactory.sol";
import {Portal} from "../../contracts/Portal.sol";
import {TestERC20} from "../../contracts/test/TestERC20.sol";
import {
    Intent,
    Route,
    Reward,
    TokenAmount,
    Call
} from "../../contracts/types/Intent.sol";

/// @dev Griefer that loops sweeps in one transaction: after the first, the per-block guard
///      must stop it
contract SweepLoopAttacker {
    uint256 internal attempts;

    constructor() payable {}

    function attack(
        HyperCoreVaultFunderFactory factory,
        address vault,
        uint64 token,
        uint256 value,
        uint256 times
    ) external {
        attempts = 0;
        for (uint256 i; i < times; ++i) {
            try factory.sweepToEvm{value: value}(vault, token) {
                ++attempts;
            } catch {}
        }
    }

    function successfulAttempts() external view returns (uint256) {
        return attempts;
    }
}

contract HyperCoreVaultFunderTest is HyperCoreTestBase {
    event FunderDeployed(address indexed vault, address indexed funder);
    event CoreToEvmRequested(
        address indexed vault,
        uint64 indexed token,
        uint64 coreAmount,
        uint256 gasHype
    );
    event Forwarded(
        address indexed vault,
        address indexed token,
        uint256 amount
    );

    HyperCoreVaultFunderFactory internal factory;
    TestERC20 internal usdt0;

    address internal vault = makeAddr("vault");
    address internal anyone = makeAddr("anyone");

    /// @dev A large base fee so the fee floor is comfortably above zero in every test
    uint256 internal baseFee = 1 gwei;

    function setUp() public {
        _installHyperCore();
        vm.fee(baseFee);
        factory = new HyperCoreVaultFunderFactory(HYPE_INDEX);
        usdt0 = new TestERC20("USDT0", "USDT0");
        _setTokenInfo(USDT0_INDEX, address(usdt0), -2);
        _setTokenInfo(UNLINKED_INDEX, address(0), 0);
        // Funder accounts exist by default; tests opt out per account
        _setCoreUserExists(factory.getFunderAddress(vault), true);
        _setCoreUserExists(
            factory.getFunderAddress(makeAddr("otherVault")),
            true
        );

        // The test contract itself pays the sweep value in most tests
        vm.deal(address(this), 10_000 ether);
    }

    /// @dev The 9/8-margin fee floor the contract uses, in HyperEVM wei
    function _floor() internal view returns (uint256) {
        return factory.coreToEvmFeeFloor();
    }

    // ============ Deployment ============

    function test_deploy_landsOnPredictedAddressAndBindsVault() public {
        address predicted = factory.getFunderAddress(vault);
        assertFalse(factory.isDeployed(vault));

        vm.expectEmit(true, true, false, false, address(factory));
        emit FunderDeployed(vault, predicted);
        vm.prank(anyone);
        address funder = factory.deploy(vault);

        assertEq(funder, predicted);
        assertTrue(factory.isDeployed(vault));
        assertEq(HyperCoreVaultFunder(payable(funder)).vault(), vault);
        assertEq(
            HyperCoreVaultFunder(payable(funder)).HYPE_TOKEN_INDEX(),
            HYPE_INDEX
        );
        // Idempotent: a second call returns the same funder
        assertEq(factory.deploy(vault), funder);
    }

    function test_getFunderAddress_isDistinctPerVault() public {
        assertTrue(
            factory.getFunderAddress(vault) !=
                factory.getFunderAddress(makeAddr("otherVault"))
        );
    }

    function test_deploy_revertsForZeroVault() public {
        vm.expectRevert(HyperCoreVaultFunderFactory.InvalidVault.selector);
        factory.deploy(address(0));
    }

    function test_deploy_refusesSystemAddresses() public {
        // HyperCore system address of token 268 (first byte 0x20, then zeros and the index)
        address systemAddress = HyperCoreLib.systemAddress(268);
        vm.expectRevert(
            abi.encodeWithSelector(
                HyperCoreVaultFunderFactory.ReservedAddress.selector,
                systemAddress
            )
        );
        factory.deploy(systemAddress);

        vm.expectRevert(
            abi.encodeWithSelector(
                HyperCoreVaultFunderFactory.ReservedAddress.selector,
                HyperCoreLib.HYPE_SYSTEM_ADDRESS
            )
        );
        factory.deploy(HyperCoreLib.HYPE_SYSTEM_ADDRESS);

        vm.expectRevert(
            abi.encodeWithSelector(
                HyperCoreVaultFunderFactory.ReservedAddress.selector,
                HyperCoreLib.CORE_WRITER
            )
        );
        factory.deploy(HyperCoreLib.CORE_WRITER);

        vm.expectRevert(
            abi.encodeWithSelector(
                HyperCoreVaultFunderFactory.ReservedAddress.selector,
                address(0xfffe)
            )
        );
        factory.deploy(address(0xfffe));
    }

    function test_initialize_isFactoryOnlyAndOnce() public {
        HyperCoreVaultFunder funder = HyperCoreVaultFunder(
            payable(factory.deploy(vault))
        );
        vm.expectRevert(HyperCoreVaultFunder.AlreadyInitialized.selector);
        funder.initialize(anyone);

        HyperCoreVaultFunder implementation = HyperCoreVaultFunder(
            payable(factory.FUNDER_IMPLEMENTATION())
        );
        vm.prank(anyone);
        vm.expectRevert(HyperCoreVaultFunder.OnlyFactory.selector);
        implementation.initialize(anyone);
    }

    function test_implementation_refusesToActUninitialized() public {
        HyperCoreVaultFunder implementation = HyperCoreVaultFunder(
            payable(factory.FUNDER_IMPLEMENTATION())
        );
        uint256 floorValue = _floor();
        vm.expectRevert(HyperCoreVaultFunder.NotInitialized.selector);
        implementation.sweepToEvm{value: floorValue}(USDT0_INDEX);
        vm.expectRevert(HyperCoreVaultFunder.NotInitialized.selector);
        implementation.forward(address(usdt0));
    }

    // ============ coreToEvmFeeFloor ============

    function test_feeFloor_is200kGasAtBaseFeeWithMarginRoundedUpToCoreWei()
        public
    {
        vm.fee(0.1 gwei);
        // 200_000 * 0.1 gwei * 9/8 = 2.25e13, already a multiple of 1e10
        assertEq(factory.coreToEvmFeeFloor(), 2.25e13);
    }

    function test_feeFloor_matchesTheLibFormula() public {
        assertEq(factory.coreToEvmFeeFloor(), HyperCoreLib.coreToEvmFeeFloor());
        HyperCoreVaultFunder funder = HyperCoreVaultFunder(
            payable(factory.deploy(vault))
        );
        assertEq(funder.coreToEvmFeeFloor(), factory.coreToEvmFeeFloor());
    }

    // ============ sweepToEvm ============

    function test_sweepToEvm_sendsTheWholeStartOfBlockBalance() public {
        address funder = factory.getFunderAddress(vault);
        _setSpotBalance(funder, USDT0_INDEX, 123_456_700, 0);

        vm.expectEmit(true, true, false, true, HyperCoreLib.CORE_WRITER);
        emit RawAction(
            funder,
            _sendAsset(USDT0_SYSTEM_ADDRESS, USDT0_INDEX, 123_456_700)
        );
        vm.expectEmit(true, true, false, true, funder);
        emit CoreToEvmRequested(vault, USDT0_INDEX, 123_456_700, _floor());

        vm.prank(anyone);
        factory.sweepToEvm{value: _floor()}(vault, USDT0_INDEX);
    }

    function test_sweepToEvm_deductsHoldsAndFloorsNegativeOffsetTokens()
        public
    {
        address funder = factory.getFunderAddress(vault);
        // 123456789 total, 89 on hold: available 123456700, already exact for USDT0 (-2)
        _setSpotBalance(funder, USDT0_INDEX, 123_456_789, 89);
        vm.recordLogs();

        vm.prank(anyone);
        factory.sweepToEvm{value: _floor()}(vault, USDT0_INDEX);
        (, , , , uint64 sentToken, uint64 sentAmount) = _lastSendAssetFields();
        assertEq(sentToken, USDT0_INDEX);
        assertEq(sentAmount, 123_456_700);

        // 123 tokens with -2: floor to 100 core wei (1 HyperEVM unit)
        _setSpotBalance(funder, USDT0_INDEX, 123, 0);
        vm.roll(block.number + 1);
        vm.recordLogs();
        vm.prank(anyone);
        factory.sweepToEvm{value: _floor()}(vault, USDT0_INDEX);
        (, , , , , sentAmount) = _lastSendAssetFields();
        assertEq(sentAmount, 100);
    }

    function test_sweepToEvm_refusesUnlinkedToken() public {
        factory.deploy(vault);
        uint256 floorValue = _floor();
        vm.expectRevert(
            abi.encodeWithSelector(
                HyperCoreVaultFunder.TokenNotLinked.selector,
                UNLINKED_INDEX
            )
        );
        factory.sweepToEvm{value: floorValue}(vault, UNLINKED_INDEX);
    }

    function test_sweepToEvm_refusesTokenUnknownToHyperCore() public {
        factory.deploy(vault);
        uint256 floorValue = _floor();
        vm.expectRevert(
            abi.encodeWithSelector(
                HyperCoreLib.PrecompileCallFailed.selector,
                HyperCoreLib.TOKEN_INFO_PRECOMPILE
            )
        );
        factory.sweepToEvm{value: floorValue}(vault, 999);
    }

    function test_sweepToEvm_refusesIndexBeyondPrecompileRange() public {
        factory.deploy(vault);
        uint64 token = uint64(type(uint32).max) + 1;
        uint256 floorValue = _floor();
        vm.expectRevert(
            abi.encodeWithSelector(
                HyperCoreVaultFunder.TokenIndexOutOfRange.selector,
                token
            )
        );
        factory.sweepToEvm{value: floorValue}(vault, token);
    }

    function test_sweepToEvm_refusesZeroSweepableAmount() public {
        factory.deploy(vault);
        _setSpotBalance(factory.getFunderAddress(vault), USDT0_INDEX, 55, 0);
        uint256 floorValue = _floor();
        vm.expectRevert(HyperCoreVaultFunder.ZeroAmount.selector);
        factory.sweepToEvm{value: floorValue}(vault, USDT0_INDEX);
    }

    function test_sweepToEvm_refusesFeeBelowTheFloor() public {
        factory.deploy(vault);
        uint256 below = _floor() - 1;
        vm.deal(anyone, below);
        vm.prank(anyone);
        uint256 floorValue = _floor();
        vm.expectRevert(
            abi.encodeWithSelector(
                HyperCoreVaultFunder.InsufficientFee.selector,
                below,
                floorValue
            )
        );
        factory.sweepToEvm{value: below}(vault, USDT0_INDEX);

        // At the floor is accepted
        vm.deal(anyone, _floor());
        _setSpotBalance(factory.getFunderAddress(vault), USDT0_INDEX, 1e8, 0);
        vm.prank(anyone);
        factory.sweepToEvm{value: _floor()}(vault, USDT0_INDEX);
    }

    function test_sweepToEvm_refusesFeeThatIsNotWholeCoreWei() public {
        factory.deploy(vault);
        uint256 oddFloor = _floor() + 1;
        vm.deal(anyone, oddFloor);
        _setSpotBalance(factory.getFunderAddress(vault), USDT0_INDEX, 1e8, 0);
        vm.prank(anyone);
        vm.expectRevert(
            abi.encodeWithSelector(
                HyperCoreVaultFunder.AmountNotExact.selector,
                HYPE_INDEX,
                oddFloor
            )
        );
        factory.sweepToEvm{value: oddFloor}(vault, USDT0_INDEX);
    }

    function test_sweepToEvm_allowsOneSweepPerTokenPerBlock() public {
        factory.deploy(vault);
        _setSpotBalance(factory.getFunderAddress(vault), USDT0_INDEX, 1e8, 0);
        vm.deal(anyone, 10 * _floor());

        vm.prank(anyone);
        factory.sweepToEvm{value: _floor()}(vault, USDT0_INDEX);
        uint256 secondFloor = _floor();
        vm.expectRevert(
            abi.encodeWithSelector(
                HyperCoreVaultFunder.SweepAlreadyRequested.selector,
                USDT0_INDEX
            )
        );
        factory.sweepToEvm{value: secondFloor}(vault, USDT0_INDEX);

        // Other tokens are unaffected; a later block lets it sweep again
        vm.roll(block.number + 1);
        vm.prank(anyone);
        factory.sweepToEvm{value: _floor()}(vault, USDT0_INDEX);
    }

    function test_attackerLoopingSweepsSucceedsOnlyOncePerBlock() public {
        factory.deploy(vault);
        _setSpotBalance(factory.getFunderAddress(vault), USDT0_INDEX, 1e8, 0);
        SweepLoopAttacker attacker = new SweepLoopAttacker{
            value: 100 * _floor()
        }();

        attacker.attack(factory, vault, USDT0_INDEX, _floor(), 100);
        assertEq(attacker.successfulAttempts(), 1);
    }

    function test_sweepToEvm_refusesMissingCoreAccount() public {
        factory.deploy(vault);
        _setCoreUserExists(factory.getFunderAddress(vault), false);
        uint256 floorValue = _floor();
        vm.expectRevert(HyperCoreVaultFunder.CoreAccountMissing.selector);
        factory.sweepToEvm{value: floorValue}(vault, USDT0_INDEX);
    }

    function test_sweepToEvm_sendsHypeToHypeSystemAddressWithoutTokenInfo()
        public
    {
        // No token info is registered for HYPE: reading it would revert
        address funder = factory.getFunderAddress(vault);
        _setSpotBalance(funder, HYPE_INDEX, 5e8, 0);

        vm.expectEmit(true, true, false, true, HyperCoreLib.CORE_WRITER);
        emit RawAction(
            funder,
            _sendAsset(HyperCoreLib.HYPE_SYSTEM_ADDRESS, HYPE_INDEX, 5e8)
        );

        factory.sweepToEvm{value: _floor()}(vault, HYPE_INDEX);
    }

    function test_sweepToEvm_neverSweepsItsOwnFeeHype() public {
        address funder = factory.getFunderAddress(vault);
        // Fee floor 2.3e13 core wei sits on Core for HYPE after the value transfer;
        // the start-of-block USDT0 balance is 1e8. The sweep must send 1e8, not more.
        _setSpotBalance(funder, USDT0_INDEX, 1e8, 0);
        // HYPE start-of-block balance is zero: the fee arrives only in this block
        _setSpotBalance(funder, HYPE_INDEX, 0, 0);
        vm.recordLogs();

        vm.prank(anyone);
        factory.sweepToEvm{value: _floor()}(vault, USDT0_INDEX);
        (, , , , uint64 sentToken, uint64 sentAmount) = _lastSendAssetFields();
        assertEq(sentToken, USDT0_INDEX);
        assertEq(sentAmount, 1e8);
    }

    function test_sweepToEvm_movesGasHypeToCoreBeforeTheAction() public {
        address funder = factory.getFunderAddress(vault);
        _setSpotBalance(funder, USDT0_INDEX, 1e8, 0);
        uint256 gasHype = _floor();
        vm.deal(anyone, gasHype);

        vm.recordLogs();
        vm.prank(anyone);
        factory.sweepToEvm{value: gasHype}(vault, USDT0_INDEX);
        Vm.Log[] memory logs = vm.getRecordedLogs();

        uint256 receivedAt = type(uint256).max;
        uint256 actionAt = type(uint256).max;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == HyperCoreLib.HYPE_SYSTEM_ADDRESS) {
                assertEq(address(uint160(uint256(logs[i].topics[1]))), funder);
                assertEq(abi.decode(logs[i].data, (uint256)), gasHype);
                receivedAt = i;
            }
            if (logs[i].emitter == HyperCoreLib.CORE_WRITER) actionAt = i;
        }
        assertLt(receivedAt, actionAt);
        assertEq(HyperCoreLib.HYPE_SYSTEM_ADDRESS.balance, gasHype);
        assertEq(funder.balance, 0);
    }

    function test_sweepToEvm_failsWithoutCoreWriter() public {
        factory.deploy(vault);
        _setSpotBalance(factory.getFunderAddress(vault), USDT0_INDEX, 1e8, 0);
        vm.etch(HyperCoreLib.CORE_WRITER, "");
        uint256 floorValue = _floor();
        vm.expectRevert();
        factory.sweepToEvm{value: floorValue}(vault, USDT0_INDEX);
    }

    function testFuzz_sweepToEvm_alwaysTargetsTheTokensSystemAddress(
        address caller,
        uint32 token,
        uint64 total,
        uint64 hold
    ) public {
        vm.assume(token != HYPE_INDEX && token != UNLINKED_INDEX);
        vm.assume(token <= type(uint32).max);
        vm.assume(total >= hold);
        vm.assume(total > hold);
        _setTokenInfo(token, address(usdt0), 0);
        address funder = factory.getFunderAddress(vault);
        _setSpotBalance(funder, token, total, hold);

        vm.deal(caller, _floor());
        vm.recordLogs();
        vm.prank(caller);
        factory.sweepToEvm{value: _floor()}(vault, token);
        (address user, bytes memory data) = _onlyRawAction();

        (
            address destination,
            address subAccount,
            uint32 sourceDex,
            uint32 destinationDex,
            uint64 sentToken,
            uint64 sentAmount
        ) = _decodeSendAsset(data);
        assertEq(user, funder);
        assertEq(
            destination,
            address(uint160((uint256(0x20) << 152) | uint256(token)))
        );
        assertEq(subAccount, address(0));
        assertEq(sourceDex, type(uint32).max);
        assertEq(destinationDex, type(uint32).max);
        assertEq(sentToken, token);
        assertEq(sentAmount, total - hold);
    }

    // ============ forward ============

    function test_forward_paysWholeBalanceToVaultForAnyCaller() public {
        address funder = factory.getFunderAddress(vault);
        // HyperCore credits the funder's own HyperEVM address
        usdt0.mint(funder, 1_234_567);

        vm.expectEmit(true, true, false, true, funder);
        emit Forwarded(vault, address(usdt0), 1_234_567);
        vm.prank(anyone);
        uint256 paid = factory.forward(vault, address(usdt0));

        assertEq(paid, 1_234_567);
        assertEq(usdt0.balanceOf(vault), 1_234_567);
        assertEq(usdt0.balanceOf(funder), 0);
    }

    function test_forward_refusesEmptyBalance() public {
        factory.deploy(vault);
        vm.expectRevert(HyperCoreVaultFunder.ZeroAmount.selector);
        factory.forward(vault, address(usdt0));
    }

    function test_forwardNative_paysWholeNativeBalanceToVault() public {
        address funder = factory.getFunderAddress(vault);
        vm.deal(funder, 3 ether);

        vm.prank(anyone);
        uint256 paid = factory.forwardNative(vault);

        assertEq(paid, 3 ether);
        assertEq(vault.balance, 3 ether);
        assertEq(funder.balance, 0);
    }

    function test_forwardNative_refusesEmptyBalance() public {
        factory.deploy(vault);
        vm.expectRevert(HyperCoreVaultFunder.ZeroAmount.selector);
        factory.forwardNative(vault);
    }

    // ============ Portal vault ============

    function test_forward_fundsThePortalIntentVault() public {
        Portal portal = new Portal(address(0));

        TokenAmount[] memory rewardTokens = new TokenAmount[](1);
        rewardTokens[0] = TokenAmount({token: address(usdt0), amount: 1e6});
        Intent memory intent = Intent({
            destination: 10,
            route: Route({
                salt: keccak256("hypercore-funder"),
                deadline: uint64(block.timestamp + 1 days),
                portal: makeAddr("destinationPortal"),
                nativeAmount: 0,
                tokens: new TokenAmount[](0),
                calls: new Call[](0)
            }),
            reward: Reward({
                deadline: uint64(block.timestamp + 1 days),
                creator: makeAddr("creator"),
                prover: makeAddr("prover"),
                nativeAmount: 0,
                tokens: rewardTokens
            })
        });
        address intentVault = portal.intentVaultAddress(intent);
        address funder = factory.getFunderAddress(intentVault);
        assertFalse(portal.isIntentFunded(intent));

        // HyperCore credits the funder after its sweep; the funder may not be deployed yet
        usdt0.mint(funder, 1e6);
        factory.forward(intentVault, address(usdt0));

        assertTrue(portal.isIntentFunded(intent));
        assertEq(usdt0.balanceOf(intentVault), 1e6);
    }
}
