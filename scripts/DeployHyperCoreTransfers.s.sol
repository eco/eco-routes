// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/* solhint-disable no-console */

import {Script} from "forge-std/Script.sol";
import {console} from "forge-std/console.sol";

import {ICreate3Deployer} from "../contracts/tools/ICreate3Deployer.sol";
import {HyperCoreVaultFunderFactory} from "../contracts/hypercore/HyperCoreVaultFunderFactory.sol";
import {HyperCoreDepositorFactory} from "../contracts/hypercore/HyperCoreDepositorFactory.sol";
import {HyperCoreVaultFunder} from "../contracts/hypercore/HyperCoreVaultFunder.sol";
import {HyperCoreDepositor} from "../contracts/hypercore/HyperCoreDepositor.sol";
import {HyperCoreLib} from "../contracts/hypercore/HyperCoreLib.sol";

/**
 * @title DeployHyperCoreTransfers
 * @notice Deploys the {HyperCoreVaultFunderFactory} and {HyperCoreDepositorFactory} to one
 *      HyperEVM chain, using CREATE3 so both land at addresses derived from (deployer, salt).
 *
 * @dev The two factories are per-network: their implementations pin the network's HYPE token
 *      index, and every address they act on is HyperEVM-only. Unlike {DeployIntentChainer}
 *      each chain therefore gets its own run of this script, and a chain other than HyperEVM
 *      testnet (998) or mainnet (999) is refused. The HYPE index is chosen per chain from
 *      Hyperliquid's live `spotMeta` (mainnet 150, testnet 1105; see
 *      .local/design-reviews/hypercore-any-token-research-20261125/1a-official-constants-20261125.md).
 *
 * @dev The token-name preflight reads the token-info precompile (0x…080C) through
 *      `vm.rpc("eth_call")` when a fork is active, and through a direct staticcall otherwise;
 *      on a real chain outside HyperEVM both fail closed, and the precompile must report name
 *      "HYPE" for the network's index, or the run fails closed. Pre-broadcast verification
 *      (clone-address prediction, HYPE index) is simulated against forge's EVM; run {verify}
 *      after broadcasting for the on-chain check.
 *
 * @dev Usage:
 *      PRIVATE_KEY=0x... SALT=0x... forge script \
 *        scripts/DeployHyperCoreTransfers.s.sol --rpc-url <RPC_URL> --broadcast
 *
 *      To predict the addresses without deploying:
 *      PRIVATE_KEY=0x... SALT=0x... forge script \
 *        scripts/DeployHyperCoreTransfers.s.sol --sig "predictAddresses()" --rpc-url <RPC_URL>
 */
contract DeployHyperCoreTransfers is Script {
    /// @dev Refused: the factories act on HyperCore system addresses that exist on HyperEVM only
    error NotHyperEvmChain(uint256 chainId);

    /// @dev The CREATE3 deployer is not deployed on this chain
    error Create3DeployerMissing();

    /// @dev The token-info precompile does not name the network's HYPE index "HYPE"
    error TokenInfoNotHype(uint64 index, string name);

    /// @dev The deployed factory's code is missing after deployment
    error FactoryMissing(address factory);

    /// @dev A deployed implementation pins a HYPE index other than this chain's
    error HypeIndexMismatch(uint64 expected, uint64 actual);

    /// @dev CREATE3 deployed somewhere other than the predicted address
    error AddressMismatch(address predicted, address deployed);

    ICreate3Deployer internal constant CREATE3_DEPLOYER = ICreate3Deployer(
        0xC6BAd1EbAF366288dA6FB5689119eDd695a66814
    );

    /// @dev Salt discriminator. Bump on any implementation change, like the other deploy scripts.
    string internal constant HYPERCORE_VERSION = "HYPERCORE_TRANSFERS_V1";

    /// @notice HyperEVM testnet chain ID
    uint64 internal constant TESTNET_CHAIN_ID = 998;

    /// @notice HyperEVM mainnet chain ID
    uint64 internal constant MAINNET_CHAIN_ID = 999;

    /// @dev HyperCore token index of HYPE on HyperEVM mainnet, from live spotMeta (2026-11-25)
    uint64 internal constant MAINNET_HYPE_INDEX = 150;

    /// @dev HyperCore token index of HYPE on HyperEVM testnet, from live spotMeta (2026-11-25)
    uint64 internal constant TESTNET_HYPE_INDEX = 1105;

    function run() external {
        _preflight();
        address deployer = vm.rememberKey(vm.envUint("PRIVATE_KEY"));
        bytes32 salt = _salt();

        (bytes memory funderBytecode, bytes32 funderSalt) = _funderInit(salt);
        (
            bytes memory depositorBytecode,
            bytes32 depositorSalt
        ) = _depositorInit(salt);

        address predictedFunder = CREATE3_DEPLOYER.deployedAddress(
            funderBytecode,
            deployer,
            funderSalt
        );
        address predictedDepositor = CREATE3_DEPLOYER.deployedAddress(
            depositorBytecode,
            deployer,
            depositorSalt
        );

        _logPlan(predictedFunder, predictedDepositor);

        if (
            predictedFunder.code.length > 0 &&
            predictedDepositor.code.length > 0
        ) {
            _verifyFactories(predictedFunder, predictedDepositor);
            console.log("Already deployed and verified (simulated)");
            console.log("Run --sig 'verify()' for the on-chain check");
            return;
        }

        _deployMissing(
            deployer,
            funderBytecode,
            funderSalt,
            depositorBytecode,
            depositorSalt,
            predictedFunder,
            predictedDepositor
        );

        _verifyFactories(predictedFunder, predictedDepositor);
        console.log("Funder factory at     :", predictedFunder);
        console.log("Depositor factory at  :", predictedDepositor);
        console.log("Both factories verified (simulated)");
        console.log("Run --sig 'verify()' after the broadcast");
    }

    /// @notice Read-only on-chain verification after a broadcast
    function verify() external {
        _preflight();
        address deployer = vm.rememberKey(vm.envUint("PRIVATE_KEY"));
        bytes32 salt = _salt();

        (bytes memory funderBytecode, bytes32 funderSalt) = _funderInit(salt);
        (
            bytes memory depositorBytecode,
            bytes32 depositorSalt
        ) = _depositorInit(salt);

        address funderFactory = CREATE3_DEPLOYER.deployedAddress(
            funderBytecode,
            deployer,
            funderSalt
        );
        address depositorFactory = CREATE3_DEPLOYER.deployedAddress(
            depositorBytecode,
            deployer,
            depositorSalt
        );

        _verifyFactories(funderFactory, depositorFactory);
        console.log("Funder factory verified at    :", funderFactory);
        console.log("Depositor factory verified at :", depositorFactory);
    }

    /// @notice Predict both factory addresses without deploying (dry-run).
    function predictAddresses() external {
        _preflight();
        address deployer = vm.rememberKey(vm.envUint("PRIVATE_KEY"));
        bytes32 salt = _salt();

        (bytes memory funderBytecode, bytes32 funderSalt) = _funderInit(salt);
        (
            bytes memory depositorBytecode,
            bytes32 depositorSalt
        ) = _depositorInit(salt);

        address predictedFunder = CREATE3_DEPLOYER.deployedAddress(
            funderBytecode,
            deployer,
            funderSalt
        );
        address predictedDepositor = CREATE3_DEPLOYER.deployedAddress(
            depositorBytecode,
            deployer,
            depositorSalt
        );

        _logPlan(predictedFunder, predictedDepositor);
    }

    /// @dev Broadcasts the deployment of every factory that has no code yet
    function _deployMissing(
        address deployer,
        bytes memory funderBytecode,
        bytes32 funderSalt,
        bytes memory depositorBytecode,
        bytes32 depositorSalt,
        address predictedFunder,
        address predictedDepositor
    ) internal {
        vm.startBroadcast(deployer);

        if (predictedFunder.code.length == 0) {
            address deployed = CREATE3_DEPLOYER.deploy(
                funderBytecode,
                funderSalt
            );
            if (deployed != predictedFunder) {
                revert AddressMismatch(predictedFunder, deployed);
            }
        }
        if (predictedDepositor.code.length == 0) {
            address deployed = CREATE3_DEPLOYER.deploy(
                depositorBytecode,
                depositorSalt
            );
            if (deployed != predictedDepositor) {
                revert AddressMismatch(predictedDepositor, deployed);
            }
        }

        vm.stopBroadcast();
    }

    /// @dev Refuses any chain but HyperEVM, and requires the precompile to name HYPE.
    function _preflight() internal {
        if (
            block.chainid != TESTNET_CHAIN_ID &&
            block.chainid != MAINNET_CHAIN_ID
        ) {
            revert NotHyperEvmChain(block.chainid);
        }
        if (address(CREATE3_DEPLOYER).code.length == 0) {
            revert Create3DeployerMissing();
        }

        _checkHypeName();
    }

    /// @dev The token-info precompile must name the network's HYPE index "HYPE". Reads over
    ///      vm.rpc("eth_call") when a fork is active; otherwise reads the precompile directly,
    ///      which works in unit tests and fails closed on a real chain outside HyperEVM (forge
    ///      does not implement HyperEVM precompiles).
    function _checkHypeName() internal {
        uint64 hypeIndex = _hypeIndex();
        HyperCoreLib.TokenInfo memory info;

        (bool ok, bytes memory data) = _rpcEthCall(hypeIndex);
        if (ok) {
            info = abi.decode(data, (HyperCoreLib.TokenInfo));
        } else {
            (bool success, bytes memory result) = HyperCoreLib
                .TOKEN_INFO_PRECOMPILE
                .staticcall(abi.encode(uint32(hypeIndex)));
            if (!success || result.length == 0) {
                revert TokenInfoNotHype(hypeIndex, "");
            }
            info = abi.decode(result, (HyperCoreLib.TokenInfo));
        }
        if (keccak256(bytes(info.name)) != keccak256(bytes("HYPE"))) {
            revert TokenInfoNotHype(hypeIndex, info.name);
        }
    }

    /// @dev vm.rpc("eth_call") to the token-info precompile; not view because the cheat is
    ///      state-modifying from solc's perspective. Returns ok = false when unavailable.
    ///      vm.rpc already returns the call's raw result bytes (the ABI-encoded TokenInfo);
    ///      decoding them again as `bytes` misreads the tuple's head and reverts.
    ///      The JSON payload uses single quotes (prettier-accepted) because it embeds doubles.
    /* solhint-disable quotes */
    function _rpcEthCall(
        uint64 hypeIndex
    ) internal returns (bool ok, bytes memory data) {
        string memory payload = string.concat(
            '[{"to":"0x',
            _hex(abi.encodePacked(HyperCoreLib.TOKEN_INFO_PRECOMPILE)),
            '","data":"0x',
            _hex(abi.encode(uint32(hypeIndex))),
            '"}]'
        );
        try vm.rpc("eth_call", payload) returns (bytes memory result) {
            return (true, result);
        } catch {
            return (false, "");
        }
    }
    /* solhint-enable quotes */

    /// @dev Lowercase hex of raw bytes, no 0x prefix
    function _hex(bytes memory raw) internal pure returns (string memory) {
        bytes memory table = "0123456789abcdef";
        bytes memory out = new bytes(raw.length * 2);
        for (uint256 i; i < raw.length; ++i) {
            out[i * 2] = table[uint8(raw[i] >> 4)];
            out[i * 2 + 1] = table[uint8(raw[i] & 0x0f)];
        }
        return string(out);
    }

    /// @dev Both implementations must exist and pin the network's HYPE index.
    function _verifyFactories(
        address funderFactory,
        address depositorFactory
    ) internal view {
        if (funderFactory.code.length == 0)
            revert FactoryMissing(funderFactory);
        if (depositorFactory.code.length == 0) {
            revert FactoryMissing(depositorFactory);
        }

        uint64 expected = _hypeIndex();
        address funderImplementation = HyperCoreVaultFunderFactory(
            funderFactory
        ).FUNDER_IMPLEMENTATION();
        if (funderImplementation.code.length == 0) {
            revert FactoryMissing(funderImplementation);
        }
        uint64 funderIndex = HyperCoreVaultFunder(payable(funderImplementation))
            .HYPE_TOKEN_INDEX();
        if (funderIndex != expected) {
            revert HypeIndexMismatch(expected, funderIndex);
        }

        address depositorImplementation = HyperCoreDepositorFactory(
            depositorFactory
        ).DEPOSITOR_IMPLEMENTATION();
        if (depositorImplementation.code.length == 0) {
            revert FactoryMissing(depositorImplementation);
        }
        uint64 depositorIndex = HyperCoreDepositor(
            payable(depositorImplementation)
        ).HYPE_TOKEN_INDEX();
        if (depositorIndex != expected) {
            revert HypeIndexMismatch(expected, depositorIndex);
        }
    }

    /// @dev The one plan header shared by run and predictAddresses
    function _logPlan(address funder, address depositor) internal view {
        console.log("Chain ID              :", block.chainid);
        console.log("HYPE token index      :", _hypeIndex());
        console.log("Predicted funder      :", funder);
        console.log("Predicted depositor   :", depositor);
    }

    /// @notice Creation code (with constructor args) and salt of the funder factory
    function _funderInit(
        bytes32 rootSalt
    ) internal view returns (bytes memory bytecode, bytes32 salt) {
        bytecode = abi.encodePacked(
            type(HyperCoreVaultFunderFactory).creationCode,
            abi.encode(_hypeIndex())
        );
        salt = _contractSalt(rootSalt, "HYPERCORE_VAULT_FUNDER");
    }

    /// @notice Creation code (with constructor args) and salt of the depositor factory
    function _depositorInit(
        bytes32 rootSalt
    ) internal view returns (bytes memory bytecode, bytes32 salt) {
        bytecode = abi.encodePacked(
            type(HyperCoreDepositorFactory).creationCode,
            abi.encode(_hypeIndex())
        );
        salt = _contractSalt(rootSalt, "HYPERCORE_DEPOSITOR");
    }

    /// @notice The network's HYPE token index, from live spotMeta per chain
    function _hypeIndex() internal view returns (uint64) {
        if (block.chainid == TESTNET_CHAIN_ID) return TESTNET_HYPE_INDEX;
        if (block.chainid == MAINNET_CHAIN_ID) return MAINNET_HYPE_INDEX;
        revert NotHyperEvmChain(block.chainid);
    }

    /// @notice The root salt: SALT with the version discriminator, matching the repo's CREATE3 convention.
    function _salt() internal view returns (bytes32) {
        return _contractSalt(vm.envBytes32("SALT"), HYPERCORE_VERSION);
    }

    /// @notice Derive a per-contract salt from the root salt, matching the repo's CREATE3 convention.
    function _contractSalt(
        bytes32 rootSalt,
        string memory contractName
    ) internal pure returns (bytes32) {
        return
            keccak256(
                abi.encode(rootSalt, keccak256(abi.encodePacked(contractName)))
            );
    }
}
