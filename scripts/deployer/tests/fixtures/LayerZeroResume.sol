// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

contract ResumeLibrary {
    struct Uln {
        uint64 confirmations;
        uint8 requiredDVNCount;
        uint8 optionalDVNCount;
        uint8 optionalDVNThreshold;
        address[] requiredDVNs;
        address[] optionalDVNs;
    }

    struct Executor {
        uint32 maxMessageSize;
        address executor;
    }

    mapping(address => mapping(uint32 => Uln)) private _uln;
    mapping(address => mapping(uint32 => Executor)) public executorConfigs;

    function setConfig(address app, uint32 remote, uint32 kind, bytes calldata config) external {
        if (kind == 1) executorConfigs[app][remote] = abi.decode(config, (Executor));
        else _uln[app][remote] = abi.decode(config, (Uln));
    }

    function getAppUlnConfig(address app, uint32 remote) external view returns (Uln memory) {
        return _uln[app][remote];
    }
}

contract ResumeEndpoint {
    error LZ_SameValue();

    struct SetConfigParam {
        uint32 eid;
        uint32 configType;
        bytes config;
    }

    uint32 public constant eid = 30111;
    address public constant blockedLibrary = address(0x99);
    mapping(address => address) public delegates;
    mapping(address => mapping(uint32 => address)) public getSendLibrary;
    mapping(address => mapping(uint32 => address)) private _receive;

    modifier onlyApp(address app) {
        require(msg.sender == app);
        _;
    }

    function setSendLibrary(address app, uint32 remote, address lib) external onlyApp(app) {
        if (getSendLibrary[app][remote] == lib) revert LZ_SameValue();
        getSendLibrary[app][remote] = lib;
    }

    function setReceiveLibrary(address app, uint32 remote, address lib, uint256 grace) external onlyApp(app) {
        if (_receive[app][remote] == lib) revert LZ_SameValue();
        require(grace == 0);
        _receive[app][remote] = lib;
    }

    function setConfig(address app, address lib, SetConfigParam[] calldata params) external onlyApp(app) {
        for (uint256 i; i < params.length; ++i) {
            ResumeLibrary(lib).setConfig(app, params[i].eid, params[i].configType, params[i].config);
        }
    }

    function setDelegate(address delegate) external {
        delegates[msg.sender] = delegate;
    }

    function isDefaultSendLibrary(address app, uint32 remote) external view returns (bool) {
        return getSendLibrary[app][remote] == address(0);
    }

    function getReceiveLibrary(address app, uint32 remote) external view returns (address lib, bool isDefault) {
        lib = _receive[app][remote];
        return (lib, lib == address(0));
    }

    function receiveLibraryTimeout(address, uint32) external pure returns (address, uint256) {
        return (address(0), 0);
    }
}

contract LayerZeroProver {
    struct Domain {
        uint64 domain;
        uint64 chainId;
    }

    struct LayerZeroConfig {
        address sendLibrary;
        address receiveLibrary;
        address executor;
        uint32[] maxMessageSizes;
        address[] requiredDVNs;
        uint64 sendConfirmations;
        uint64[] receiveConfirmations;
    }

    address public immutable ENDPOINT;
    address public immutable PORTAL;
    bytes32 public immutable PEER;
    mapping(uint64 => uint64) public chainIdByDomain;

    constructor(
        address endpoint,
        address portal,
        bytes32[] memory provers,
        Domain[] memory domainConfig,
        LayerZeroConfig memory lzConfig
    ) {
        ENDPOINT = endpoint;
        PORTAL = portal;
        PEER = provers[0];
        ResumeEndpoint manager = ResumeEndpoint(endpoint);
        for (uint256 i; i < domainConfig.length; ++i) {
            Domain memory remote = domainConfig[i];
            chainIdByDomain[remote.domain] = remote.chainId;
            uint32 remoteEid = uint32(remote.domain);
            manager.setSendLibrary(address(this), remoteEid, lzConfig.sendLibrary);
            manager.setReceiveLibrary(address(this), remoteEid, lzConfig.receiveLibrary, 0);
            ResumeEndpoint.SetConfigParam[] memory configs = new ResumeEndpoint.SetConfigParam[](2);
            configs[0] = ResumeEndpoint.SetConfigParam(
                remoteEid, 1, abi.encode(ResumeLibrary.Executor(lzConfig.maxMessageSizes[i], lzConfig.executor))
            );
            ResumeLibrary.Uln memory uln = ResumeLibrary.Uln(
                lzConfig.sendConfirmations,
                uint8(lzConfig.requiredDVNs.length),
                255,
                0,
                lzConfig.requiredDVNs,
                new address[](0)
            );
            configs[1] = ResumeEndpoint.SetConfigParam(remoteEid, 2, abi.encode(uln));
            manager.setConfig(address(this), lzConfig.sendLibrary, configs);
            uln.confirmations = lzConfig.receiveConfirmations[i];
            ResumeEndpoint.SetConfigParam[] memory receiveConfigs = new ResumeEndpoint.SetConfigParam[](1);
            receiveConfigs[0] = ResumeEndpoint.SetConfigParam(remoteEid, 2, abi.encode(uln));
            manager.setConfig(address(this), lzConfig.receiveLibrary, receiveConfigs);
        }
        manager.setDelegate(address(this));
    }

    function version() external pure returns (string memory) {
        return "0.0.0";
    }
}
