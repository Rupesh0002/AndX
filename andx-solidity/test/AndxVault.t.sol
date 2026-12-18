// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {VaultBase} from "./Helpers.sol";
import {AndxVault} from "../src/AndxVault.sol";
import {IAndxVault} from "../src/IAndxVault.sol";

/// Receiver that tries to re-enter withdraw / deposit during the payout callback.
contract Reenterer {
    AndxVault public vault;
    IAndxVault.Withdraw public auth;
    bytes public sig;
    bool public reenterWithdraw;
    bool public reenterDeposit;
    bool public reentrySucceeded;

    constructor(AndxVault v) { vault = v; }
    function arm(IAndxVault.Withdraw memory a, bytes memory s, bool w, bool d) external {
        auth = a; sig = s; reenterWithdraw = w; reenterDeposit = d;
    }
    receive() external payable {
        if (reenterWithdraw) {
            try vault.withdraw(auth, sig) { reentrySucceeded = true; } catch {}
        }
        if (reenterDeposit) {
            try vault.deposit{value: 1}() { reentrySucceeded = true; } catch {}
        }
    }
}

contract Rejecter { receive() external payable { revert("no"); } }

contract AndxVaultTest is VaultBase {
    uint256 constant DL = 1_000_000;

    function setUp() public override {
        super.setUp();
        vm.warp(1_000);
        vm.prank(alice);
        vault.deposit{value: 10 ether}();
    }

    function _w(uint256 amt, uint256 n, uint256 dl) internal view returns (IAndxVault.Withdraw memory) {
        return _auth(alice, carol, amt, n, dl);
    }

    // ---------------------------------------------------------------- happy
    function test_depositCreditsAndEmits() public {
        vm.expectEmit(true, false, false, true);
        emit IAndxVault.Deposited(bob, 3 ether);
        vm.prank(bob);
        vault.deposit{value: 3 ether}();
        assertEq(vault.balances(bob), 3 ether);
        assertEq(vault.totalLiability(), 13 ether);
        assertEq(vault.nonces(bob), 0);
    }

    function test_zeroDepositReverts() public {
        vm.prank(bob);
        vm.expectRevert(AndxVault.ZeroValue.selector);
        vault.deposit{value: 0}();
    }

    function test_withdrawHappyPath_anySubmitter() public {
        IAndxVault.Withdraw memory a = _w(4 ether, 0, DL);
        bytes memory s = _sig(ALICE_PK, a);
        vm.expectEmit(true, true, false, true);
        emit IAndxVault.Withdrawn(alice, carol, 4 ether, 0);
        vm.prank(bob); // third-party relayer
        vault.withdraw(a, s);
        assertEq(carol.balance, 4 ether);
        assertEq(vault.balances(alice), 6 ether);
        assertEq(vault.nonces(alice), 1);
        assertEq(vault.totalLiability(), 6 ether);
    }

    function test_digestMatchesIndependentEip712() public view {
        IAndxVault.Withdraw memory a = _w(1, 0, DL);
        assertEq(vault.digest(a), _digestFor("AndX Vault", "1", block.chainid, address(vault), a));
    }

    // ---------------------------------------------------- signature binding
    function test_wrongSigner() public {
        IAndxVault.Withdraw memory a = _w(1 ether, 0, DL);
        bytes memory s = _sig(BOB_PK, a);
        vm.expectRevert(AndxVault.BadSignature.selector);
        vault.withdraw(a, s);
    }

    function test_wrongDomainName() public {
        IAndxVault.Withdraw memory a = _w(1 ether, 0, DL);
        bytes memory s = _sign(ALICE_PK, _digestFor("Other", "1", block.chainid, address(vault), a));
        vm.expectRevert(AndxVault.BadSignature.selector);
        vault.withdraw(a, s);
    }

    function test_wrongDomainVersion() public {
        IAndxVault.Withdraw memory a = _w(1 ether, 0, DL);
        bytes memory s = _sign(ALICE_PK, _digestFor("AndX Vault", "2", block.chainid, address(vault), a));
        vm.expectRevert(AndxVault.BadSignature.selector);
        vault.withdraw(a, s);
    }

    function test_wrongChain() public {
        IAndxVault.Withdraw memory a = _w(1 ether, 0, DL);
        bytes memory s = _sign(ALICE_PK, _digestFor("AndX Vault", "1", 1, address(vault), a));
        vm.expectRevert(AndxVault.BadSignature.selector);
        vault.withdraw(a, s);
    }

    function test_signatureFromOtherChainIdAfterFork() public {
        IAndxVault.Withdraw memory a = _w(1 ether, 0, DL);
        bytes memory s = _sig(ALICE_PK, a); // signed for chain 31337
        vm.chainId(1);
        vm.expectRevert(AndxVault.BadSignature.selector);
        vault.withdraw(a, s);
    }

    function test_wrongVerifyingContract() public {
        AndxVault other = new AndxVault();
        IAndxVault.Withdraw memory a = _w(1 ether, 0, DL);
        bytes memory s = _sig(ALICE_PK, a);
        vm.prank(alice);
        other.deposit{value: 2 ether}();
        vm.expectRevert(AndxVault.BadSignature.selector); // sig bound to `vault`, replayed on `other`
        other.withdraw(a, s);
    }

    function test_changedRecipientAmountDeadline() public {
        IAndxVault.Withdraw memory a = _w(1 ether, 0, DL);
        bytes memory s = _sig(ALICE_PK, a);
        IAndxVault.Withdraw memory t = _auth(alice, bob, 1 ether, 0, DL);
        vm.expectRevert(AndxVault.BadSignature.selector);
        vault.withdraw(t, s);
        t = _auth(alice, carol, 2 ether, 0, DL);
        vm.expectRevert(AndxVault.BadSignature.selector);
        vault.withdraw(t, s);
        t = _auth(alice, carol, 1 ether, 0, DL + 1);
        vm.expectRevert(AndxVault.BadSignature.selector);
        vault.withdraw(t, s);
    }

    function test_malformedLengths() public {
        IAndxVault.Withdraw memory a = _w(1 ether, 0, DL);
        bytes memory s = _sig(ALICE_PK, a);
        vm.expectRevert(AndxVault.BadSignature.selector);
        vault.withdraw(a, new bytes(0));
        vm.expectRevert(AndxVault.BadSignature.selector);
        vault.withdraw(a, abi.encodePacked(s, uint8(0)));
        bytes memory shortSig = new bytes(64);
        for (uint256 i; i < 64; i++) shortSig[i] = s[i];
        vm.expectRevert(AndxVault.BadSignature.selector);
        vault.withdraw(a, shortSig);
    }

    function test_highS_rejected_butValidLowSAccepted() public {
        IAndxVault.Withdraw memory a = _w(1 ether, 0, DL);
        (uint8 v, bytes32 r, bytes32 s) = vm_sign(ALICE_PK, vault.digest(a));
        uint256 n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        bytes32 hs = bytes32(n - uint256(s));
        uint8 flipped = v == 27 ? 28 : 27;
        // the mathematically valid malleated twin must be rejected
        vm.expectRevert(AndxVault.BadSignature.selector);
        vault.withdraw(a, abi.encodePacked(r, hs, flipped));
        vault.withdraw(a, abi.encodePacked(r, s, v));
        assertEq(vault.nonces(alice), 1);
    }

    function test_badV_and_zeroRecovery() public {
        IAndxVault.Withdraw memory a = _w(1 ether, 0, DL);
        (, bytes32 r, bytes32 s) = vm_sign(ALICE_PK, vault.digest(a));
        vm.expectRevert(AndxVault.BadSignature.selector);
        vault.withdraw(a, abi.encodePacked(r, s, uint8(0)));
        vm.expectRevert(AndxVault.BadSignature.selector);
        vault.withdraw(a, abi.encodePacked(r, s, uint8(29)));
        // r = 0 makes ecrecover return address(0)
        vm.expectRevert(AndxVault.BadSignature.selector);
        vault.withdraw(a, abi.encodePacked(bytes32(0), s, uint8(27)));
    }

    // ------------------------------------------------------------ replay etc.
    function test_replaySameSignature() public {
        IAndxVault.Withdraw memory a = _w(1 ether, 0, DL);
        bytes memory s = _sig(ALICE_PK, a);
        vault.withdraw(a, s);
        vm.expectRevert(AndxVault.BadNonce.selector);
        vault.withdraw(a, s);
        assertEq(carol.balance, 1 ether);
    }

    function test_nonceMustBeCurrent() public {
        IAndxVault.Withdraw memory a = _w(1 ether, 1, DL); // future nonce
        bytes memory s = _sig(ALICE_PK, a);
        vm.expectRevert(AndxVault.BadNonce.selector);
        vault.withdraw(a, s);
    }

    function test_deadlineBoundary() public {
        IAndxVault.Withdraw memory a = _w(1 ether, 0, 1_000); // == block.timestamp
        vault.withdraw(a, _sig(ALICE_PK, a)); // allowed
        vm.warp(1_001);
        IAndxVault.Withdraw memory b = _w(1 ether, 1, 1_000); // one second expired
        bytes memory s = _sig(ALICE_PK, b);
        vm.expectRevert(AndxVault.Expired.selector);
        vault.withdraw(b, s);
    }

    function test_zeroAmountAndOverdraft() public {
        IAndxVault.Withdraw memory a = _w(0, 0, DL);
        bytes memory s = _sig(ALICE_PK, a);
        vm.expectRevert(AndxVault.ZeroAmount.selector);
        vault.withdraw(a, s);
        a = _w(10 ether + 1, 0, DL);
        s = _sig(ALICE_PK, a);
        vm.expectRevert(AndxVault.InsufficientBalance.selector);
        vault.withdraw(a, s);
    }

    function test_zeroOwnerOrRecipient() public {
        IAndxVault.Withdraw memory a = _auth(alice, address(0), 1, 0, DL);
        bytes memory s = _sig(ALICE_PK, a);
        vm.expectRevert(AndxVault.ZeroAddress.selector);
        vault.withdraw(a, s);
        a = _auth(address(0), carol, 1, 0, DL);
        vm.expectRevert(AndxVault.ZeroAddress.selector);
        vault.withdraw(a, hex"00");
    }

    // ------------------------------------------------------------ recipients
    function test_callbackRecipient_cannotReenterWithdraw() public {
        Reenterer r = new Reenterer(vault);
        IAndxVault.Withdraw memory a = _auth(alice, address(r), 1 ether, 0, DL);
        bytes memory s = _sig(ALICE_PK, a);
        r.arm(a, s, true, false);
        vault.withdraw(a, s);
        assertFalse(r.reentrySucceeded());
        assertEq(address(r).balance, 1 ether);
        assertEq(vault.balances(alice), 9 ether); // debited exactly once
        assertEq(vault.nonces(alice), 1);
    }

    function test_callbackRecipient_cannotReenterDeposit() public {
        Reenterer r = new Reenterer(vault);
        IAndxVault.Withdraw memory a = _auth(alice, address(r), 1 ether, 0, DL);
        bytes memory s = _sig(ALICE_PK, a);
        r.arm(a, s, false, true);
        vm.deal(address(r), 0);
        vault.withdraw(a, s);
        assertFalse(r.reentrySucceeded());
        assertEq(vault.totalLiability(), 9 ether);
    }

    function test_revertingRecipient_rollsBackEverything() public {
        Rejecter rj = new Rejecter();
        IAndxVault.Withdraw memory a = _auth(alice, address(rj), 1 ether, 0, DL);
        bytes memory s = _sig(ALICE_PK, a);
        vm.expectRevert(AndxVault.TransferFailed.selector);
        vault.withdraw(a, s);
        assertEq(vault.balances(alice), 10 ether);
        assertEq(vault.nonces(alice), 0);
        assertEq(vault.totalLiability(), 10 ether);
    }

    // --------------------------------------------------------- concurrency
    function test_sameSignature_20Submitters_oneSucceeds() public {
        IAndxVault.Withdraw memory a = _w(1 ether, 0, DL);
        bytes memory s = _sig(ALICE_PK, a);
        uint256 ok;
        for (uint256 i; i < 20; i++) {
            vm.prank(address(uint160(0x1000 + i)));
            try vault.withdraw(a, s) { ok++; } catch {}
        }
        assertEq(ok, 1);
        assertEq(carol.balance, 1 ether);
        assertEq(vault.balances(alice), 9 ether);
    }

    function test_differentSignatures_sameNonce_cannotExceedBalance() public {
        // two competing authorizations at nonce 0 for different amounts/recipients
        IAndxVault.Withdraw memory a1 = _auth(alice, carol, 6 ether, 0, DL);
        IAndxVault.Withdraw memory a2 = _auth(alice, bob, 3 ether, 0, DL);
        bytes memory s1 = _sig(ALICE_PK, a1);
        bytes memory s2 = _sig(ALICE_PK, a2);
        vault.withdraw(a1, s1);
        vm.expectRevert(AndxVault.BadNonce.selector);
        vault.withdraw(a2, s2);
        // a follow-up at nonce 1 exceeding remaining balance is refused
        IAndxVault.Withdraw memory a3 = _auth(alice, bob, 5 ether, 1, DL);
        bytes memory s3 = _sig(ALICE_PK, a3);
        vm.expectRevert(AndxVault.InsufficientBalance.selector);
        vault.withdraw(a3, s3);
        assertEq(carol.balance, 6 ether); assertEq(vault.balances(alice), 4 ether);
    }

    function test_twoOwnersIsolated() public {
        vm.prank(bob);
        vault.deposit{value: 1 ether}();
        // alice's signature cannot spend bob's credit and vice versa
        IAndxVault.Withdraw memory a = _auth(bob, carol, 5 ether, 0, DL);
        bytes memory sb = _sig(BOB_PK, a);
        vm.expectRevert(AndxVault.InsufficientBalance.selector);
        vault.withdraw(a, sb);
        IAndxVault.Withdraw memory forged = _auth(bob, carol, 1 ether, 0, DL);
        bytes memory sf = _sig(ALICE_PK, forged);
        vm.expectRevert(AndxVault.BadSignature.selector);
        vault.withdraw(forged, sf);
        assertEq(vault.balances(bob), 1 ether);
        assertEq(vault.balances(alice), 10 ether);
        assertEq(vault.nonces(bob), 0);
    }

    // ------------------------------------------------------------ precision
    function test_precisionAbove2pow53() public {
        uint256 big = (1 << 53) + 1; // 9007199254740993 wei, not representable as a JS Number
        vm.prank(bob);
        vault.deposit{value: big}();
        IAndxVault.Withdraw memory a = _auth(bob, carol, big - 1, 0, DL);
        uint256 before = carol.balance;
        vault.withdraw(a, _sig(BOB_PK, a));
        assertEq(carol.balance - before, big - 1);
        assertEq(vault.balances(bob), 1);
    }

    function test_forcedEthKeepsBackingAboveLiability() public {
        vm.deal(address(this), 1 ether);
        new Force{value: 1 ether}(address(vault));
        assertGt(address(vault).balance, vault.totalLiability());
        (bool ok,) = address(vault).call{value: 1}(""); // plain transfers revert
        assertFalse(ok);
    }
}

contract Force { constructor(address t) payable { selfdestruct(payable(t)); } }
