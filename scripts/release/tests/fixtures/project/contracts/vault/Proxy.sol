// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// The vault proxy a release's Portal creates for each intent
contract Proxy {
    address private immutable implementation;

    constructor(address _implementation) {
        implementation = _implementation;
    }
}
