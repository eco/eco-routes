// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {HyperCoreTestBase} from "./HyperCoreTestBase.sol";
import {HyperCoreLib} from "../../contracts/hypercore/HyperCoreLib.sol";
import {HyperCoreDepositor} from "../../contracts/hypercore/HyperCoreDepositor.sol";
import {HyperCoreDepositorFactory} from "../../contracts/hypercore/HyperCoreDepositorFactory.sol";
import {Portal} from "../../contracts/Portal.sol";
import {TestERC20} from "../../contracts/test/TestERC20.sol";
import {
    Intent,
    Route,
    Reward,
    TokenAmount,
    Call
} from "../../contracts/types/Intent.sol";

contract HyperCoreDepositorTest is HyperCoreTestBase {
    event DepositorDeployed(
        address indexed recipient,
        address indexed depositor
    );
    event BridgedToCore(
        address indexed recipient,
        address indexed token,
        uint64 indexed coreToken,
        uint256 evmAmount,
        uint64 coreAmount
    );

    event ForwardToCoreRequested(
        address indexed recipient,
        uint64 indexed coreToken,
        uint64 coreAmount
    );

    HyperCoreDepositorFactory internal factory;
    TestERC20 internal usdt0;
    TestERC20 internal purr;

    address internal recipient = makeAddr("coreRecipient");
    address internal anyone = makeAddr("anyone");

    function setUp() public {
        _installHyperCore();
        factory = new HyperCoreDepositorFactory(HYPE_INDEX);
        usdt0 = new TestERC20("USDT0", "USDT0");
        purr = new TestERC20("PURR", "PURR");
        _setTokenInfo(USDT0_INDEX, address(usdt0), -2);
        _setTokenInfo(PURR_INDEX, address(purr), 13);
        _setTokenInfo(UNLINKED_INDEX, address(0), 0);
        // Depositor and recipient exist on HyperCore unless a test says otherwise
        _setCoreUserExists(factory.getDepositorAddress(recipient), true);
        _setCoreUserExists(recipient, true);
        _setCoreUserExists(
            factory.getDepositorAddress(makeAddr("otherRecipient")),
            true
        );
    }

    // ============ Deployment ============

    function test_deploy_landsOnPredictedAddressAndBindsRecipient() public {
        address predicted = factory.getDepositorAddress(recipient);
        assertFalse(factory.isDeployed(recipient));

        vm.expectEmit(true, true, false, false, address(factory));
        emit DepositorDeployed(recipient, predicted);
        vm.prank(anyone);
        address depositor = factory.deploy(recipient);

        assertEq(depositor, predicted);
        assertEq(HyperCoreDepositor(payable(depositor)).recipient(), recipient);
        assertEq(factory.deploy(recipient), depositor);
        assertTrue(
            factory.getDepositorAddress(makeAddr("otherRecipient")) != depositor
        );
    }

    function test_deploy_revertsForZeroRecipient() public {
        vm.expectRevert(HyperCoreDepositorFactory.InvalidRecipient.selector);
        factory.deploy(address(0));
    }

    function test_deploy_refusesSystemAddresses() public {
        address systemAddress = HyperCoreLib.systemAddress(268);
        vm.expectRevert(
            abi.encodeWithSelector(
                HyperCoreDepositorFactory.ReservedAddress.selector,
                systemAddress
            )
        );
        factory.deploy(systemAddress);

        vm.expectRevert(
            abi.encodeWithSelector(
                HyperCoreDepositorFactory.ReservedAddress.selector,
                HyperCoreLib.HYPE_SYSTEM_ADDRESS
            )
        );
        factory.deploy(HyperCoreLib.HYPE_SYSTEM_ADDRESS);

        vm.expectRevert(
            abi.encodeWithSelector(
                HyperCoreDepositorFactory.ReservedAddress.selector,
                HyperCoreLib.CORE_WRITER
            )
        );
        factory.deploy(HyperCoreLib.CORE_WRITER);

        vm.expectRevert(
            abi.encodeWithSelector(
                HyperCoreDepositorFactory.ReservedAddress.selector,
                address(0xfffe)
            )
        );
        factory.deploy(address(0xfffe));
    }

    function test_initialize_isFactoryOnlyAndOnce() public {
        HyperCoreDepositor depositor = HyperCoreDepositor(
            payable(factory.deploy(recipient))
        );
        vm.expectRevert(HyperCoreDepositor.AlreadyInitialized.selector);
        depositor.initialize(anyone);

        HyperCoreDepositor implementation = HyperCoreDepositor(
            payable(factory.DEPOSITOR_IMPLEMENTATION())
        );
        vm.prank(anyone);
        vm.expectRevert(HyperCoreDepositor.OnlyFactory.selector);
        implementation.initialize(anyone);
        vm.expectRevert(HyperCoreDepositor.NotInitialized.selector);
        implementation.forwardToCore(USDT0_INDEX, 1);
    }

    // ============ bridgeToCore ============

    function test_bridgeToCore_movesBalanceToTheTokensSystemAddress() public {
        address depositor = factory.getDepositorAddress(recipient);
        usdt0.mint(depositor, 1_234_567);

        vm.expectEmit(true, true, true, true, depositor);
        emit BridgedToCore(
            recipient,
            address(usdt0),
            USDT0_INDEX,
            1_234_567,
            123_456_700
        );
        vm.prank(anyone);
        uint64 coreAmount = factory.bridgeToCore(
            recipient,
            address(usdt0),
            USDT0_INDEX
        );

        assertEq(coreAmount, 123_456_700);
        assertEq(usdt0.balanceOf(USDT0_SYSTEM_ADDRESS), 1_234_567);
        assertEq(usdt0.balanceOf(depositor), 0);
    }

    function test_bridgeToCore_keepsTheRemainderThatHasNoCoreWei() public {
        address depositor = factory.getDepositorAddress(recipient);
        purr.mint(depositor, 5e13 + 7);

        uint64 coreAmount = factory.bridgeToCore(
            recipient,
            address(purr),
            PURR_INDEX
        );

        assertEq(coreAmount, 5);
        assertEq(purr.balanceOf(HyperCoreLib.systemAddress(PURR_INDEX)), 5e13);
        assertEq(purr.balanceOf(depositor), 7);
    }

    function test_bridgeToCore_refusesHypeIndex() public {
        address depositor = factory.getDepositorAddress(recipient);
        usdt0.mint(depositor, 1e6);
        vm.expectRevert(
            abi.encodeWithSelector(
                HyperCoreDepositor.HypeMustUseNativeBridge.selector,
                HYPE_INDEX
            )
        );
        factory.bridgeToCore(recipient, address(usdt0), HYPE_INDEX);
        assertEq(usdt0.balanceOf(depositor), 1e6);
    }

    function test_bridgeToCore_refusesTokenNotLinkedToTheIndex() public {
        address depositor = factory.getDepositorAddress(recipient);
        usdt0.mint(depositor, 1e6);

        vm.expectRevert(
            abi.encodeWithSelector(
                HyperCoreDepositor.TokenMismatch.selector,
                PURR_INDEX,
                address(usdt0),
                address(purr)
            )
        );
        factory.bridgeToCore(recipient, address(usdt0), PURR_INDEX);

        vm.expectRevert(
            abi.encodeWithSelector(
                HyperCoreDepositor.TokenMismatch.selector,
                UNLINKED_INDEX,
                address(usdt0),
                address(0)
            )
        );
        factory.bridgeToCore(recipient, address(usdt0), UNLINKED_INDEX);

        vm.expectRevert(
            abi.encodeWithSelector(
                HyperCoreDepositor.TokenMismatch.selector,
                UNLINKED_INDEX,
                address(0),
                address(0)
            )
        );
        factory.bridgeToCore(recipient, address(0), UNLINKED_INDEX);

        assertEq(usdt0.balanceOf(depositor), 1e6);
    }

    function test_bridgeToCore_refusesBalanceBelowOneCoreWei() public {
        purr.mint(factory.getDepositorAddress(recipient), 7);
        vm.expectRevert(HyperCoreDepositor.ZeroAmount.selector);
        factory.bridgeToCore(recipient, address(purr), PURR_INDEX);
    }

    function test_bridgeToCore_refusesMissingCoreAccount() public {
        address depositor = factory.getDepositorAddress(recipient);
        usdt0.mint(depositor, 1e6);
        _setCoreUserExists(depositor, false);
        vm.expectRevert(
            abi.encodeWithSelector(
                HyperCoreDepositor.CoreAccountMissing.selector,
                depositor
            )
        );
        factory.bridgeToCore(recipient, address(usdt0), USDT0_INDEX);
        // Nothing moved
        assertEq(usdt0.balanceOf(depositor), 1e6);
    }

    function test_bridgeNativeToCore_movesWholeCoreWeiOfHype() public {
        address depositor = factory.getDepositorAddress(recipient);
        vm.deal(depositor, 1e18 + 5);

        vm.expectEmit(
            true,
            false,
            false,
            true,
            HyperCoreLib.HYPE_SYSTEM_ADDRESS
        );
        emit Received(depositor, 1e18);
        vm.expectEmit(true, true, false, true, depositor);
        emit BridgedToCore(recipient, address(0), HYPE_INDEX, 1e18, 1e8);
        uint64 coreAmount = factory.bridgeNativeToCore(recipient);

        assertEq(coreAmount, 1e8);
        assertEq(HyperCoreLib.HYPE_SYSTEM_ADDRESS.balance, 1e18);
        assertEq(depositor.balance, 5);
    }

    function test_bridgeNativeToCore_refusesMissingCoreAccount() public {
        address depositor = factory.getDepositorAddress(recipient);
        vm.deal(depositor, 1e18);
        _setCoreUserExists(depositor, false);
        vm.expectRevert(
            abi.encodeWithSelector(
                HyperCoreDepositor.CoreAccountMissing.selector,
                depositor
            )
        );
        factory.bridgeNativeToCore(recipient);
        assertEq(depositor.balance, 1e18);
    }

    /// @dev Off HyperEVM (no code at 0x2222…), the native bridge must fail closed
    function test_bridgeNativeToCore_refusesWithoutHypeSystemContract() public {
        address depositor = factory.getDepositorAddress(recipient);
        vm.deal(depositor, 1e18);
        vm.etch(HyperCoreLib.HYPE_SYSTEM_ADDRESS, "");
        vm.expectRevert(HyperCoreDepositor.HypeSystemContractMissing.selector);
        factory.bridgeNativeToCore(recipient);
        assertEq(depositor.balance, 1e18);
    }

    // ============ forwardToCore ============

    function test_forwardToCore_sendsToTheRecipientsSpotBalance() public {
        address depositor = factory.getDepositorAddress(recipient);

        vm.expectEmit(true, false, false, true, HyperCoreLib.CORE_WRITER);
        emit RawAction(depositor, _sendAsset(recipient, USDT0_INDEX, 5e8));
        vm.expectEmit(true, true, false, true, depositor);
        emit ForwardToCoreRequested(recipient, USDT0_INDEX, 5e8);
        vm.prank(anyone);
        factory.forwardToCore(recipient, USDT0_INDEX, 5e8);
    }

    function test_forwardToCore_refusesZeroAmount() public {
        factory.deploy(recipient);
        vm.expectRevert(HyperCoreDepositor.ZeroAmount.selector);
        factory.forwardToCore(recipient, USDT0_INDEX, 0);
    }

    function test_forwardToCore_refusesMissingDepositorCoreAccount() public {
        address depositor = factory.getDepositorAddress(recipient);
        _setCoreUserExists(depositor, false);
        vm.expectRevert(
            abi.encodeWithSelector(
                HyperCoreDepositor.CoreAccountMissing.selector,
                depositor
            )
        );
        factory.forwardToCore(recipient, USDT0_INDEX, 1);
    }

    function test_forwardToCore_refusesRecipientNotActivatedOnCore() public {
        address depositor = factory.getDepositorAddress(recipient);
        _setCoreUserExists(recipient, false);
        vm.expectRevert(
            abi.encodeWithSelector(
                HyperCoreDepositor.CoreAccountMissing.selector,
                recipient
            )
        );
        factory.forwardToCore(recipient, USDT0_INDEX, 1);
    }

    function testFuzz_forwardToCore_onlyEverPaysTheRecipient(
        address caller,
        uint64 coreToken,
        uint64 coreAmount
    ) public {
        vm.assume(coreAmount > 0);
        address depositor = factory.getDepositorAddress(recipient);

        vm.recordLogs();
        vm.prank(caller);
        factory.forwardToCore(recipient, coreToken, coreAmount);
        (address user, bytes memory data) = _onlyRawAction(
            vm.getRecordedLogs()
        );

        (
            address destination,
            address subAccount,
            uint32 sourceDex,
            uint32 destinationDex,
            uint64 sentToken,
            uint64 sentAmount
        ) = _decodeSendAsset(data);
        assertEq(user, depositor);
        assertEq(destination, recipient);
        assertEq(subAccount, address(0));
        assertEq(sourceDex, type(uint32).max);
        assertEq(destinationDex, type(uint32).max);
        assertEq(sentToken, coreToken);
        assertEq(sentAmount, coreAmount);
    }

    function test_bridgeAndForward_forwardsTheBridgedCoreAmount() public {
        address depositor = factory.getDepositorAddress(recipient);
        usdt0.mint(depositor, 1_000_000);

        vm.expectEmit(true, false, false, true, HyperCoreLib.CORE_WRITER);
        emit RawAction(depositor, _sendAsset(recipient, USDT0_INDEX, 1e8));
        uint64 coreAmount = factory.bridgeAndForward(
            recipient,
            address(usdt0),
            USDT0_INDEX
        );

        assertEq(coreAmount, 1e8);
        assertEq(usdt0.balanceOf(USDT0_SYSTEM_ADDRESS), 1_000_000);
    }

    function test_bridgeAndForward_refusesMissingCoreAccount() public {
        address depositor = factory.getDepositorAddress(recipient);
        usdt0.mint(depositor, 1_000_000);
        _setCoreUserExists(depositor, false);
        vm.expectRevert(
            abi.encodeWithSelector(
                HyperCoreDepositor.CoreAccountMissing.selector,
                depositor
            )
        );
        factory.bridgeAndForward(recipient, address(usdt0), USDT0_INDEX);
        // Nothing bridged
        assertEq(usdt0.balanceOf(depositor), 1_000_000);
    }

    function test_bridgeNativeAndForward_forwardsHypeByItsIndex() public {
        address depositor = factory.getDepositorAddress(recipient);
        vm.deal(depositor, 2e18);

        vm.expectEmit(true, false, false, true, HyperCoreLib.CORE_WRITER);
        emit RawAction(depositor, _sendAsset(recipient, HYPE_INDEX, 2e8));
        uint64 coreAmount = factory.bridgeNativeAndForward(recipient);

        assertEq(coreAmount, 2e8);
    }

    // ============ rescue ============

    function test_rescueToRecipient_paysOnlyTheRecipient() public {
        address depositor = factory.getDepositorAddress(recipient);
        factory.deploy(recipient);
        usdt0.mint(depositor, 555);
        // Rescue is recipient-only, so these tests call the depositor directly: the factory
        // would relay msg.sender as itself
        HyperCoreDepositor target = HyperCoreDepositor(payable(depositor));

        vm.prank(anyone);
        vm.expectRevert(HyperCoreDepositor.InvalidRecipient.selector);
        target.rescueToRecipient(address(usdt0));

        vm.prank(recipient);
        uint256 rescued = target.rescueToRecipient(address(usdt0));
        assertEq(rescued, 555);
        assertEq(usdt0.balanceOf(recipient), 555);
        assertEq(usdt0.balanceOf(depositor), 0);
    }

    function testFuzz_rescueToRecipient_paysOnlyTheRecipient(
        address caller,
        uint256 amount
    ) public {
        vm.assume(amount > 0);
        vm.assume(caller != address(0));
        address depositor = factory.deploy(recipient);
        usdt0.mint(depositor, amount);
        HyperCoreDepositor target = HyperCoreDepositor(payable(depositor));

        if (caller != recipient) {
            vm.prank(caller);
            vm.expectRevert(HyperCoreDepositor.InvalidRecipient.selector);
            target.rescueToRecipient(address(usdt0));
            assertEq(usdt0.balanceOf(depositor), amount);
        } else {
            vm.prank(caller);
            uint256 rescued = target.rescueToRecipient(address(usdt0));
            assertEq(rescued, amount);
            assertEq(usdt0.balanceOf(recipient), amount);
            assertEq(usdt0.balanceOf(depositor), 0);
        }
    }

    function test_rescueToRecipient_refusesEmptyBalance() public {
        address depositor = factory.deploy(recipient);
        vm.prank(recipient);
        vm.expectRevert(HyperCoreDepositor.ZeroAmount.selector);
        HyperCoreDepositor(payable(depositor)).rescueToRecipient(
            address(usdt0)
        );
    }

    function test_rescueNativeToRecipient_paysOnlyTheRecipient() public {
        address depositor = factory.deploy(recipient);
        vm.deal(depositor, 3 ether);

        HyperCoreDepositor target = HyperCoreDepositor(payable(depositor));
        vm.prank(anyone);
        vm.expectRevert(HyperCoreDepositor.InvalidRecipient.selector);
        target.rescueNativeToRecipient();

        vm.prank(recipient);
        uint256 rescued = target.rescueNativeToRecipient();
        assertEq(rescued, 3 ether);
        assertEq(recipient.balance, 3 ether);
        assertEq(depositor.balance, 0);
    }

    /// @dev Circle USDC has no HyperCore link through this factory: the rescue is its exit
    function test_rescue_recoversUnlinkedTokens() public {
        TestERC20 circleUsdc = new TestERC20("USDC", "USDC");
        address depositor = factory.deploy(recipient);
        circleUsdc.mint(depositor, 1e8);

        vm.prank(recipient);
        HyperCoreDepositor(payable(depositor)).rescueToRecipient(
            address(circleUsdc)
        );
        assertEq(circleUsdc.balanceOf(recipient), 1e8);
    }

    // ============ Portal destination ============

    function test_fulfill_bridgesThroughDepositorAndExecutorKeepsNothing()
        public
    {
        Portal portal = new Portal(address(0));
        address depositor = factory.getDepositorAddress(recipient);
        address solver = makeAddr("solver");

        TokenAmount[] memory routeTokens = new TokenAmount[](1);
        routeTokens[0] = TokenAmount({token: address(usdt0), amount: 1e6});
        Call[] memory calls = new Call[](2);
        calls[0] = Call({
            target: address(usdt0),
            data: abi.encodeCall(usdt0.transfer, (depositor, 1e6)),
            value: 0
        });
        calls[1] = Call({
            target: address(factory),
            data: abi.encodeCall(
                factory.bridgeToCore,
                (recipient, address(usdt0), USDT0_INDEX)
            ),
            value: 0
        });
        Intent memory intent = Intent({
            destination: uint64(block.chainid),
            route: Route({
                salt: keccak256("hypercore-depositor"),
                deadline: uint64(block.timestamp + 1 days),
                portal: address(portal),
                nativeAmount: 0,
                tokens: routeTokens,
                calls: calls
            }),
            reward: Reward({
                deadline: uint64(block.timestamp + 1 days),
                creator: makeAddr("creator"),
                prover: makeAddr("prover"),
                nativeAmount: 0,
                tokens: new TokenAmount[](0)
            })
        });
        (bytes32 intentHash, , bytes32 rewardHash) = portal.getIntentHash(
            intent
        );

        usdt0.mint(solver, 1e6);
        vm.startPrank(solver);
        usdt0.approve(address(portal), 1e6);
        portal.fulfill(
            intentHash,
            intent.route,
            rewardHash,
            bytes32(uint256(uint160(solver)))
        );
        vm.stopPrank();

        assertEq(usdt0.balanceOf(address(portal.executor())), 0);
        assertEq(usdt0.balanceOf(depositor), 0);
        assertEq(usdt0.balanceOf(USDT0_SYSTEM_ADDRESS), 1e6);
        assertEq(HyperCoreDepositor(payable(depositor)).recipient(), recipient);
    }
}
