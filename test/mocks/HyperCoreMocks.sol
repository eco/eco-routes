// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {HyperCoreLib} from "../../contracts/hypercore/HyperCoreLib.sol";

/**
 * @notice Behaves like Hyperliquid's published CoreWriter.sol: logs the caller's raw action
 */
contract MockCoreWriter {
    event RawAction(address indexed user, bytes data);

    function sendRawAction(bytes calldata data) external {
        emit RawAction(msg.sender, data);
    }
}

/**
 * @notice Token-info read precompile stand-in
 * @dev Calldata is the bare ABI-encoded uint32 index, as L1Read.sol sends it. Unknown indexes
 *      revert, like the precompile does on invalid input.
 */
contract MockTokenInfoPrecompile {
    mapping(uint32 => bytes) private infos;

    function setTokenInfo(
        uint32 token,
        HyperCoreLib.TokenInfo memory info
    ) external {
        infos[token] = abi.encode(info);
    }

    fallback(bytes calldata input) external returns (bytes memory) {
        uint32 token = abi.decode(input, (uint32));
        bytes memory info = infos[token];
        require(info.length > 0, "invalid token");
        return info;
    }
}

/**
 * @notice Spot-balance read precompile stand-in (0x…0801)
 * @dev Calldata is the bare ABI-encoded (address, uint64), as L1Read.sol sends it.
 */
contract MockSpotBalancePrecompile {
    mapping(address => mapping(uint64 => HyperCoreLib.SpotBalance))
        private balances;

    function setSpotBalance(
        address account,
        uint64 token,
        uint64 total,
        uint64 hold
    ) external {
        balances[account][token] = HyperCoreLib.SpotBalance({
            total: total,
            hold: hold,
            entryNtl: 0
        });
    }

    fallback(bytes calldata input) external returns (bytes memory) {
        (address account, uint64 token) = abi.decode(input, (address, uint64));
        HyperCoreLib.SpotBalance memory balance = balances[account][token];
        return abi.encode(balance);
    }
}

/**
 * @notice Core-user-exists read precompile stand-in (0x…0810)
 * @dev Calldata is the bare ABI-encoded address. Unknown accounts read as existing = false.
 */
contract MockCoreUserExistsPrecompile {
    mapping(address => bool) private exists;

    function setCoreUserExists(address account, bool userExists) external {
        exists[account] = userExists;
    }

    fallback(bytes calldata input) external returns (bytes memory) {
        address account = abi.decode(input, (address));
        return abi.encode(exists[account]);
    }
}

/**
 * @notice HYPE system contract stand-in: payable receive logs the sender, as documented
 */
contract MockHypeSystem {
    event Received(address indexed user, uint256 amount);

    receive() external payable {
        emit Received(msg.sender, msg.value);
    }
}
