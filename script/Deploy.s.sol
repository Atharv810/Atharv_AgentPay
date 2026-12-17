// SPDX-License-Identifier: MIT
pragma solidity ^0.8.13;

import {Script, console} from "forge-std/Script.sol";
import {MockUSDC} from "../contracts/MockUSDC.sol";
import {Checkout} from "../contracts/Checkout.sol";
import {SpendingAccount} from "../contracts/SpendingAccount.sol";

contract Deploy is Script {
    // Official Base Sepolia USDC address
    address constant BASE_SEPOLIA_USDC = 0x036CbD53842c5426634e7929541eC2318f3dCF7e;

    function run() external {
        uint256 deployerKey = vm.envUint("DEPLOYER_PRIVATE_KEY");
        uint256 agentKey = vm.envUint("AGENT_PRIVATE_KEY");
        uint256 merchant1Key = vm.envUint("MERCHANT_PRIVATE_KEY");

        address owner = vm.addr(deployerKey);
        address agent = vm.addr(agentKey);
        address merchant1 = vm.addr(merchant1Key);

        vm.startBroadcast(deployerKey);

        address usdcAddress;

        // 1. Use your existing MockUSDC on Anvil (31337), or real USDC on Base Sepolia (84532)
        if (block.chainid == 31337) {
            MockUSDC mockUsdc = new MockUSDC();
            usdcAddress = address(mockUsdc);
            console.log("Deployed MockUSDC at:", usdcAddress);
        } else {
            usdcAddress = BASE_SEPOLIA_USDC;
            console.log("Using Base Sepolia USDC at:", usdcAddress);
        }

        // 2. Deploy Checkout (2.5% fee = 250 bps)
        Checkout checkout = new Checkout(usdcAddress, owner, 250);
        console.log("Deployed Checkout at:", address(checkout));

        // 3. Deploy SpendingAccount (Per-tx cap: 10 USDC, Daily limit: 25 USDC)
        SpendingAccount spendingAccount = new SpendingAccount(
            usdcAddress,
            checkout,
            owner,
            agent,
            10e6,
            25e6
        );
        console.log("Deployed SpendingAccount at:", address(spendingAccount));

        // 4. Allowlist Merchant 1 (Merchant 2 remains un-allowlisted for failure demo)
        spendingAccount.setAllowedMerchant(merchant1, true);
        console.log("Allowlisted Merchant 1:", merchant1);

        // 5. Mint test mUSDC locally on Anvil
        if (block.chainid == 31337) {
            MockUSDC(usdcAddress).mint(owner, 500e6);
            MockUSDC(usdcAddress).mint(address(spendingAccount), 100e6);
            console.log("Minted 100 mUSDC to SpendingAccount & 500 mUSDC to Owner");
        }

        vm.stopBroadcast();
    }
}
