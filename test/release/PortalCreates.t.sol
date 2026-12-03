// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {Portal} from "../../contracts/Portal.sol";
import {Executor} from "../../contracts/Executor.sol";
import {Proxy} from "../../contracts/vault/Proxy.sol";
import {Vault} from "../../contracts/vault/Vault.sol";
import {Reward, TokenAmount} from "../../contracts/types/Intent.sol";

/**
 * @notice Pins what `scripts/release/build.ts` publishes in wiring.json
 *         about a Portal: its Vault implementation is its CREATE nonce 1,
 *         its Executor nonce 2, each has the runtime code its creation code
 *         leaves when the Portal's address creates it, and an intent's vault
 *         is the `Proxy` CREATE2'd by the Portal with the intent hash as salt.
 *         A change to Portal's constructor or to the vault clone breaks this
 *         test before it breaks an integrator's pins.
 */
contract PortalCreatesTest is Test {
    function test_vaultImplementationThenExecutor() public {
        Portal portal = new Portal(address(0));

        address vaultImplementation = vm.computeCreateAddress(
            address(portal),
            1
        );

        assertGt(vaultImplementation.code.length, 0);
        assertEq(
            address(portal.executor()),
            vm.computeCreateAddress(address(portal), 2)
        );
    }

    function test_createdCodeIsCreationCodeRunFromThePortal() public {
        Portal portal = new Portal(address(0));
        address vaultImplementation = vm.computeCreateAddress(
            address(portal),
            1
        );

        vm.prank(address(portal));
        address vault = address(new Vault());
        vm.prank(address(portal));
        address executor = address(new Executor());

        assertEq(vaultImplementation.codehash, vault.codehash);
        assertEq(address(portal.executor()).codehash, executor.codehash);
    }

    function test_vaultIsTheProxyCreate2dWithTheIntentHash() public {
        Portal portal = new Portal(address(0));
        address vaultImplementation = vm.computeCreateAddress(
            address(portal),
            1
        );
        Reward memory reward = Reward({
            deadline: 1,
            creator: address(1),
            prover: address(2),
            nativeAmount: 0,
            tokens: new TokenAmount[](0)
        });
        bytes memory route = hex"1234";
        (bytes32 intentHash, , ) = portal.getIntentHash(10, route, reward);

        assertEq(
            portal.intentVaultAddress(10, route, reward),
            vm.computeCreate2Address(
                intentHash,
                keccak256(
                    abi.encodePacked(
                        type(Proxy).creationCode,
                        abi.encode(vaultImplementation)
                    )
                ),
                address(portal)
            )
        );
    }
}
