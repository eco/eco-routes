// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {DeployIntentChainer} from "../../scripts/DeployIntentChainer.s.sol";
import {IntentChainer} from "../../contracts/chain/IntentChainer.sol";
import {ICreate3Deployer} from "../../contracts/tools/ICreate3Deployer.sol";

contract DeployIntentChainerTest is Test {
    address constant FACTORY = 0xC6BAd1EbAF366288dA6FB5689119eDd695a66814;
    address constant PREDICTED = address(0x1234);
    bytes32 internal constant FINAL_SALT =
        0x85006fdf107bb964ab7f02277015048127cc92529b6e44c8a1c17044f83be05b;
    bytes32 internal constant DEPLOY_SALT = bytes32(uint256(0xdeadbeef));
    DeployIntentChainer script;

    function setUp() public {
        vm.setEnv("PRIVATE_KEY", "1");
        vm.setEnv("SALT", vm.toString(bytes32(uint256(42))));
        vm.setEnv("EXPECTED_CHAIN_ID", vm.toString(block.chainid));
        vm.etch(FACTORY, hex"00");
        vm.mockCall(
            FACTORY,
            abi.encodeWithSelector(ICreate3Deployer.deployedAddress.selector),
            abi.encode(PREDICTED)
        );
        script = new DeployIntentChainer();
    }

    function test_predictAndVerifyMatchingRuntime() public {
        vm.etch(PREDICTED, type(IntentChainer).runtimeCode);
        script.predictAddress();
        script.verifyAddress();
    }

    function test_runSkipsVerifiedExistingDeployment() public {
        vm.etch(PREDICTED, type(IntentChainer).runtimeCode);
        vm.mockCallRevert(
            FACTORY,
            abi.encodeWithSelector(ICreate3Deployer.deploy.selector),
            "must not deploy again"
        );
        script.run();
    }

    function test_wrongChainRejected() public {
        vm.chainId(block.chainid + 1);
        vm.expectRevert("Unexpected chain ID");
        script.predictAddress();
    }

    function test_missingFactoryRejected() public {
        vm.etch(FACTORY, hex"");
        vm.expectRevert("CREATE3 deployer missing");
        script.predictAddress();
    }

    function test_predictRejectsDifferentExistingRuntime() public {
        vm.etch(PREDICTED, hex"00");
        vm.expectRevert("IntentChainer runtime mismatch");
        script.predictAddress();
    }

    function test_runRejectsDifferentExistingRuntime() public {
        vm.etch(PREDICTED, hex"00");
        vm.expectRevert("IntentChainer runtime mismatch");
        script.run();
    }

    function test_verifyRejectsMissingDeployment() public {
        vm.expectRevert("IntentChainer runtime mismatch");
        script.verifyAddress();
    }

    function test_missingSha256Rejected() public {
        vm.mockCall(address(0x02), bytes("abc"), abi.encode(bytes32(0)));
        vm.expectRevert("SHA-256 precompile unavailable");
        script.predictAddress();
    }

    function test_truncatedModexpRejected() public {
        vm.mockCall(address(0x05), bytes(""), hex"0f");
        vm.expectRevert("MODEXP precompile unavailable");
        script.predictAddress();
    }

    function test_wrongModexpResultRejected() public {
        vm.mockCall(address(0x05), bytes(""), abi.encode(uint256(0)));
        vm.expectRevert("MODEXP precompile unavailable");
        script.predictAddress();
    }

    function test_newDeploymentRuntimeMustMatch() public {
        vm.mockCall(
            FACTORY,
            abi.encodeWithSelector(ICreate3Deployer.deploy.selector),
            abi.encode(PREDICTED)
        );
        vm.expectRevert("IntentChainer runtime mismatch");
        script.run();
    }

    /// @dev Every entry point asks the factory for the address exactly once.
    function _expectDeployedAddressCalls(bytes32 salt) internal {
        vm.expectCall(
            FACTORY,
            abi.encodeCall(
                ICreate3Deployer.deployedAddress,
                (bytes(""), vm.addr(1), salt)
            ),
            3
        );
        script.predictAddress();
        script.verifyAddress();
        script.run();
    }

    /// @dev One test on purpose. vm.setEnv changes the real process environment, which Foundry does not
    ///      sandbox per test, and tests run in parallel, so scenarios that need different values of
    ///      CHAINER_CREATE3_SALT cannot be separate tests. No other test here depends on the salt: their
    ///      factory mocks accept any salt. setUp must not touch the variable for the same reason.
    function test_saltIsDerivedUnlessOverridden() public {
        bytes32 rootSalt = bytes32(uint256(42));
        bytes32 v4Salt = keccak256(
            abi.encode(rootSalt, keccak256(bytes("INTENT_CHAINER_V4")))
        );
        bytes32 v5Salt = keccak256(
            abi.encode(rootSalt, keccak256(bytes("INTENT_CHAINER_V5")))
        );
        assertNotEq(v4Salt, v5Salt);
        vm.etch(PREDICTED, type(IntentChainer).runtimeCode);

        // Empty counts as unset, like the shell runner: SALT plus the V5 version, not an occupied V4 salt.
        vm.setEnv("CHAINER_CREATE3_SALT", "");
        _expectDeployedAddressCalls(v5Salt);

        // Set: used as the CREATE3 salt as is, by every entry point.
        vm.setEnv("CHAINER_CREATE3_SALT", vm.toString(FINAL_SALT));
        _expectDeployedAddressCalls(FINAL_SALT);

        // Set to zero is still set: honored, not replaced by the derived salt.
        vm.setEnv("CHAINER_CREATE3_SALT", vm.toString(bytes32(0)));
        _expectDeployedAddressCalls(bytes32(0));

        // A fresh deployment gets the override salt too. Any other salt hits the generic revert below.
        vm.setEnv("CHAINER_CREATE3_SALT", vm.toString(DEPLOY_SALT));
        vm.etch(PREDICTED, hex"");
        vm.mockCallRevert(
            FACTORY,
            abi.encodeWithSelector(ICreate3Deployer.deploy.selector),
            "deploy used another salt"
        );
        vm.mockCall(
            FACTORY,
            abi.encodeCall(
                ICreate3Deployer.deploy,
                (type(IntentChainer).creationCode, DEPLOY_SALT)
            ),
            abi.encode(PREDICTED)
        );
        vm.expectRevert("IntentChainer runtime mismatch");
        script.run();

        vm.setEnv("CHAINER_CREATE3_SALT", "");
    }
}
