// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

contract AggregatorProver {
    bytes32[] public memberList;

    constructor(bytes32[] memory members) {
        memberList = members;
    }

    function version() external pure returns (string memory) {
        return "0.0.0";
    }
}
