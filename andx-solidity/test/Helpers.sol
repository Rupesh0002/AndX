// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {AndxVault} from "../src/AndxVault.sol";
import {IAndxVault} from "../src/IAndxVault.sol";

/// Shared signing helpers. Private keys are TEST-ONLY.
abstract contract VaultBase is Test {
    AndxVault internal vault;
    uint256 internal constant ALICE_PK = 0xA11CE;
    uint256 internal constant BOB_PK = 0xB0B;
    address internal alice;
    address internal bob;
    address internal carol = address(0xCA401);

    function setUp() public virtual {
        vault = new AndxVault();
        alice = vm.addr(ALICE_PK);
        bob = vm.addr(BOB_PK);
        vm.deal(alice, 1_000_000 ether);
        vm.deal(bob, 1_000_000 ether);
    }

    function _auth(address o, address r, uint256 amt, uint256 n, uint256 dl)
        internal
        pure
        returns (IAndxVault.Withdraw memory)
    {
        return IAndxVault.Withdraw(o, r, amt, n, dl);
    }

    function _digestFor(
        string memory name,
        string memory version,
        uint256 chainId,
        address verifying,
        IAndxVault.Withdraw memory a
    ) internal pure returns (bytes32) {
        bytes32 dom = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256(bytes(name)),
                keccak256(bytes(version)),
                chainId,
                verifying
            )
        );
        bytes32 sh = keccak256(
            abi.encode(
                keccak256("Withdraw(address owner,address recipient,uint256 amount,uint256 nonce,uint256 deadline)"),
                a.owner,
                a.recipient,
                a.amount,
                a.nonce,
                a.deadline
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", dom, sh));
    }

    function _sign(uint256 pk, bytes32 h) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm_sign(pk, h);
        return abi.encodePacked(r, s, v);
    }

    function vm_sign(uint256 pk, bytes32 h) internal pure returns (uint8, bytes32, bytes32) {
        return _vm().sign(pk, h);
    }

    function _vm() private pure returns (VmLike) {
        return VmLike(address(uint160(uint256(keccak256("hevm cheat code")))));
    }

    function _sig(uint256 pk, IAndxVault.Withdraw memory a) internal view returns (bytes memory) {
        return _sign(pk, vault.digest(a));
    }
}

interface VmLike {
    function sign(uint256 pk, bytes32 digest) external pure returns (uint8 v, bytes32 r, bytes32 s);
}
