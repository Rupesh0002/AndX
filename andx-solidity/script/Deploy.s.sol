// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {AndxVault} from "../src/AndxVault.sol";

/// Deploys AndxVault (src/AndxVault.sol) to whichever chain --rpc-url points at. Key comes from DEPLOYER_PRIVATE_KEY in .env.
///   forge script script/Deploy.s.sol:Deploy --rpc-url amoy --broadcast     deploy   (amoy = a name in [rpc_endpoints] of foundry.toml)
///   forge script script/Deploy.s.sol:Deploy --rpc-url amoy                 dry run (no transaction, no gas)
/// To add a chain: add it under [rpc_endpoints] in foundry.toml, then use its name in --rpc-url.
contract Deploy is Script {
    // Public Anvil key #0: anyone can read it, so it must never sign on a public network.
    address constant ANVIL_DEPLOYER = 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266;

    function run() external returns (AndxVault vault) {
        string memory raw = vm.envString("DEPLOYER_PRIVATE_KEY");
        bytes memory b = bytes(raw);
        bool has0x = b.length > 1 && b[0] == "0" && (b[1] == "x" || b[1] == "X");
        uint256 pk = vm.parseUint(has0x ? raw : string.concat("0x", raw));
        address deployer = vm.addr(pk);
        require(block.chainid == 31337 || deployer != ANVIL_DEPLOYER, "refusing the public Anvil key on a public network");
        require(deployer.balance > 0, "deployer has no balance on this chain: fund it from a faucet first");

        console.log("chain", block.chainid);
        console.log("deployer", deployer);
        vm.startBroadcast(pk);
        vault = new AndxVault();
        vm.stopBroadcast();
        console.log("AndxVault", address(vault));
        console.log("Backend .env: CONTRACT_ADDRESS (above) and DEPLOYMENT_BLOCK =", block.number);
    }
}
