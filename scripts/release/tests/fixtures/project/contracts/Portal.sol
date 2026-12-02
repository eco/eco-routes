// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IPortal} from "./IPortal.sol";

contract Portal is IPortal {
    address public immutable NATIVE_ERC20;

    constructor(address nativeErc20) {
        NATIVE_ERC20 = nativeErc20;
    }

    function version() external pure returns (string memory) {
        return "0.0.0";
    }
}
