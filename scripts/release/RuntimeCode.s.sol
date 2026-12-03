// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// The cheatcodes this script uses, declared here so it needs no library
interface Vm {
    function chainId(uint256 newChainId) external;

    function etch(address target, bytes calldata code) external;

    function prank(address msgSender) external;

    function envString(
        string calldata name
    ) external view returns (string memory);

    function readFileBinary(
        string calldata path
    ) external view returns (bytes memory);
}

/**
 * @notice Runs each release init code the way its deployment does and
 *         returns the hash of the runtime code it leaves, for
 *         `scripts/release/build.ts`. The chain ID is the target chain's,
 *         because a constructor may store `block.chainid`. A run with a
 *         deployer creates from that address, because a constructor may store
 *         `msg.sender`. Every instance the init code refers to gets
 *         placeholder code first: a deployment runs after its dependencies
 *         exist, and some constructors check that.
 * @dev `RUNTIME_CODE_INPUT` is the path of a file holding `abi.encode(Run[])`.
 *      A file, because the init codes together exceed what one environment
 *      string may hold on Linux. The path must be readable under the
 *      project's `fs_permissions`.
 */
contract RuntimeCode {
    struct Run {
        uint256 chainId;
        /// The creating address, or zero for this script
        address deployer;
        bytes initCode;
        address[] dependencies;
    }

    Vm private constant VM = Vm(
        address(uint160(uint256(keccak256("hevm cheat code"))))
    );

    error CreateFailed(uint256 index);

    function run() external returns (bytes32[] memory hashes) {
        Run[] memory runs = abi.decode(
            VM.readFileBinary(VM.envString("RUNTIME_CODE_INPUT")),
            (Run[])
        );
        hashes = new bytes32[](runs.length);

        for (uint256 i = 0; i < runs.length; ++i) {
            hashes[i] = runtimeCodeHash(runs[i], i);
        }
    }

    function runtimeCodeHash(
        Run memory one,
        uint256 index
    ) private returns (bytes32) {
        VM.chainId(one.chainId);

        for (uint256 j = 0; j < one.dependencies.length; ++j) {
            if (one.dependencies[j].code.length == 0) {
                VM.etch(one.dependencies[j], hex"00");
            }
        }

        if (one.deployer != address(0)) VM.prank(one.deployer);

        bytes memory initCode = one.initCode;
        address deployed;
        assembly {
            deployed := create(0, add(initCode, 32), mload(initCode))
        }

        if (deployed == address(0)) revert CreateFailed(index);

        return deployed.codehash;
    }
}
