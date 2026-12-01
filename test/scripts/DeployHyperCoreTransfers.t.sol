// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {DeployHyperCoreTransfers} from "../../scripts/DeployHyperCoreTransfers.s.sol";
import {HyperCoreVaultFunderFactory} from "../../contracts/hypercore/HyperCoreVaultFunderFactory.sol";
import {HyperCoreDepositorFactory} from "../../contracts/hypercore/HyperCoreDepositorFactory.sol";
import {HyperCoreVaultFunder} from "../../contracts/hypercore/HyperCoreVaultFunder.sol";
import {HyperCoreDepositor} from "../../contracts/hypercore/HyperCoreDepositor.sol";
import {Proxy} from "../../contracts/vault/Proxy.sol";
import {HyperCoreLib} from "../../contracts/hypercore/HyperCoreLib.sol";
import {
    MockCoreWriter,
    MockCoreUserExistsPrecompile,
    MockHypeSystem,
    MockSpotBalancePrecompile,
    MockTokenInfoPrecompile
} from "../mocks/HyperCoreMocks.sol";

/// @dev Faithful stand-in for Axelar's Create3Deployer at 0xC6BAd1…6814: a CreateDeploy helper
///      is CREATE2'd at keccak(0xff ++ this ++ salt ++ keccak(helperCreationCode)), and the
///      target is then deployed by that helper with CREATE, landing at
///      keccak(0xd6 0x94 ++ helper ++ 0x01) (RLP of contract address nonce 1). The address
///      depends on (deployer, salt) only — never on the bytecode.
contract MockCreate3Deployer {
    /// @dev Recomputed per call: the mock is stateless, so etching its code elsewhere works
    function helperBytecodeHash() public pure returns (bytes32) {
        return keccak256(type(MockCreateDeploy).creationCode);
    }

    /// @dev Mirrors Axelar's Deployer.deploy: the effective salt folds in msg.sender
    function deploy(
        bytes memory bytecode,
        bytes32 salt
    ) external returns (address deployed) {
        bytes32 deploySalt = keccak256(abi.encode(msg.sender, salt));
        deployed = predicted(deploySalt, address(this));
        require(deployed.code.length == 0, "address occupied");
        MockCreateDeploy helper = new MockCreateDeploy{salt: deploySalt}();
        helper.deploy(bytecode);
        require(deployed.code.length > 0, "create3 failed");
    }

    /// @dev Mirrors Axelar's Deployer.deployedAddress: folds the sender into the salt
    function deployedAddress(
        bytes calldata,
        address sender,
        bytes32 salt
    ) external view returns (address) {
        return predicted(keccak256(abi.encode(sender, salt)), address(this));
    }

    /// @dev Address the code ends up at, computed like Create3Address._create3Address, with
    ///      the base address passed explicitly so predictions work for etched copies
    function predicted(
        bytes32 deploySalt,
        address base
    ) public pure returns (address) {
        address helper = address(
            uint160(
                uint256(
                    keccak256(
                        abi.encodePacked(
                            bytes1(0xff),
                            base,
                            deploySalt,
                            helperBytecodeHash()
                        )
                    )
                )
            )
        );
        return
            address(
                uint160(
                    uint256(
                        keccak256(abi.encodePacked(hex"d694", helper, hex"01"))
                    )
                )
            );
    }
}

/// @dev Deploys with CREATE from its own address, like Axelar's CreateDeploy
contract MockCreateDeploy {
    function deploy(bytes memory bytecode) external payable {
        assembly {
            if iszero(create(0, add(bytecode, 32), mload(bytecode))) {
                revert(0, 0)
            }
        }
    }
}

contract DeployHyperCoreTransfersTest is Test {
    address internal constant CREATE3_FACTORY_ADDR =
        0xC6BAd1EbAF366288dA6FB5689119eDd695a66814;
    /// @dev Must equal the script's CLONE_PROBE
    address internal constant CLONE_PROBE =
        0x00000000000000000000000000000000000C10D5;

    MockCreate3Deployer internal create3;
    DeployHyperCoreTransfers internal script;

    /// @dev The salt derivation the script uses, mirrored here to predict addresses
    bytes32 internal rootSalt;
    bytes32 internal funderSalt;
    bytes32 internal depositorSalt;

    function setUp() public {
        vm.setEnv("PRIVATE_KEY", "1");
        vm.setEnv("SALT", vm.toString(bytes32(uint256(42))));

        rootSalt = _contractSalt(
            bytes32(uint256(42)),
            "HYPERCORE_TRANSFERS_V1"
        );
        funderSalt = _contractSalt(rootSalt, "HYPERCORE_VAULT_FUNDER");
        depositorSalt = _contractSalt(rootSalt, "HYPERCORE_DEPOSITOR");

        script = new DeployHyperCoreTransfers();
    }

    function _contractSalt(
        bytes32 baseSalt,
        string memory contractName
    ) internal pure returns (bytes32) {
        return
            keccak256(
                abi.encode(baseSalt, keccak256(abi.encodePacked(contractName)))
            );
    }

    /// @dev Installs the mock CREATE3 deployer's code at its real address; the mock is
    ///      stateless (its helper hash is recomputed per call), so etching is enough
    function _installCreate3() internal {
        create3 = new MockCreate3Deployer();
        vm.etch(CREATE3_FACTORY_ADDR, address(create3).code);
        vm.allowCheatcodes(CREATE3_FACTORY_ADDR);
    }

    /// @dev Installs the HyperCore stand-ins at their real addresses and names `hypeIndex` HYPE.
    ///      The token-info mock is etched before setTokenInfo, so storage lands where the
    ///      script's direct fallback read (vm.rpc has no active fork in tests) reads it.
    function _installHyperCore(uint64 hypeIndex) internal {
        MockTokenInfoPrecompile mock = new MockTokenInfoPrecompile();
        vm.etch(HyperCoreLib.TOKEN_INFO_PRECOMPILE, address(mock).code);
        _setName(hypeIndex, "HYPE");
        vm.etch(HyperCoreLib.CORE_WRITER, address(new MockCoreWriter()).code);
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
    }

    /// @dev Sets one token's name in the etched token-info mock
    function _setName(uint64 tokenIndex, string memory name) internal {
        (bool ok, ) = address(HyperCoreLib.TOKEN_INFO_PRECOMPILE).call(
            abi.encodeWithSignature(
                "setTokenInfo(uint32,(string,uint64[],uint64,address,address,uint8,uint8,int8))",
                uint32(tokenIndex),
                HyperCoreLib.TokenInfo({
                    name: name,
                    spots: new uint64[](0),
                    deployerTradingFeeShare: 0,
                    deployer: address(0),
                    evmContract: address(0),
                    szDecimals: 2,
                    weiDecimals: 8,
                    evmExtraWeiDecimals: 10
                })
            )
        );
        require(ok, "mock setTokenInfo failed");
    }

    /// @dev The CREATE3 address the script's factory lands at under the mock deployer: the
    ///      base is the etched deployer address, since deploy() and deployedAddress() both run
    ///      there
    function _factoryAddress(bytes32 salt) internal view returns (address) {
        return
            create3.predicted(
                keccak256(abi.encode(vm.addr(1), salt)),
                CREATE3_FACTORY_ADDR
            );
    }

    /// @dev The clone address the script's in-script prediction expects for `implementation`
    function _cloneAddress(
        address factory,
        address implementation
    ) internal pure returns (address) {
        return
            address(
                uint160(
                    uint256(
                        keccak256(
                            abi.encodePacked(
                                bytes1(0xff),
                                factory,
                                keccak256(abi.encodePacked(CLONE_PROBE)),
                                keccak256(
                                    abi.encodePacked(
                                        type(Proxy).creationCode,
                                        abi.encode(implementation)
                                    )
                                )
                            )
                        )
                    )
                )
            );
    }

    function test_wrongChainRejected() public {
        vm.chainId(1);
        vm.expectRevert(
            abi.encodeWithSelector(
                DeployHyperCoreTransfers.NotHyperEvmChain.selector,
                1
            )
        );
        script.predictAddresses();
    }

    function test_runRejectsWrongChain() public {
        vm.chainId(137);
        vm.expectRevert(
            abi.encodeWithSelector(
                DeployHyperCoreTransfers.NotHyperEvmChain.selector,
                137
            )
        );
        script.run();
    }

    function test_missingCreate3DeployerRejected() public {
        vm.chainId(999);
        _installHyperCore(150);
        vm.expectRevert(
            DeployHyperCoreTransfers.Create3DeployerMissing.selector
        );
        script.predictAddresses();
    }

    /// @dev Deploys both factories for real through the mock CREATE3 at the mainnet index
    function test_mainnetChoosesHypeIndex150AndDeploys() public {
        vm.chainId(999);
        _installHyperCore(150);
        _installCreate3();

        script.run();

        HyperCoreVaultFunderFactory funder = HyperCoreVaultFunderFactory(
            _factoryAddress(funderSalt)
        );
        HyperCoreDepositorFactory depositor = HyperCoreDepositorFactory(
            _factoryAddress(depositorSalt)
        );
        assertEq(
            HyperCoreVaultFunder(payable(funder.FUNDER_IMPLEMENTATION()))
                .HYPE_TOKEN_INDEX(),
            150
        );
        assertEq(
            HyperCoreDepositor(payable(depositor.DEPOSITOR_IMPLEMENTATION()))
                .HYPE_TOKEN_INDEX(),
            150
        );
        // Clone addresses match this build's prediction
        assertEq(
            address(funder.getFunderAddress(CLONE_PROBE)),
            _cloneAddress(
                _factoryAddress(funderSalt),
                funder.FUNDER_IMPLEMENTATION()
            )
        );
        assertEq(
            address(depositor.getDepositorAddress(CLONE_PROBE)),
            _cloneAddress(
                _factoryAddress(depositorSalt),
                depositor.DEPOSITOR_IMPLEMENTATION()
            )
        );

        // A rerun finds both deployed and passes verification
        script.run();
    }

    /// @dev Deploys both factories for real through the mock CREATE3 at the testnet index
    function test_testnetChoosesHypeIndex1105AndDeploys() public {
        vm.chainId(998);
        _installHyperCore(1105);
        _installCreate3();

        script.run();

        HyperCoreVaultFunderFactory funder = HyperCoreVaultFunderFactory(
            _factoryAddress(funderSalt)
        );
        HyperCoreDepositorFactory depositor = HyperCoreDepositorFactory(
            _factoryAddress(depositorSalt)
        );
        assertEq(
            HyperCoreVaultFunder(payable(funder.FUNDER_IMPLEMENTATION()))
                .HYPE_TOKEN_INDEX(),
            1105
        );
        assertEq(
            HyperCoreDepositor(payable(depositor.DEPOSITOR_IMPLEMENTATION()))
                .HYPE_TOKEN_INDEX(),
            1105
        );
        assertEq(
            address(funder.getFunderAddress(CLONE_PROBE)),
            _cloneAddress(
                _factoryAddress(funderSalt),
                funder.FUNDER_IMPLEMENTATION()
            )
        );
        assertEq(
            address(depositor.getDepositorAddress(CLONE_PROBE)),
            _cloneAddress(
                _factoryAddress(depositorSalt),
                depositor.DEPOSITOR_IMPLEMENTATION()
            )
        );
    }

    /// @dev CREATE3: the SAME SALT puts both chains' factories at the SAME address, with
    ///      different bytecode (HYPE index 1105 vs 150) — the real deployer's property
    function test_saltLandsAtTheSameAddressOnBothChains() public {
        vm.chainId(999);
        _installHyperCore(150);
        _installCreate3();
        script.predictAddresses();
        address mainnetFunder = _factoryAddress(funderSalt);

        vm.chainId(998);
        _installHyperCore(1105);
        script.predictAddresses();
        address testnetFunder = _factoryAddress(funderSalt);

        assertEq(mainnetFunder, testnetFunder);
    }

    function test_mainnetRefusesIndexReportingNonHypeName() public {
        vm.chainId(999);
        _installHyperCore(150);
        _installCreate3();
        _setName(150, "USDC");
        vm.expectRevert(
            abi.encodeWithSelector(
                DeployHyperCoreTransfers.TokenInfoNotHype.selector,
                150,
                "USDC"
            )
        );
        script.predictAddresses();
    }

    function test_testnetRefusesIndexReportingNonHypeName() public {
        vm.chainId(998);
        _installHyperCore(1105);
        _installCreate3();
        _setName(1105, "NHYPE");
        vm.expectRevert(
            abi.encodeWithSelector(
                DeployHyperCoreTransfers.TokenInfoNotHype.selector,
                1105,
                "NHYPE"
            )
        );
        script.run();
    }

    /// @dev A deployed factory whose implementation pins the other chain's index is refused
    function test_runRefusesFactoryPinningTheWrongHypeIndex() public {
        vm.chainId(999);
        _installHyperCore(150);
        _installCreate3();
        vm.etch(
            _factoryAddress(funderSalt),
            address(new HyperCoreVaultFunderFactory(1105)).code
        );
        vm.expectRevert(
            abi.encodeWithSelector(
                DeployHyperCoreTransfers.HypeIndexMismatch.selector,
                150,
                1105
            )
        );
        script.run();
    }

    /// @dev The clone-address half of the verification: the factory's prediction must equal
    ///      this build's own CREATE2 prediction from the implementation address
    function test_cloneAddressesMatchThisBuildsPrediction() public {
        vm.chainId(999);
        _installHyperCore(150);
        _installCreate3();
        script.run();
        HyperCoreVaultFunderFactory funder = HyperCoreVaultFunderFactory(
            _factoryAddress(funderSalt)
        );
        HyperCoreDepositorFactory depositor = HyperCoreDepositorFactory(
            _factoryAddress(depositorSalt)
        );
        assertEq(
            address(funder.getFunderAddress(CLONE_PROBE)),
            _cloneAddress(
                _factoryAddress(funderSalt),
                funder.FUNDER_IMPLEMENTATION()
            )
        );
        assertEq(
            address(depositor.getDepositorAddress(CLONE_PROBE)),
            _cloneAddress(
                _factoryAddress(depositorSalt),
                depositor.DEPOSITOR_IMPLEMENTATION()
            )
        );
    }

    /// @dev Live preflight over vm.rpc against HyperEVM mainnet: the token-info precompile at
    ///      0x…080C must decode to "HYPE" at index 150. Unit tests never reach the vm.rpc branch
    ///      (no fork), so this is the only test of it. Set HYPEREVM_FORK_RPC_URL to run it
    ///      (e.g. https://rpc.hyperliquid.xyz/evm); skipped otherwise. The script is deployed
    ///      before forking and made persistent: HyperEVM's 3M small-block gas limit caps a
    ///      fresh deploy of the ~27 KB script on the fork.
    function test_fork_preflightReadsMainnetTokenInfoOverRpc() public {
        string memory rpc = vm.envOr("HYPEREVM_FORK_RPC_URL", string(""));
        if (bytes(rpc).length == 0) vm.skip(true);
        vm.makePersistent(address(script));
        vm.createSelectFork(rpc);
        script.predictAddresses();
    }
}
