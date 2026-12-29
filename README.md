# AgentPay

AgentPay is a stablecoin payment rail for AI agents: a paywalled merchant API (HTTP 402), an on-chain `Checkout` contract, and a spending-limited `SpendingAccount` wallet that an agent controls but cannot abuse.

- **Level 1 — Checkout:** intent state machine, exact-match USDC pull payments, pull-based merchant/platform withdrawals, protocol fee in bps (capped at 5%), cancellation, `ReentrancyGuard`, `SafeERC20`, events on every state change, and a full Foundry suite.
- **Level 2 — SpendingAccount + 402 API + agent + local market:** owner-set per-tx cap, anchored 24-hour daily limit, merchant allowlist, pause/revoke, a TypeScript merchant server with real HTTP 402 flow, a TypeScript agent holding its own key, a React storefront with live SSE activity feed, contract state panel, owner panel, reviewer scenarios, and reset.
- **Level 3 — Option B: Simulate Before Paying:** every agent payment is simulated (`eth_call` via `simulateContract` + `estimateContractGas`) against `SpendingAccount` before sending. Failures are decoded (custom errors, revert strings, panic codes) and abort the payment. Gas-limit and USDC/ETH balance checks abort before broadcasting. After mining, the actual receipt is compared with the simulation. The simulation result is shown in the live activity feed, and the abort paths are covered by tests in `agent/tests/simulation.test.ts`.

A detailed design/edge-case/threat-model write-up is in [WRITEUP.md](./WRITEUP.md).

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

## Repository layout

- `contracts/` — `Checkout.sol`, `SpendingAccount.sol`, `MockUSDC.sol`
- `tests/` — Foundry tests (`Checkout.t.sol`, `SpendingAccount.t.sol`, `Safety.t.sol`, `tests/mocks/`)
- `script/Deploy.s.sol` — unified deploy script (mock USDC on Anvil 31337, real USDC on Base Sepolia 84532)
- `server/index.ts` — Express merchant server + paywalled API + catalog + SSE stream + owner/reset endpoints
- `agent/index.ts` — autonomous agent purchase loop (`purchaseItem`) used by the server and runnable as a CLI
- `agent/simulation.ts` — Level 3 Option B simulation, revert decoding, and receipt comparison
- `agent/tests/simulation.test.ts` — Option B tests (Node test runner via tsx)
- `frontend/` — React/Vite storefront, live activity feed, contract state panel, owner panel
- `run-local.sh` — single command that starts Anvil, deploys, and runs server + frontend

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
   `.env.example` includes public Anvil-only test keys for the local demo. For Base Sepolia, replace with your own throwaway testnet keys and RPC/API values. The agent has its own `AGENT_PRIVATE_KEY`, separate from the owner/deployer key.

## Run the local market (single command)

```bash
./run-local.sh
```

This starts Anvil (`--block-time 1` so expiry windows advance in real time), deploys the local mock USDC + contracts, and starts the merchant server (`http://localhost:3001`) and frontend (`http://localhost:5173`). For the local chain the script always uses the public Anvil dev accounts (the only accounts a fresh Anvil pre-funds), even if `.env` holds Base Sepolia keys; it always targets `RPC_URL=http://127.0.0.1:8545`. The agent runs as a library imported by the server (and can also be run standalone with `cd agent && npm run buy -- snippet`). Open `http://localhost:5173`. Press `Ctrl+C` to stop.

Demo video note: the recorded walkthrough covers the local market's required Level 1–2 purchase and failure scenarios. The Level 3 Option B simulation steps (`SIMULATION`, `SIMULATION_REJECTED`, `RECEIPT_MATCH`), the extra daily-limit button, and the simulation tests were added afterwards; the same walkthrough can be re-run with `./run-local.sh`.

Reviewer controls on the page:

1. Successful purchase (allowlisted merchant, 2 USDC snippet)
2a. Over the per-tx cap (15 USDC report vs 10 USDC cap)
2b. Over the daily limit (three 10 USDC bundles: 20 succeeds, third rejected)
3. Merchant not allowlisted (1 USDC premium item from merchant 2)
4. Owner revokes the agent, next purchase fails (`NotAgent`)
5a. Expired intent (5s intent, agent waits 6s)
5b. Redeem the same paid intent twice (run 1 first)
- Reset restores the clean local snapshot (balances, spent window, intents, allowlist) and clears the server's redeemed-intent cache.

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
- `AGENT_MAX_GAS_LIMIT` — Option B simulation gas ceiling (default `500000`)

Frontend (`frontend/.env.local` or `.env.example`, optional):
- `VITE_API_URL` — API URL (default `http://localhost:3001`)
- `VITE_CHAIN` — `local` or `sepolia` (explorer link behavior)

Do not commit `.env` files or private keys.

## Tests

```bash
forge test          # contracts: Checkout, SpendingAccount, Safety (blacklist + reentrancy)
cd agent && npm test  # Level 3 Option B simulation/decoder/receipt tests
```
