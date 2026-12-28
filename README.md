# AgentPay

AgentPay is a stablecoin payment rail for AI agents: a paywalled merchant API (HTTP 402), an on-chain `Checkout` contract, and a spending-limited `SpendingAccount` wallet that an agent controls but cannot abuse.

Built with Solidity + Foundry (contracts/tests/scripts), TypeScript/Node.js (merchant server + agent), and React (storefront). It runs locally on Anvil (mock 6-decimal USDC) and is deployed on Base Sepolia (real testnet USDC).

## Deployed contracts (Base Sepolia)

- Network: Base Sepolia (`chainId: 84532`)
- USDC (real testnet): `0x036CbD53842c5426634e7929541eC2318f3dCF7e`
- Checkout: `0x890192f827e8FdC53Ae5ffbA7d0a2d5fc7b42fed`
- SpendingAccount: `0x9Cca438ace838342a27f75464011550B7F527fA3`
- Deployer/Owner: `0x7c3991275537D59f45Ffb78Dc7622ed0CDA378cE`
- Agent: `0x26B661B58465AcF72EB2aD1AE17e3851a02d023A`
- Merchant 1 (allowlisted): `0x263349A3e75aEDdC1CdBB67ad6F3aD9F9C03Fd3C`
- Merchant 2 (not allowlisted): `0x728c6af782DF85C4ae1b6330d69f2417fA68Cc3E`
- Basescan:
  - Checkout: https://sepolia.basescan.org/address/0x890192f827e8FdC53Ae5ffbA7d0a2d5fc7b42fed
  - SpendingAccount: https://sepolia.basescan.org/address/0x9Cca438ace838342a27f75464011550B7F527fA3

## Setup

Prerequisites: [Foundry](https://book.getfoundry.sh/getting-started/installation) (`forge`, `anvil`, `cast`), Node.js/npm, and Python 3.

1. Install dependencies (or let the run script install them):
   ```bash
   cd server && npm install
   cd ../agent && npm install
   cd ../frontend && npm install
   cd ..
   ```

2. Create `.env`:
   ```bash
   cp .env.example .env
   ```
   `.env.example` includes public Anvil-only test keys for the local demo. For Base Sepolia, replace with your own throwaway testnet keys and RPC/API values.

## Run the local market (single command)

```bash
./run-local.sh
```

This starts Anvil, deploys the local mock USDC + contracts, starts the merchant server (`http://localhost:3001`), and starts the frontend (`http://localhost:5173`). Open `http://localhost:5173`. Press `Ctrl+C` to stop.

## Environment variables

Root `.env` (see `.env.example`):

- `RPC_URL` — local Anvil RPC (`http://127.0.0.1:8545`)
- `BASE_SEPOLIA_RPC_URL` — Base Sepolia RPC
- `BASESCAN_API_KEY` — Basescan API key (for verification)
- `DEPLOYER_PRIVATE_KEY` — deployer/owner private key (testnet only)
- `AGENT_PRIVATE_KEY` — agent private key (separate from owner)
- `MERCHANT_PRIVATE_KEY` — merchant 1 private key
- `MERCHANT_2_PRIVATE_KEY` — merchant 2 private key
- `SERVER_URL` — server URL (`http://localhost:3001`)
- `USDC_ADDRESS` — USDC address (mock locally / real Base Sepolia USDC)
- `CHECKOUT_ADDRESS` — deployed Checkout address
- `SPENDING_ACCOUNT_ADDRESS` — deployed SpendingAccount address

Frontend (`frontend/.env.example`, optional):
- `VITE_API_URL` — API URL (default `http://localhost:3001`)
- `VITE_CHAIN` — `local` or `sepolia` (explorer link behavior)

Do not commit `.env` files or private keys.
