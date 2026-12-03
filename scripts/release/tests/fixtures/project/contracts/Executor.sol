// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// Like the Executor the Portal creates, its only immutable is its creator
contract Executor {
    address public immutable portal;

    constructor() {
        portal = msg.sender;
    }
}
