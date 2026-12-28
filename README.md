# AgentPay

AgentPay is a stablecoin payment rail for AI agents: a paywalled merchant API (HTTP 402), an on-chain `Checkout` contract, and a spending-limited `SpendingAccount` wallet that an agent controls but cannot abuse.

Built with **Solidity + Foundry** (contracts/tests/scripts), **TypeScript (Node.js)** (merchant server + agent), and **React + Vite** (storefront). The same contracts are intended to run on **Base Sepolia with real testnet USDC**; the local market runs on **Anvil** with a mock 6-decimal USDC.

## What it does

- Agent requests a paid endpoint and receives `HTTP 402 Payment Required` with intent details.
- Agent pays through `SpendingAccount`, which enforces owner policy (per-tx cap, daily limit, merchant allowlist, pause/revoke) by reading the intent on-chain from `Checkout`.
- `Checkout` escrows/settles the USDC payment (pull-based, exact amount, single pay, expiry-checked) and records merchant balance.
- Agent retries with proof (`x-intent-id`); server verifies on-chain (paid, unexpired, not redeemed, merchant/amount/ref match) and serves the content.

## Deployed contracts (Base Sepolia)

> Fill these in after Base Sepolia deployment + verification.

- Network: Base Sepolia (`chainId: 84532`)
- USDC (real testnet): `0x036CbD53842c5426634e7929541eC2318f3dCF7e`
- Checkout: `TBD`
- SpendingAccount: `TBD`
- Deployer/Owner: `TBD`
- Agent: `TBD`
- Merchant 1 (allowlisted): `TBD`
- Merchant 2 (not allowlisted): `TBD`
- Basescan links:
  - Checkout: `TBD`
  - SpendingAccount: `TBD`

## Project structure

- `contracts/` — Solidity contracts (`Checkout.sol`, `SpendingAccount.sol`, local `MockUSDC.sol`)
- `tests/` — Foundry tests
- `script/` — Foundry deploy script (`Deploy.s.sol`)
- `server/` — merchant server (HTTP 402 + on-chain verification + demo control endpoints)
- `agent/` — paying agent (handles 402, budget/gas checks, policy simulation, pays, retries)
- `frontend/` — React storefront (catalog, live activity feed, state panel, demo controls, owner panel)
- `design/` — contract design notes

## Prerequisites

- [Foundry](https://book.getfoundry.sh/getting-started/installation) (`forge`, `anvil`, `cast`)
- Node.js + npm
- Python 3 (used by the local runner to read deployed addresses from the broadcast file)

## Setup

1. Install JS dependencies (the local runner also does this if missing):
   ```bash
   cd server && npm install
   cd ../agent && npm install
   cd ../frontend && npm install
   cd ..
   ```

2. Create your local env file:
   ```bash
   cp .env.example .env
   ```
   The default `.env.example` uses **public Anvil local-only keys** (no real funds) so the local demo works with no wallet setup. For Base Sepolia, replace them with your own throwaway testnet keys.

## Run the local market (single command)

```bash
./run-local.sh
```

This command:
- starts Anvil on `http://127.0.0.1:8545` (`--block-time 1`)
- deploys `MockUSDC`, `Checkout`, and `SpendingAccount` locally
- starts the merchant server on `http://localhost:3001`
- starts the React storefront on `http://localhost:5173`

Open `http://localhost:5173` to use the market. The UI triggers the agent (no wallet setup, pre-funded local accounts). Press `Ctrl+C` to stop.

Logs are written to `/tmp/opencode/anvil.log`, `/tmp/opencode/deploy.log`, `/tmp/opencode/server.log`, and `/tmp/opencode/frontend.log`.

## Environment variables / configuration

Root `.env` (see `.env.example`):

- `RPC_URL` — local RPC (default `http://127.0.0.1:8545`)
- `BASE_SEPOLIA_RPC_URL` — Base Sepolia RPC
- `BASESCAN_API_KEY` — for contract verification
- `DEPLOYER_PRIVATE_KEY` — deployer/owner key (throwaway testnet key only)
- `AGENT_PRIVATE_KEY` — agent key (separate from owner)
- `MERCHANT_PRIVATE_KEY` — merchant 1 key
- `MERCHANT_2_PRIVATE_KEY` — merchant 2 key
- `SERVER_URL` — server URL (default `http://localhost:3001`)
- `USDC_ADDRESS`, `CHECKOUT_ADDRESS`, `SPENDING_ACCOUNT_ADDRESS` — contract addresses (filled after deployment)

Frontend (`frontend/.env.example`, optional for local defaults):
- `VITE_API_URL` — API base URL (default `http://localhost:3001`)
- `VITE_CHAIN` — `local` or `sepolia` (controls explorer tx links)

Never commit `.env` files or real private keys.

## Run tests

```bash
forge test
```

## Base Sepolia deployment (real testnet USDC)

The deploy script uses the official Base Sepolia USDC (`0x036CbD53842c5426634e7929541eC2318f3dCF7e`) when not on Anvil. It does **not** mint USDC on Base Sepolia.

1. Set `BASE_SEPOLIA_RPC_URL`, `BASESCAN_API_KEY`, and throwaway testnet keys in `.env`.
2. Fund the deployer with Base Sepolia ETH (gas) and fund the deployed `SpendingAccount` with testnet USDC.
3. Deploy (and verify):
   ```bash
   set -a && source .env && set +a
   forge script script/Deploy.s.sol:Deploy --rpc-url "$BASE_SEPOLIA_RPC_URL" --broadcast --verify
   ```
4. Copy deployed addresses from the console/broadcast output into `.env` and the README “Deployed contracts” section.
5. If verification didn’t complete automatically, verify manually with `forge verify-contract` (see Foundry docs) using the same compiler settings and constructor args.

## Notes

- The local demo uses a mock 6-decimal USDC; Base Sepolia uses real testnet USDC.
- The agent holds its own private key, separate from the owner.
- The server creates intents on behalf of merchants and exposes demo/reset endpoints for the local market.
- For the submission, also include the demo video and a short `WRITEUP.md` (design decisions, edge cases, threat model, what to build next).
