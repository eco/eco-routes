// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IPortal} from "./IPortal.sol";
import {Executor} from "./Executor.sol";
import {Vault} from "./vault/Vault.sol";
import {Proxy} from "./vault/Proxy.sol";

contract Portal is IPortal {
    address public immutable NATIVE_ERC20;
    address public immutable VAULT;
    address public immutable EXECUTOR;

    constructor(address nativeErc20) {
        NATIVE_ERC20 = nativeErc20;
        VAULT = address(new Vault());
        EXECUTOR = address(new Executor());
    }

    function createVault() external returns (address) {
        return address(new Proxy(VAULT));
    }

    function version() external pure returns (string memory) {
        return "0.0.0";
    }
}
