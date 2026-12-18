# andx-solidity — AndxVault (Foundry)

`src/AndxVault.sol` implements `IAndxVault`: EIP-712 `Withdraw` (name "AndX Vault", v1), strict ECDSA (65 bytes, v∈{27,28}, low-s,
non-zero signer), per-owner nonces, checks-effects-interactions + `nonReentrant`, no admin/sweep/mint, `balance(vault) >= totalLiability`.

## Prerequisites
Foundry (tested with v1.5.1) and solc **0.8.26**. If your network cannot reach binaries.soliditylang.org, put the static solc binary at
`~/.svm/0.8.26/solc-0.8.26` (`foundry.toml` sets `offline = true`). `lib/forge-std` (1.18.0) is vendored.

## Commands
```bash
make build      # forge build
make test       # 27 unit + 5 stateful invariants (128 runs x 64 depth) + mutation test; needs bash + node for the summary
make mutation   # deliberately removes the nonce increment: the suite must FAIL, then the source is restored
make artifacts  # regenerate artifacts/AndxVault.json -> copy to andx-backend/artifacts/
```
Evidence: `evidence/contracts/` — includes recorded successful action counts for the invariant runs
(see `evidence/contracts/invariant-summary.json`) and the mutation result.
All private keys in tests are TEST-ONLY.
