// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// Like the Vault implementation the Portal creates, its only immutable is its creator
contract Vault {
    address public immutable portal;

    constructor() {
        portal = msg.sender;
    }
}
