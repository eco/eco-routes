// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// The cheatcodes this script uses, declared here so it needs no library
interface Vm {
    function chainId(uint256 newChainId) external;

    function etch(address target, bytes calldata code) external;

    function envBytes(
        string calldata name
    ) external view returns (bytes memory);
}

/**
 * @notice Runs each release init code the way its deployment does and
 *         returns the hash of the runtime code it leaves, for
 *         `scripts/release/build.ts`. The chain ID is the target chain's,
 *         because a constructor may store `block.chainid`. Every instance the
 *         init code refers to gets placeholder code first: a deployment runs
 *         after its dependencies exist, and some constructors check that.
 * @dev Input `RUNTIME_CODE_INPUT` is
 *      `abi.encode(uint256[] chainIds, bytes[] initCodes, address[][] dependencies)`.
 */
contract RuntimeCode {
    Vm private constant VM = Vm(
        address(uint160(uint256(keccak256("hevm cheat code"))))
    );

    error CreateFailed(uint256 index);

    function run() external returns (bytes32[] memory hashes) {
        (
            uint256[] memory chainIds,
            bytes[] memory initCodes,
            address[][] memory dependencies
        ) = abi.decode(
                VM.envBytes("RUNTIME_CODE_INPUT"),
                (uint256[], bytes[], address[][])
            );
        hashes = new bytes32[](initCodes.length);

        for (uint256 i = 0; i < initCodes.length; ++i) {
            hashes[i] = runtimeCodeHash(
                chainIds[i],
                initCodes[i],
                dependencies[i],
                i
            );
        }
    }

    function runtimeCodeHash(
        uint256 chainId,
        bytes memory initCode,
        address[] memory dependencies,
        uint256 index
    ) private returns (bytes32) {
        VM.chainId(chainId);

        for (uint256 j = 0; j < dependencies.length; ++j) {
            if (dependencies[j].code.length == 0) {
                VM.etch(dependencies[j], hex"00");
            }
        }

        address deployed;
        assembly {
            deployed := create(0, add(initCode, 32), mload(initCode))
        }

        if (deployed == address(0)) revert CreateFailed(index);

        return deployed.codehash;
    }
}
