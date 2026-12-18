.PHONY: build test mutation artifacts
build:       ## compile
	forge build
test:        ## 27 unit + 5 invariants (128x64) + mutation; evidence in evidence/contracts/
	bash scripts/test-all.sh
mutation:    ## remove nonce increment, suite must FAIL, source restored
	bash scripts/mutation.sh
artifacts:   ## write artifacts/AndxVault.json (abi + bytecode) -> copy it into the backend project's artifacts/
	forge build && node -e "const d=require('./out/AndxVault.sol/AndxVault.json');require('fs').writeFileSync('artifacts/AndxVault.json',JSON.stringify({contractName:'AndxVault',abi:d.abi,bytecode:d.bytecode.object},null,1))"
