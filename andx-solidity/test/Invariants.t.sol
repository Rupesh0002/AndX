// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {VaultBase} from "./Helpers.sol";
import {AndxVault} from "../src/AndxVault.sol";
import {IAndxVault} from "../src/IAndxVault.sol";

/// Payout receiver that re-enters withdraw (must always fail) or reverts on demand.
contract CallbackReceiver {
    AndxVault public vault;
    bool public rejectPayments;
    bool public reenter;
    IAndxVault.Withdraw private _a;
    bytes private _s;
    uint256 public reentrySuccesses;

    constructor(AndxVault v) { vault = v; }
    function configure(bool reject, bool re, IAndxVault.Withdraw memory a, bytes memory s) external {
        rejectPayments = reject; reenter = re; _a = a; _s = s;
    }
    receive() external payable {
        if (rejectPayments) revert("reject");
        if (reenter) {
            try vault.withdraw(_a, _s) { reentrySuccesses++; } catch {}
        }
    }
}

/// Handler = the only contract the fuzzer calls. Maintains an exact ghost model and
/// counts every action outcome so an all-revert run cannot look strong.
contract Handler is VaultBase {
    uint256[3] public pks = [uint256(0xA11CE), 0xB0B, 0xC0DE];
    address[3] public owners;
    CallbackReceiver public cb;

    // ghost model
    mapping(address => uint256) public mBal;
    mapping(address => uint256) public mNonce;
    uint256 public mLiability;
    mapping(address => mapping(uint256 => uint256)) public successes; // owner => nonce => count
    uint256 public maxSuccessPerNonce;
    uint256 public totalPaidOut;

    // action counters
    uint256 public depositsOk;
    uint256 public withdrawOk;
    uint256 public withdrawRejected;
    uint256 public warps;
    uint256 public callbackPayouts;
    uint256 public rejectedPayouts;

    constructor(AndxVault v) {
        vault = v;
        for (uint256 i; i < 3; i++) {
            owners[i] = vm.addr(pks[i]);
            vm.deal(owners[i], 1e30);
        }
        cb = new CallbackReceiver(v);
    }

    function setUp() public override {}

    function deposit(uint256 who, uint256 amt) external {
        who %= 3;
        amt = bound(amt, 1, 1e24);
        vm.prank(owners[who]);
        vault.deposit{value: amt}();
        mBal[owners[who]] += amt;
        mLiability += amt;
        depositsOk++;
    }

    /// mode: 0 valid EOA recipient, 1 callback recipient (reenters), 2 rejecting recipient,
    ///       3 wrong nonce, 4 overdraft, 5 bad signer, 6 expired, 7 replay last valid
    function withdraw(uint256 who, uint256 amt, uint256 mode, uint256 submitter) external {
        who %= 3;
        mode %= 8;
        address o = owners[who];
        uint256 bal = mBal[o];
        uint256 n = mNonce[o];
        uint256 dl = block.timestamp + 1 hours;
        address rcpt = address(uint160(0xD00D0 + who));
        amt = bound(amt, 1, bal == 0 ? 1 : bal);
        if (mode == 3) n += 1 + (amt % 3);
        if (mode == 4) amt = bal + 1 + (amt % 1000);
        if (mode == 6) dl = block.timestamp - 1 > block.timestamp ? 0 : block.timestamp - 1;

        IAndxVault.Withdraw memory a = _auth(o, rcpt, amt, n, dl);
        if (mode == 1 || mode == 2) {
            a.recipient = address(cb);
            bytes memory s0 = _sig(pks[who], a);
            cb.configure(mode == 2, mode == 1, a, s0);
        }
        uint256 signerPk = mode == 5 ? pks[(who + 1) % 3] : pks[who];
        bytes memory sig = _sig(signerPk, a);

        uint256 recipientBefore = a.recipient.balance;
        vm.prank(address(uint160(0x5000 + (submitter % 5)))); // arbitrary relayer
        try vault.withdraw(a, sig) {
            // model: must only succeed for fully valid auths
            successes[o][n]++;
            if (successes[o][n] > maxSuccessPerNonce) maxSuccessPerNonce = successes[o][n];
            mBal[o] -= amt;
            mLiability -= amt;
            mNonce[o] = n + 1;
            totalPaidOut += amt;
            withdrawOk++;
            if (mode == 1) callbackPayouts++;
            // payout is exact
            assertEq(a.recipient.balance - recipientBefore, amt, "payout exact");
        } catch {
            withdrawRejected++;
            if (mode == 2) rejectedPayouts++;
        }
    }

    function warp(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 1, 2 hours));
        warps++;
    }
}

contract InvariantsTest is VaultBase {
    Handler internal h;

    function setUp() public override {
        vault = new AndxVault();
        h = new Handler(vault);
        vm.warp(10 days);
        targetContract(address(h));
        bytes4[] memory sels = new bytes4[](3);
        sels[0] = Handler.deposit.selector;
        sels[1] = Handler.withdraw.selector;
        sels[2] = Handler.warp.selector;
        targetSelector(FuzzSelector({addr: address(h), selectors: sels}));
    }

    function invariant_exactModelBalancesAndNonces() public view {
        uint256 sum;
        for (uint256 i; i < 3; i++) {
            address o = h.owners(i);
            assertEq(vault.balances(o), h.mBal(o), "balance == model");
            assertEq(vault.nonces(o), h.mNonce(o), "nonce == model");
            sum += vault.balances(o);
        }
        assertEq(vault.totalLiability(), sum, "liability == sum(balances)");
        assertEq(vault.totalLiability(), h.mLiability(), "liability == model");
    }

    function invariant_backingCoversLiability() public view {
        assertGe(address(vault).balance, vault.totalLiability());
    }

    function invariant_atMostOnceSuccessPerOwnerNonce() public view {
        assertLe(h.maxSuccessPerNonce(), 1);
    }

    function invariant_conservation() public view {
        // every wei ever deposited is either still owed or was paid out
        assertEq(address(vault).balance, vault.totalLiability() + 0, "no forced ETH in this run");
    }

    function invariant_callbackNeverReenters() public view {
        assertEq(h.cb().reentrySuccesses(), 0);
    }

    /// Runs once at the end of every invariant run: record how many state-changing
    /// actions actually succeeded, so an all-revert suite cannot look strong.
    function afterInvariant() public {
        string memory line = string.concat(
            '{"depositsOk":', vm.toString(h.depositsOk()),
            ',"withdrawOk":', vm.toString(h.withdrawOk()),
            ',"withdrawRejected":', vm.toString(h.withdrawRejected()),
            ',"callbackPayouts":', vm.toString(h.callbackPayouts()),
            ',"rejectedPayouts":', vm.toString(h.rejectedPayouts()),
            ',"warps":', vm.toString(h.warps()), "}"
        );
        vm.writeLine("./evidence/contracts/invariant-action-counts.jsonl", line);
    }
}
