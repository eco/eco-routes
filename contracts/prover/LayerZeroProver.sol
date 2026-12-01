// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {ILayerZeroReceiver} from "../interfaces/layerzero/ILayerZeroReceiver.sol";
import {ILayerZeroEndpointV2} from "../interfaces/layerzero/ILayerZeroEndpointV2.sol";
import {MessageBridgeProver} from "./MessageBridgeProver.sol";

/**
 * @title LayerZeroProver
 * @notice Prover implementation using LayerZero's cross-chain messaging system
 * @dev Processes proof messages from LayerZero endpoint and records proven intents
 */
contract LayerZeroProver is ILayerZeroReceiver, MessageBridgeProver {
    using SafeCast for uint256;
    /**
     * @notice Struct for unpacked data from _data parameter
     * @dev Contains fields decoded from the _data parameter
     */
    struct UnpackedData {
        bytes32 sourceChainProver; // Address of prover on source chain
        uint128 gasLimit; // Gas limit for execution
    }

    /**
     * @notice Constant indicating this contract uses LayerZero for proving
     */
    string public constant PROOF_TYPE = "LayerZero";

    /**
     * @notice Additional gas allocated per intent in the batch.
     * @dev Derived from worst-case measured cost of a cold SSTORE + event emission
     *      in _processIntentProofs (~25k measured), doubled for safety margin.
     *      The total gas floor for a batch is MIN_GAS_LIMIT + n * GAS_PER_INTENT.
     */
    uint256 public constant GAS_PER_INTENT = 50_000;

    /**
     * @notice Address of local LayerZero endpoint
     */
    address public immutable ENDPOINT;

    /**
     * @notice LayerZero endpoint address cannot be zero
     */
    error EndpointCannotBeZeroAddress();

    /**
     * @notice LayerZero endpoint address cannot be zero
     */
    error DelegateCannotBeZeroAddress();

    /**
     * @notice Caller is not the current delegate
     */
    error NotDelegate();

    /**
     * @notice Emitted when delegation is permanently revoked
     * @param delegate The address that was the delegate before revocation
     */
    event DelegationRevoked(address indexed delegate);

    /**
     * @param endpoint Address of local LayerZero endpoint
     * @param portal Address of Portal contract
     * @param provers Array of trusted prover addresses (as bytes32 for cross-VM compatibility)
     * @param minGasLimit Minimum gas limit for cross-chain messages (200k if zero)
     * @param domainConfig Trusted origin-domain-to-chainId mapping entries
     */
    constructor(
        address endpoint,
        address delegate,
        address portal,
        bytes32[] memory provers,
        uint256 minGasLimit,
        Domain[] memory domainConfig
    ) MessageBridgeProver(portal, provers, minGasLimit, domainConfig) {
        if (endpoint == address(0)) revert EndpointCannotBeZeroAddress();
        if (delegate == address(0)) revert DelegateCannotBeZeroAddress();

        // Store the LayerZero endpoint address for future reference
        ENDPOINT = endpoint;

        // Set the delegate address on the LayerZero endpoint
        // The delegate is authorized to configure LayerZero settings on behalf of this contract
        // This includes setting configs, managing paths, and other administrative functions
        ILayerZeroEndpointV2(endpoint).setDelegate(delegate);
    }

    /**
     * @notice Permanently revokes the endpoint delegate by setting it to address(this).
     * @dev Since this contract cannot send external transactions, setting the delegate
     *      to address(this) makes all privileged endpoint actions (setConfig, setSendLibrary,
     *      skip, etc.) permanently uncallable. Can only be called by the current delegate.
     *      This action is irreversible.
     */
    function revokeDelegation() external {
        if (
            msg.sender !=
            ILayerZeroEndpointV2(ENDPOINT).delegates(address(this))
        ) {
            revert NotDelegate();
        }
        ILayerZeroEndpointV2(ENDPOINT).setDelegate(address(this));
        emit DelegationRevoked(msg.sender);
    }

    /**
     * @notice Handles incoming LayerZero messages containing proof data
     * @dev Processes batch updates to proven intents from valid sources
     * @param origin Origin information containing source endpoint and sender
     * param guid Unique identifier for the message (not used here)
     * @param message Encoded array of intent hashes and claimants
     * param executor Address of the executor (should be endpoint or zero)
     * param extraData Additional data for message processing (not used here)
     */
    function lzReceive(
        Origin calldata origin,
        bytes32 /* guid */,
        bytes calldata message,
        address /* executor */,
        bytes calldata /* extraData */
    ) external payable override only(ENDPOINT) {
        // Validate sender is not zero
        if (origin.sender == bytes32(0)) {
            revert MessageSenderCannotBeZeroAddress();
        }

        _handleCrossChainMessage(uint64(origin.srcEid), origin.sender, message);
    }

    /**
     * @notice Check if path is allowed for receiving messages
     * @param origin Origin information to check
     * @return Whether the origin is allowed
     */
    function allowInitializePath(
        Origin calldata origin
    ) external view override returns (bool) {
        return
            isWhitelisted(origin.sender) &&
            _chainIdByDomain[origin.srcEid] != 0;
    }

    /**
     * @notice Get next expected nonce from a source
     * @dev Always returns 0 as we don't track nonces
     * @return Always returns 0 as we don't track nonces
     */
    // Nonce tracking intentionally disabled; replay is prevented by the already-proven skip in _processIntentProofs.
    function nextNonce(
        uint32 /* srcEid */,
        bytes32 /* sender */
    ) external pure override returns (uint64) {
        // We don't track nonces, return 0
        return 0;
    }

    /**
     * @notice Implementation of message dispatch for LayerZero
     * @dev Called by base prove() function after common validations
     * @param domainID Domain ID of the source chain
     * @param encodedProofs Encoded (intentHash, claimant) pairs as bytes
     * @param data Additional data for message formatting
     * @param fee Fee amount for message dispatch
     */
    function _dispatchMessage(
        uint64 domainID,
        bytes calldata encodedProofs,
        bytes calldata data,
        uint256 fee
    ) internal override {
        // Parse incoming data into a structured format
        UnpackedData memory unpacked = _unpackData(data);

        // Create messaging parameters for LayerZero
        ILayerZeroEndpointV2.MessagingParams
            memory params = _formatLayerZeroMessage(
                domainID,
                encodedProofs,
                unpacked
            );

        // Send the message through LayerZero endpoint
        // solhint-disable-next-line check-send-result
        ILayerZeroEndpointV2(ENDPOINT).send{value: fee}(
            params,
            msg.sender // refund address
        );
    }

    /**
     * @notice Calculates the fee required for LayerZero message dispatch
     * @dev Queries the Endpoint contract for accurate fee estimation
     * @param domainID Domain ID of the source chain
     * @param encodedProofs Encoded (intentHash, claimant) pairs as bytes
     * @param data Additional data for message formatting
     * @return Fee amount required for message dispatch
     */
    function fetchFee(
        uint64 domainID,
        bytes calldata encodedProofs,
        bytes calldata data
    ) public view override returns (uint256) {
        // Decode structured data from the raw input
        UnpackedData memory unpacked = _unpackData(data);

        // Process fee calculation using the decoded struct
        return _fetchFee(domainID, encodedProofs, unpacked);
    }

    /**
     * @notice Decodes the raw cross-chain message data into a structured format
     * @dev Parses ABI-encoded parameters into the UnpackedData struct. The gas limit
     *      is used as a caller-supplied floor; the actual gas used for the LZ message
     *      is max(gasLimit, MIN_GAS_LIMIT + n * GAS_PER_INTENT) computed in
     *      _formatLayerZeroMessage, so underfunding is not possible regardless of the
     *      value supplied here.
     * @param data Raw message data containing source chain information
     * @return unpacked Structured representation of the decoded parameters
     */
    function _unpackData(
        bytes calldata data
    ) internal pure returns (UnpackedData memory unpacked) {
        unpacked = abi.decode(data, (UnpackedData));
    }

    /**
     * @notice Internal function to calculate the fee with pre-decoded data
     * @param domainID Domain ID of the source chain
     * @param encodedProofs Encoded (intentHash, claimant) pairs as bytes
     * @param unpacked Struct containing decoded data from data parameter
     * @return Fee amount required for message dispatch
     */
    function _fetchFee(
        uint64 domainID,
        bytes calldata encodedProofs,
        UnpackedData memory unpacked
    ) internal view returns (uint256) {
        // Create messaging parameters for LayerZero
        ILayerZeroEndpointV2.MessagingParams
            memory params = _formatLayerZeroMessage(
                domainID,
                encodedProofs,
                unpacked
            );

        // Query LayerZero endpoint for accurate fee estimate
        ILayerZeroEndpointV2.MessagingFee memory fee = ILayerZeroEndpointV2(
            ENDPOINT
        ).quote(params, address(this));

        return fee.nativeFee;
    }

    /**
     * @notice Returns the proof type used by this prover
     * @return ProofType indicating LayerZero proving mechanism
     */
    function getProofType() external pure override returns (string memory) {
        return PROOF_TYPE;
    }

    /**
     * @notice Formats data for LayerZero message dispatch with encoded proofs
     * @dev Prepares all parameters needed for the Endpoint send call.
     *      The gas supplied to the destination executor is always at least
     *      MIN_GAS_LIMIT + numIntents * GAS_PER_INTENT, ensuring lzReceive
     *      cannot OOG regardless of batch size. The caller's gasLimit is used
     *      only if it exceeds this floor.
     * @param domainID Domain ID of the source chain
     * @param encodedProofs Encoded (intentHash, claimant) pairs as bytes
     * @param unpacked Struct containing decoded data from data parameter
     * @return params Structured dispatch parameters for LayerZero message
     */
    function _formatLayerZeroMessage(
        uint64 domainID,
        bytes calldata encodedProofs,
        UnpackedData memory unpacked
    )
        internal
        view
        returns (ILayerZeroEndpointV2.MessagingParams memory params)
    {
        // Use domain ID directly as endpoint ID with overflow check
        if (domainID > type(uint32).max) {
            revert DomainIdTooLarge(domainID);
        }
        params.dstEid = uint32(domainID);

        // Use the source chain prover address as the message recipient
        params.receiver = unpacked.sourceChainProver;

        params.message = encodedProofs;

        // Compute a gas floor proportional to the number of intents in the batch.
        // Each intent requires a cold SSTORE + event emission in _processIntentProofs.
        // The 8-byte header is subtracted before dividing by 64 (bytes per intent pair).
        uint256 numIntents = encodedProofs.length > 8
            ? (encodedProofs.length - 8) / 64
            : 0;
        uint128 gasFloor = (MIN_GAS_LIMIT + numIntents * GAS_PER_INTENT).toUint128();
        uint128 gasToUse = unpacked.gasLimit > gasFloor
            ? unpacked.gasLimit
            : gasFloor;

        // LZ V2 type-3 executor option (22 bytes):
        //   uint16(3)    — options format version (type 3)
        //   uint8(1)     — worker ID: executor
        //   uint16(17)   — option data length: 1 (option type byte) + 16 (uint128 gas)
        //   uint8(1)     — executor option type: lzReceive gas
        //   uint128(gas) — gas forwarded to lzReceive on the destination chain
        params.options = abi.encodePacked(
            uint16(3), // options version: type 3
            uint8(1), // worker: executor
            uint16(17), // data length: 1 + 16 bytes
            uint8(1), // executor option: lzReceive
            gasToUse // already uint128
        );
        params.payInLzToken = false;
    }

    /**
     * @notice Returns the semantic version of this contract
     * @dev Defined here rather than in a shared base, so changing this
     *      contract's version leaves every other contract's bytecode unchanged
     * @return Version string in semantic format
     */
    function version() external pure returns (string memory) {
        return "0.0.0";
    }
}
