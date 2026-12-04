// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

contract HyperProver {
    struct Domain {
        uint64 domain;
        uint64 chainId;
    }

    address public immutable MAILBOX;
    address public immutable PORTAL;
    bytes32[] public whitelist;
    mapping(uint64 => uint64) public chainIdByDomain;

    constructor(
        address mailbox,
        address portal,
        bytes32[] memory provers,
        Domain[] memory domainConfig
    ) {
        MAILBOX = mailbox;
        PORTAL = portal;
        whitelist = provers;
        for (uint256 i = 0; i < domainConfig.length; i++) {
            chainIdByDomain[domainConfig[i].domain] = domainConfig[i].chainId;
        }
    }

    function version() external pure returns (string memory) {
        return "0.0.0";
    }
}
