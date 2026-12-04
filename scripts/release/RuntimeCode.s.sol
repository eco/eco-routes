// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// The cheatcodes this script uses, declared here so it needs no library
interface Vm {
    function chainId(uint256 newChainId) external;

    function etch(address target, bytes calldata code) external;

    function prank(address msgSender) external;

    function setNonceUnsafe(address account, uint64 newNonce) external;

    function store(address target, bytes32 slot, bytes32 value) external;

    function snapshotState() external returns (uint256);

    function revertToStateAndDelete(uint256 snapshot) external returns (bool);

    function envString(
        string calldata name
    ) external view returns (string memory);

    function readFileBinary(
        string calldata path
    ) external view returns (bytes memory);
}

/// Only these external calls are modeled; these contracts are not deploy evidence.
contract ReleaseTransmitter {
    uint32 public localDomain;
}

contract ReleaseEndpoint {
    struct SetConfigParam {
        uint32 eid;
        uint32 configType;
        bytes config;
    }

    function setSendLibrary(address, uint32, address) external {}
    function setReceiveLibrary(address, uint32, address, uint256) external {}
    function setConfig(address, address, SetConfigParam[] calldata) external {}
    function setDelegate(address) external {}
}

/// Replays each init code at its release address and hashes the runtime it leaves.
/// `RUNTIME_CODE_INPUT` points to a file holding `abi.encode(Run[])`.
contract RuntimeCode {
    struct Run {
        uint256 chainId;
        address creator;
        address deployed;
        bytes32 create2Salt;
        bool create3;
        bytes initCode;
        address[] dependencies;
        address transmitter;
        uint32 localDomain;
        address endpoint;
        address[] children;
    }

    Vm private constant VM = Vm(
        address(uint160(uint256(keccak256("hevm cheat code"))))
    );

    error UnexpectedDeployment(uint256 index, address deployed);
    error MissingCode(address target);
    error ResetFailed();

    function run() external returns (bytes32[] memory hashes) {
        Run[] memory runs = abi.decode(
            VM.readFileBinary(VM.envString("RUNTIME_CODE_INPUT")),
            (Run[])
        );
        uint256 count = runs.length;
        for (uint256 i = 0; i < runs.length; ++i) {
            count += runs[i].children.length;
        }
        hashes = new bytes32[](count);

        uint256 next;
        for (uint256 i = 0; i < runs.length; ++i) {
            uint256 snapshot = VM.snapshotState();
            deploy(runs[i], i);
            hashes[next++] = runtimeCodeHash(runs[i].deployed);
            for (uint256 j = 0; j < runs[i].children.length; ++j) {
                hashes[next++] = runtimeCodeHash(runs[i].children[j]);
            }
            if (!VM.revertToStateAndDelete(snapshot)) revert ResetFailed();
        }
    }

    function deploy(Run memory one, uint256 index) private {
        VM.chainId(one.chainId);

        // Known contract dependencies only need to pass EXTCODESIZE. Any
        // unexpected call into them must fail, not return fabricated data.
        for (uint256 j = 0; j < one.dependencies.length; ++j) {
            VM.etch(one.dependencies[j], hex"60006000fd");
        }
        if (one.transmitter != address(0)) {
            VM.etch(one.transmitter, type(ReleaseTransmitter).runtimeCode);
            VM.store(
                one.transmitter,
                bytes32(0),
                bytes32(uint256(one.localDomain))
            );
        }
        if (one.endpoint != address(0)) {
            VM.etch(one.endpoint, type(ReleaseEndpoint).runtimeCode);
        }

        bytes memory initCode = one.initCode;
        address deployed;
        if (one.create3) {
            // A fresh CreateX proxy deploys the instance at CREATE nonce 1.
            VM.setNonceUnsafe(one.creator, 1);
            VM.prank(one.creator);
            assembly {
                deployed := create(0, add(initCode, 32), mload(initCode))
            }
        } else {
            bytes32 salt = one.create2Salt;
            VM.prank(one.creator);
            assembly {
                deployed := create2(0, add(initCode, 32), mload(initCode), salt)
            }
        }
        if (deployed != one.deployed)
            revert UnexpectedDeployment(index, deployed);
    }

    function runtimeCodeHash(address target) private view returns (bytes32) {
        if (target.code.length == 0) revert MissingCode(target);
        return target.codehash;
    }
}
