// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IAndxVault} from "./IAndxVault.sol";

/// @title AndX Vault
/// @notice Native-ETH vault. Users deposit, then sign an EIP-712 `Withdraw`
///         authorization that ANY submitter may relay. No admin, no sweep, no mint.
contract AndxVault is IAndxVault {
    // ---------------------------------------------------------------- errors
    error ZeroValue();
    error ZeroAddress();
    error ZeroAmount();
    error InsufficientBalance();
    error BadNonce();
    error Expired();
    error BadSignature();
    error TransferFailed();
    error Reentrancy();

    // ------------------------------------------------------------- constants
    bytes32 private constant _DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 public constant WITHDRAW_TYPEHASH = keccak256(
        "Withdraw(address owner,address recipient,uint256 amount,uint256 nonce,uint256 deadline)"
    );
    bytes32 private constant _NAME_HASH = keccak256("AndX Vault");
    bytes32 private constant _VERSION_HASH = keccak256("1");
    /// @dev secp256k1n/2. Signatures with s above this are malleable and rejected (EIP-2).
    uint256 private constant _HALF_N = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    // ----------------------------------------------------------------- state
    mapping(address => uint256) public balances;
    mapping(address => uint256) public nonces;
    uint256 public totalLiability;
    uint256 private _locked = 1;

    modifier nonReentrant() {
        if (_locked != 1) revert Reentrancy();
        _locked = 2;
        _;
        _locked = 1;
    }

    // ------------------------------------------------------------------ API
    /// @inheritdoc IAndxVault
    function deposit() external payable nonReentrant {
        if (msg.value == 0) revert ZeroValue();
        balances[msg.sender] += msg.value;
        totalLiability += msg.value;
        emit Deposited(msg.sender, msg.value);
    }

    /// @inheritdoc IAndxVault
    function withdraw(Withdraw calldata auth, bytes calldata signature) external nonReentrant {
        if (auth.owner == address(0) || auth.recipient == address(0)) revert ZeroAddress();
        if (auth.amount == 0) revert ZeroAmount();
        if (block.timestamp > auth.deadline) revert Expired();
        uint256 bal = balances[auth.owner];
        if (auth.amount > bal) revert InsufficientBalance();
        uint256 n = nonces[auth.owner];
        if (auth.nonce != n) revert BadNonce();
        if (_recover(digest(auth), signature) != auth.owner) revert BadSignature();

        // Effects before interaction (checks-effects-interactions); the guard is
        // defence in depth and does not replace correct ordering.
        unchecked {
            // amount <= bal <= totalLiability, so these cannot underflow.
            balances[auth.owner] = bal - auth.amount;
            totalLiability -= auth.amount;
            nonces[auth.owner] = n + 1;
        }
        emit Withdrawn(auth.owner, auth.recipient, auth.amount, n);

        (bool ok,) = auth.recipient.call{value: auth.amount}("");
        if (!ok) revert TransferFailed(); // reverts everything incl. nonce + accounting
    }

    // -------------------------------------------------------------- EIP-712
    function domainSeparator() public view returns (bytes32) {
        return keccak256(abi.encode(_DOMAIN_TYPEHASH, _NAME_HASH, _VERSION_HASH, block.chainid, address(this)));
    }

    /// @inheritdoc IAndxVault
    function digest(Withdraw calldata auth) public view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(WITHDRAW_TYPEHASH, auth.owner, auth.recipient, auth.amount, auth.nonce, auth.deadline)
        );
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash));
    }

    /// @dev Strict ECDSA: exactly 65 bytes, v in {27,28}, low-s, non-zero signer.
    function _recover(bytes32 hash, bytes calldata sig) private pure returns (address signer) {
        if (sig.length != 65) revert BadSignature();
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if (uint256(s) > _HALF_N || (v != 27 && v != 28)) revert BadSignature();
        signer = ecrecover(hash, v, r, s);
        if (signer == address(0)) revert BadSignature();
    }
}
