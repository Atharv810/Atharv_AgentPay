# AgentPay — Design Write-up

## 1. Overview

AgentPay is a complete HTTP 402 stablecoin payment rail for autonomous AI agents. It consists of:

1. **`Checkout.sol`** — an on-chain payment-intent registry that pulls exact-amount USDC, accounts protocol fees, and lets merchants and the protocol owner withdraw via pull.
2. **`SpendingAccount.sol`** — a smart-contract wallet funded with USDC, owned by the human, operated by a separate agent key, and constrained by an owner-set policy (per-transaction cap, 24-hour daily limit, merchant allowlist, pause, revoke).
3. **Merchant server (`server/index.ts`)** — an Express/TypeScript paywalled API. Requesting a paid item without proof returns `HTTP 402` with a freshly created on-chain intent. Retrying with `x-intent-id` verifies the intent on-chain (paid, unexpired, correct merchant/amount/reference, not already redeemed) before serving content.
4. **Agent (`agent/index.ts` + `agent/simulation.ts`)** — a TypeScript client holding its own private key, separate from the owner's. It requests the endpoint, handles the 402, simulates and pays through `SpendingAccount`, retries with proof, and logs every step with transaction hashes. It also runs as a standalone CLI.
5. **React storefront (`frontend/`)** — lists the catalog, lets a reviewer trigger purchases/scenarios, streams each step into a live activity feed, shows live contract state and balances, and provides owner controls and an event-derived payment history.

The same Solidity contracts are deployed on **Base Sepolia (chain ID 84532) with real testnet USDC**, and run locally on **Anvil (chain ID 31337) with a mock 6-decimal USDC**. The deploy script chooses the token based on `block.chainid`.

### End-to-end flow

```
Agent                Merchant Server                  Checkout / SpendingAccount
  | GET /api/buy/item        |                                  |
  |------------------------->|                                  |
  |                          | merchant createIntent(amount,    |
  |                          |   expiry, ref)  ---------------->|  IntentCreated
  |<---- HTTP 402 {intentId, amount, expiry, merchant, tx} ----|
  |                                                             |
  | [Option B] simulate eth_call + estimate gas, decode revert, |
  | check gas limit / USDC / ETH ------------------------------> | (no state change)
  | SpendingAccount.pay(intentId) -----------------------------> | reads intent from Checkout,
  |                                                             | enforces policy, approves exactly
  |                                                             | amount, Checkout pulls USDC
  |<------------------- PaymentExecuted / PaymentConfirmed -----|
  | compare receipt with simulation                             |
  | GET /api/buy/item  (x-intent-id)                          |
  |------------------------->| verify on-chain + unredeemed     |
  |<---- HTTP 200 content ---|                                  |
```

---

## 2. Smart contracts

### 2.1 `Checkout.sol`

#### Intent state machine

```
None --createIntent--> Created --pay------> Paid
                         |
                         +--cancel()----> Cancelled
```

- `None` is the default for nonexistent IDs, so ID `0` and future IDs can never be paid or cancelled.
- `Paid` and `Cancelled` are terminal.
- **Expired is derived, not stored**: an intent is expired when `status == Created && block.timestamp >= expiry`. Keeping expiry out of storage avoids a keeper/state transition and makes the boundary deterministic.
- Only the merchant recorded at creation may cancel, and only while `Created` and before expiry.

#### `createIntent(amount, expiry, ref)`

- `amount` is USDC base units (6 decimals). Rejects `0` (`ZeroAmount`) and above `MAX_AMOUNT = 1_000_000e6` (`AmountTooLarge`). This is a sanity cap on malicious maximum-amount intents, not the primary defence (see §5).
- `expiry` must satisfy `block.timestamp < expiry <= block.timestamp + MAX_LIFETIME` (`MAX_LIFETIME = 24 hours`). This bounds how long a quote can sit unpaid and prevents never-expiring intents.
- `ref` is an arbitrary `bytes32` label supplied by the merchant (e.g. `keccak256(toHex(itemId))`). The contract stores and emits it but does not interpret it; the server uses it to bind a paid intent to the exact item that was quoted.
- IDs start at 1 and increment; the new intent belongs to `msg.sender`.

#### `pay(intentId)`

- Non-payable: USDC is an ERC-20, so value moves via `safeTransferFrom`, not `msg.value`.
- Checks: exists (`IntentNotFound`), status is `Created` (`InvalidStatus`), `block.timestamp < expiry` (`IntentExpired`).
- Fee: `fee = amount * FEE_BPS / 10_000` (floor division). Merchant credit is `amount - fee`; `fee + credit == amount` always, and very small payments can round the fee down to zero. `FEE_BPS` is immutable, set in the constructor, and capped at `MAX_FEE_BPS = 500` (5%).
- Effects are written **before** the token interaction: status becomes `Paid`, `payer = msg.sender`, merchant balance and protocol fees are credited, `IntentPaid` is emitted, then `USDC.safeTransferFrom(msg.sender, address(this), amount)` is called.
- `nonReentrant` guards `pay`, `withdraw`, and `withdrawFees`. Checks-effects-interactions plus the guard protect against a malicious token callback; if `transferFrom` reverts, the entire transaction (including state and event) unwinds atomically.
- Anyone may pay an intent; in the full system that caller is the `SpendingAccount`, which becomes the recorded `payer`.

#### Withdrawals (pull, not push)

- `withdraw()` pays `msg.sender` their own `merchantBalance`. If a merchant address is blacklisted by USDC, only that merchant's withdrawal reverts; other merchants and the owner are unaffected.
- `withdrawFees()` is owner-only and pays accumulated `protocolFees` to the immutable `OWNER`.
- Both zero the balance before transferring and emit events; both revert `NothingToWithdraw` at zero.

#### Events and errors

Every state change emits an event with indexed filter fields: `IntentCreated`, `IntentPaid`, `IntentCancelled`, `MerchantWithdrawn`, `FeesWithdrawn`. Failures use distinct custom errors (`ZeroAddress`, `FeeTooHigh`, `ZeroAmount`, `AmountTooLarge`, `InvalidExpiry`, `IntentNotFound`, `InvalidStatus`, `IntentExpired`, `NotMerchant`, `NotOwner`, `NothingToWithdraw`), which makes logs and Option B revert decoding precise.

#### View helpers

- `getIntent(id)` returns the full stored struct (used by `SpendingAccount`, the server, and the frontend).
- `isPayable(id)` returns `status == Created && block.timestamp < expiry`.

---

### 2.2 `SpendingAccount.sol`

#### Roles

- `OWNER` is immutable and controls all policy and withdrawal functions.
- `agent` is mutable storage. It is the only caller allowed to invoke `pay`. `revokeAgent()` sets it to `address(0)`; no EOA can equal zero, so the account is inert until the owner calls `setAgent(newAgent)` deliberately. `setAgent` rejects zero so revocation and rotation have distinct event histories.
- Owner and agent keys are completely separate; the deploy script derives them from different environment variables.

#### Policy

- `perTxCap` — maximum amount for a single payment.
- `dailyLimit` — maximum cumulative spend in a 24-hour window.
- `isAllowed[merchant]` — default-deny merchant allowlist.
- `paused` — instant freeze; `pause()`/`unpause()` are owner-only and independent of revocation.
- Daily window: `windowStart` is `0` until the first payment; the first payment anchors a fixed 24-hour window at `block.timestamp`. Later payments inside it do not extend it. At `block.timestamp >= windowStart + WINDOW` the window has ended: `spentToday()` returns `0`, and the next payment starts a fresh window anchored at that moment. Lowering `dailyLimit` below already-spent value does not rewrite history; `remainingToday()` saturates at zero and further payments revert until rollover.
- Owner withdrawals do not consume or alter the daily spending counter; the limit constrains agent spending, not recovery of the owner's own funds.

#### `pay(intentId)` — enforcing policy on real terms

The agent supplies **only an intent ID**. `SpendingAccount` reads the intent directly from `Checkout.getIntent(intentId)` and enforces policy against the stored `merchant` and `amount`. This prevents a buggy or compromised agent from understating the amount, naming an allowlisted merchant while paying another, or otherwise tampering with terms.

Checks, in order:

1. `msg.sender == agent` (`NotAgent`) — also covers post-revocation and post-rotation.
2. not paused (`AccountPaused`).
3. intent exists (`IntentNotFound`), status is `Created` (`InvalidStatus`), not expired (`IntentExpired`) — mirroring Checkout's `[creation, expiry)` boundary.
4. merchant allowlisted (`MerchantNotAllowed`).
5. `amount <= perTxCap` (`ExceedsPerTxCap`).
6. rollover if the window ended, then `spentInWindow + amount <= dailyLimit` (`DailyLimitExceeded`).
7. USDC balance covers `amount` (`InsufficientUSDC`).

Effects happen before interactions: rollover is written, `spentInWindow += amount`, `PaymentExecuted` is emitted. Then `USDC.forceApprove(CHECKOUT, amount)` approves **exactly** this intent's amount (no standing allowance) and `CHECKOUT.pay(intentId)` pulls it. After a successful payment the allowance is zero. On any revert, the EVM reverts the spent counter and approval as well, so a failed payment never consumes budget.

`SpendingAccount` also pre-checks status/expiry so the agent receives its own precise errors and does not waste an approval; `Checkout.pay` re-enforces the same rules as the authority/backstop.

#### Views for UI/tests

- `spentToday()` returns 0 after a window ends even before storage is next updated.
- `remainingToday()` returns `dailyLimit - spent` with saturation.
- `isAllowed(merchant)` is the public mapping getter; `agent`, `perTxCap`, `dailyLimit`, `paused`, `windowStart` expose the rest.

#### Access control and events

All owner functions (`setPerTxCap`, `setDailyLimit`, `setAllowedMerchant`, `pause`, `unpause`, `revokeAgent`, `setAgent`, `withdraw`) revert `NotOwner` for everyone else. Every change emits an event: `PaymentExecuted`, `PerTxCapUpdated`, `DailyLimitUpdated`, `MerchantAllowlistUpdated`, `Paused`, `Unpaused`, `AgentRevoked`, `AgentSet`, `FundsWithdrawn`.

---

## 3. Merchant server

`server/index.ts` is an Express TypeScript service using `viem` for chain reads/writes. Merchant 1 and Merchant 2 each have their own wallet client derived from separate env keys. The server loads the root `.env`.

### Endpoints

| Endpoint | Purpose |
| --- | --- |
| `GET /api/catalog` | Public catalog of 4 items: `snippet` (2 USDC, merchant 1), `report` (15 USDC, merchant 1), `bundle` (10 USDC, merchant 1), `premium` (1 USDC, merchant 2, not allowlisted). |
| `GET /api/buy/:itemId` | Paywalled endpoint. Without `x-intent-id`, the item's merchant calls `Checkout.createIntent` with the item price, an expiry (300s normal, 5s with `?expired=true`), and `ref = keccak256(toHex(itemId))`, decodes the `IntentCreated` log, and returns **HTTP 402** with intent details plus the creation tx hash. With `x-intent-id`, it verifies and serves content. |
| `GET /api/buy/:itemId?expired=true` | Quotes a 5-second intent so the agent can demonstrate on-chain expiry. |
| `POST /api/agent/buy` | Runs `purchaseItem` synchronously and returns structured steps. |
| `GET /api/agent/buy/stream` | SSE stream of each activity step for the live feed, followed by `done`/`fail`. |
| `GET /api/demo/double-redeem` | Re-presents the last redeemed intent to `/api/buy/snippet` to prove the server refuses a second delivery. |
| `GET /api/state` | Aggregated on-chain state: policy, allowlist, USDC balances (owner, agent EOA, both merchants, Checkout, SpendingAccount), agent ETH, chain time, and the latest 20 intents with derived status (`created`, `expired`, `paid`, `redeemed`, `cancelled`). |
| `GET /api/history` | Reads `PaymentExecuted` logs from SpendingAccount from block 0 to latest for the Owner Panel history. |
| `POST /api/owner/revoke` / `restore-agent` / `pause` / `unpause` / `allowlist` | Owner wallet transactions for UI controls. |
| `POST /api/demo/reset` | On Anvil: reverts to the server's startup snapshot (restores balances, spent window, intents, allowlist) then takes a fresh snapshot. On Base Sepolia (a real chain cannot rewind): restores policy/agent/allowlist via owner transactions. Clears the redeemed-intent cache in both cases. |

### Verification checks on redemption

When proof `x-intent-id` is supplied, the server:

1. Parses the ID as a `bigint` (rejecting malformed input).
2. Rejects already-redeemed IDs from an in-memory `Set` keyed by canonical decimal string. The check-and-reserve is synchronous before any `await`, so two concurrent requests cannot both pass.
3. Reads the intent on-chain and the latest block timestamp.
4. Requires `status == 2` (Paid), `block.timestamp < expiry`, matching merchant, matching amount, and matching `ref`.
5. Marks the ID redeemed and serves the content (releasing the reservation if any check fails).

This prevents unauthenticated access, paying the wrong merchant/amount, using an intent issued for a different item, replay after expiry, and double redemption. Because the reservation is added before asynchronous verification and released on rejection, an attacker cannot race two parallel requests for the same intent.

### Catalog and demo mapping

- `snippet` (2 USDC, allowlisted) → successful purchase.
- `report` (15 USDC > 10 USDC cap, allowlisted) → per-transaction cap rejection.
- `bundle` (10 USDC, allowlisted, exactly at cap) → three purchases (`30 > 25` daily limit) demonstrate daily-limit rejection on the third.
- `premium` (1 USDC, merchant 2 not allowlisted) → allowlist rejection.

---

## 4. Agent (TypeScript)

The agent holds its own `AGENT_PRIVATE_KEY`, distinct from owner and merchant keys. `purchaseItem(itemId, forceExpired, onStep)` is exported so the server can invoke it (including over SSE) and can also run as a CLI (`npm run buy -- snippet [expired]`), returning exit code 1 on failure with a clear message.

Steps logged with timestamps and transaction hashes:

1. `START` — agent address and target item.
2. `402_RECEIVED` — intent ID, amount, merchant, and the `createIntent` tx hash.
3. `WAIT_EXPIRY` (expired demo only) — waits 6 seconds for a 5-second intent to expire.
4. `PREFLIGHT_CHECK` — reads agent ETH and SpendingAccount USDC.
5. `SIMULATION` — Option B `eth_call` + gas estimation against `SpendingAccount.pay`.
6. `SIMULATION_REJECTED` — decoded reason, nothing sent.
7. `PAYMENT_TX` / `PAYMENT_CONFIRMED` — sends through `SpendingAccount.pay` and waits for receipt.
8. `RECEIPT_MATCH` / `RECEIPT_MISMATCH` — compares simulated result to actual receipt and on-chain intent status.
9. `VERIFY_REQUEST` → `CONTENT_DELIVERED` or `VERIFY_FAILED` — retries with `x-intent-id` and handles the response.

Budget guard: before paying, the agent checks its ETH balance for gas and the SpendingAccount's USDC balance for the payment; if it cannot cover them it aborts with a clear message instead of sending. For the CLI, this also sets a non-zero exit code.

---

## 5. Level 3 — Option B: Simulate Before Paying

Implemented in `agent/simulation.ts` and wired into `purchaseItem`.

### Pipeline

1. **eth_call simulation** — `publicClient.simulateContract({ functionName: "pay", args: [intentId], account: agent })`. This runs the contract's real checks (agent role, pause state, intent status/expiry, allowlist, cap, daily limit, balance, Checkout's own checks) without state change. The agent does not duplicate policy guesses; the contract answers.
2. **Gas estimation** — `estimateContractGas` for the same call.
3. **Decode failures** — raw revert data is decoded into:
   - known custom errors (`IntentExpired`, `InvalidStatus`, `IntentNotFound`, `MerchantNotAllowed`, `ExceedsPerTxCap`, `DailyLimitExceeded`, `InsufficientUSDC`, `NotAgent`, `AccountPaused`, ERC-20 errors, etc.) with readable messages (USDC amounts formatted with 6 decimals),
   - `Error(string)` revert reasons,
   - `Panic(uint256)` codes (`0x11` overflow, `0x12` divide-by-zero, `0x32` out-of-bounds, etc.),
   - unknown selectors with the raw prefix.
   `decodeViemError` walks nested `cause` chains and viem's pre-decoded `{ errorName, args }` shape.
4. **Pre-send aborts** — abort before broadcasting if:
   - simulation or estimation reverts (decoded reason),
   - `gasEstimate > AGENT_MAX_GAS_LIMIT` (default 500,000, configurable via env),
   - SpendingAccount USDC balance `< amount`,
   - agent ETH balance `< gasEstimate * gasPrice`.
5. **Send only if clean** — `payWithSimulation` invokes the `writeContract` callback only when `simulation.ok`; tests assert the send callback is never called for every abort case.
6. **Post-send receipt comparison** — after mining, `compareReceipt` checks:
   - receipt status is `success`,
   - `receipt.gasUsed <= simulated gasEstimate`,
   - Checkout intent status after the tx is `Paid (2)`.
   Any mismatch is logged as `RECEIPT_MISMATCH` with the specific reasons; a reverted receipt or wrong intent status fails the purchase.
7. **Activity feed integration** — `SIMULATION` (success/failure with gas estimate, limit, gas cost, USDC balance), `SIMULATION_REJECTED`, `RECEIPT_MATCH`, and `RECEIPT_MISMATCH` are streamed over SSE and rendered in the React feed.

### Why a transaction can still fail on-chain after passing simulation

Simulation runs against the state of one block, but the transaction is mined in a later block. State can change in between:

- **Owner revokes or pauses** the agent (or rotates its key) between simulation and inclusion → `NotAgent` / `AccountPaused`.
- **Intent is paid by someone else** or the merchant cancels it → `InvalidStatus`.
- **Intent expires** because block time advances past `expiry` while the tx is pending (especially with short demo expiries) → `IntentExpired`.
- **Owner withdraws USDC** from SpendingAccount, lowering the balance below the payment → `InsufficientUSDC`/ERC-20 failure.
- **Owner lowers the cap or daily limit**, or another payment consumes the remaining daily budget first → `ExceedsPerTxCap` / `DailyLimitExceeded`.
- **USDC blacklists** the SpendingAccount (or Checkout/merchant) → transfer reverts.
- **Gas/price changes**: the tx may be underpriced or out of gas if network conditions move, even though the call succeeded in simulation.
- **Nonce/competition**: a competing tx from the same agent key can change ordering or invalidate assumptions.

This is why the contract remains the source of truth, the receipt is compared, and the agent logs mismatches.

### Option B tests (`agent/tests/simulation.test.ts`)

Written with Node's test runner via `tsx` (`cd agent && npm test`). They use the real decoder and real `payWithSimulation` control flow with a fake RPC client returning the exact revert data each contract failure produces:

- all custom errors decode to names and readable messages,
- revert strings and panic codes decode,
- nested viem error wrappers decode,
- `payWithSimulation` **aborts with zero send calls** for: expired intent, over per-tx cap, non-allowlisted merchant, revoked agent, insufficient USDC, gas-limit abort, insufficient ETH for gas,
- successful simulation sends exactly once,
- `compareReceipt` matches on agreement and reports mismatches for reverted receipt, gas overrun, or wrong intent status.

---

## 6. Local market (React frontend)

- **Storefront (`Storefront.tsx`)**: lists catalog items and prices in 6-decimal USDC, shows each item's merchant and allowlist status from live state, and provides a "Buy with agent" button.
- **Live Activity Feed (`ActivityFeed.tsx` + `useAgentRun.ts`)**: consumes the SSE stream and renders each step immediately with status coloring, timestamps, and transaction hash links. `EventSource` is explicitly closed on every terminal event/error to prevent automatic reconnection from re-triggering a purchase.
- **Contract State Panel (`StatePanel.tsx`)**: shows policy (cap, daily limit, paused, spent today vs limit with a progress bar), USDC balances for owner, agent, both merchants, Checkout, SpendingAccount, agent ETH gas, and the latest intents with live derived status (`created`, `paid`, `redeemed`, `expired`, `cancelled`).
- **Owner Panel (`OwnerPanel.tsx`)**: account balance, current limits, agent status, pause/unpause, revoke/restore, merchant allowlist toggles, and payment history built from `PaymentExecuted` events.
- **Reviewer Controls (`ScenarioBar.tsx`)**: buttons for successful purchase, over cap, over daily limit (3 × 10 USDC), non-allowlisted merchant, revoke, expired intent, double redeem, and Reset. Buttons lock while a job runs because there is one agent wallet.
- **Explorer links (`TxLink.tsx`)**: when `VITE_CHAIN=sepolia`, every transaction hash links to `sepolia.basescan.org`; locally the hash is displayed as a code chip since Anvil has no explorer.
- **Local run**: `./run-local.sh` starts Anvil with `--block-time 1` (so block timestamps track real time for expiry demos), deploys mock USDC + contracts, extracts addresses from the Foundry broadcast JSON via Python, and starts the server and Vite frontend. The server takes an Anvil snapshot at startup; Reset reverts to it and takes a new snapshot. All accounts are pre-funded local Anvil accounts, so no wallet setup is required. No hardcoded secrets are committed; `.env` is gitignored and `.env.example` contains only public Anvil test keys.

---

## 7. Edge cases handled

### Exact expiry boundary

`pay` and `cancel` require `block.timestamp < expiry`; at `block.timestamp == expiry` the intent is already expired and reverts `IntentExpired`. `createIntent` requires `expiry > block.timestamp` and `expiry <= block.timestamp + 24h`. The valid window is therefore `[creation, expiry)`. `SpendingAccount` uses the identical `block.timestamp >= expiry` check and `isPayable` matches. Tests cover `expiry - 1`, exactly `expiry`, and `expiry + 1` for both pay and cancel, plus `isPayable` at those points.

### Malicious merchant / maximum-amount intents

Defence in depth:

1. `Checkout.MAX_AMOUNT` bounds created amounts at `1_000_000e6`.
2. `MAX_LIFETIME` bounds how long an intent can remain payable.
3. Merchant allowlist (default-deny) means unknown merchants can never be paid through the account.
4. Per-transaction cap rejects any over-cap intent outright (no partial payment).
5. Daily limit caps aggregate loss per window even from repeated in-cap intents.
6. Expiry limits the window to pay a stale or malicious intent.
7. The agent compares the 402 quote with its own item expectation via `ref`/amount on the server side, and the contract is always authoritative.
8. Owner pause/revoke/withdraw are incident-response levers.

Residual risk: a compromised allowlisted merchant can charge up to the per-tx cap repeatedly up to the daily limit. That is bounded and tunable by the owner.

### Owner revocation during an in-flight payment

Ethereum transactions are atomic and totally ordered; there is no mid-transaction interleaving of a separate revoke transaction. If the revoke is mined first, `agent == address(0)` and the payment reverts `NotAgent` with no funds moved. If the payment is mined first, it completes legitimately and the revoke applies from the next transaction. Revocation is never retroactive. A token callback cannot call `revokeAgent` because it is owner-only. Tests cover both orderings conceptually by executing pay then revoke and revoke then pay.

### USDC 6 decimals and blacklisted addresses

All amounts are in base units (`1e6 = 1 USDC`), formatted with 6 decimals in the UI/agent. Fee math uses integer floor division so `fee + merchantCredit == amount`. There is no floating point anywhere on-chain or in the UI formatting.

USDC can blacklist addresses, reverting transfers. Because Checkout uses **pull** withdrawals, a blacklisted merchant's `withdraw()` reverts and rolls back atomically (their credit is not lost), while other merchants and the fee owner still withdraw normally. A blacklisted payer's `pay` reverts cleanly. `tests/Safety.t.sol` and `tests/mocks/BlacklistUSDC.sol` prove this isolation.

### Reentrancy

`pay`, `withdraw`, and `withdrawFees` are `nonReentrant`; state effects precede token calls; all token interactions use `SafeERC20`. `tests/mocks/ReentrantUSDC.sol` makes the malicious token contract itself the payer and re-enters `pay` during `transferFrom`; the inner call hits `ReentrancyGuardReentrantCall`, the outer call succeeds once, and only one intent is paid.

### Fee rounding

`fee = amount * feeBps / 10_000` rounds down; tests assert exact fees for tiny amounts (`1`, `999`, `1_000_001`) and fuzz over amount and feeBps, asserting `fee <= amount` and `fee + credit == amount`. Zero feeBps and the 500 bps cap boundary are tested.

### Double redemption

The server's synchronous Set reservation blocks a second redemption of the same intent, including concurrent requests, and /api/demo/double-redeem demonstrates it. The frontend shows `paid` vs `redeemed` derived from this state.

### Owner key immutability

`OWNER` is immutable in both contracts (same for Checkout's `OWNER`). This simplifies access control and avoids ownership-takeover bugs, at the cost of no key rotation. For a production system, `Ownable2Step` or a multisig/timelock would be the next step.

### Server-side redeemed set limitations

The redeemed-intent set is in memory. It is cleared on server restart and reset. On-chain `Checkout` has no `redeemed` status because redemption is an off-chain content-delivery action; a production deployment with multiple server instances would need a shared persistent store (Redis/DB) or an on-chain redemption marker to enforce global single-use. This is documented as a known trade-off.

### Local reset vs real chain

On Anvil, Reset reverts to the startup snapshot, restoring full chain state. On Base Sepolia a real chain cannot rewind, so Reset only restores owner policy/agent/allowlist and clears the server's redeemed cache; existing intents and balances remain as historical chain state.

---

## 8. Threat model

| Actor / threat | Mitigation |
| --- | --- |
| Compromised agent key | Cannot exceed per-tx cap or daily limit, cannot pay non-allowlisted merchants, cannot withdraw owner funds, can be paused/revoked by owner; only `pay(intentId)` is callable. |
| Malicious merchant | Cannot create zero-amount intents; max lifetime 24h; max amount sanity cap; allowlist blocks unlisted merchants; over-cap intents rejected; cannot cancel paid intents; cannot withdraw another merchant's balance. |
| Agent lies about amount/merchant | `SpendingAccount.pay` takes only `intentId` and reads amount/merchant from `Checkout`, so policy binds to the real on-chain intent. |
| Replay of a paid intent | On-chain `pay` is once-only (`InvalidStatus`); off-chain reward is once-only via server redeemed set; `ref` binds intent to item; verification checks merchant, amount, ref, expiry, paid status. |
| Double-spend race on redemption | Synchronous in-memory reservation before `await` checks; released if verification fails. |
| Malicious token / reentrancy | `ReentrancyGuard` + checks-effects-interactions + `SafeERC20`; tested with `ReentrantUSDC`. |
| Blacklisted address blocking others | Pull withdrawals isolate failures; tested with `BlacklistUSDC`. |
| Stolen owner/deployer key | Out of scope for a single-key contract; immutable owner means key compromise is catastrophic for policy and fees. Recommend multisig/timelock in production. |
| Malicious server (holds merchant/owner keys locally) | In production the server should not hold owner keys; here owner endpoints are demo convenience with local Anvil accounts. On testnet keys are throwaway. |
| Expired intent use | Enforced in Checkout, SpendingAccount, and server verification. |
| Server replay across restarts / multiple instances | Known limitation of the in-memory Set; production needs durable shared storage or on-chain redemption state. |
| Front-running / state change between simulation and inclusion | Contracts remain authoritative; agent compares receipt and logs mismatch; failed tx costs gas only. |
| Hardcoded secrets | `.env` gitignored; `.env.example` only public Anvil keys; agent key separate from owner/merchant keys. |

---

## 9. Tests

Foundry (`forge test`): **74 passing tests**.

- **`Checkout.t.sol` (56 tests)** — intent field storage and ID increment, `IntentCreated` event, create reverts (`ZeroAmount`, `AmountTooLarge`, expiry now/past/beyond max), max amount/max lifetime boundary, constructor immutables/zero address/fee cap boundary, multiple intents no overwrite, fuzz createIntent, pay happy path and event, expiry boundaries (`expiry-1`, exact, `expiry+1`), double pay, cancelled intent pay, nonexistent IDs, insufficient allowance/balance rollback, fee rounding (`1`, `999`, `1_000_001`), zero-fee Bps, fuzz fee split, cancel happy path/event/before-expiry and reverts (non-merchant, nonexistent, already cancelled, paid, exact/after expiry), check ordering, withdraw happy path/event/nothing-to-withdraw/independence/accumulation/second-withdraw revert, withdrawFees happy path/event/non-owner/nothing/second/accumulation, fee+merchant independence, fuzz withdraw-all, view helpers (`getIntent`, `isPayable` at boundaries and after paid/cancelled).
- **`SpendingAccount.t.sol` (16 tests)** — constructor state and revert matrix (zero addresses, token mismatch), pay happy path integration with Checkout and zero leftover allowance, agent role lifecycle (non-agent/owner rejected, revoke, re-authorise, `setAgent(0)` rejected), pause blocks/unpause restores/independent of revoke, missing/paid intent reverts, expiry boundary, allowlist enforcement/toggle/zero address, per-tx cap boundary and cap update, daily limit accumulation/rollover at exact `windowStart + 24h`/views, lowering limit below spent saturation, insufficient USDC, owner withdraw while paused/revoked and not affecting spend, withdraw reverts, all owner functions reject non-owner, fuzz test that paid amounts never exceed cap and cumulative spend never exceeds daily limit.
- **`Safety.t.sol` (2 tests)** — blacklisted merchant withdraw isolation and other merchants/owner unaffected; reentrant token during `pay` blocked by `ReentrancyGuard` while outer pay succeeds once.
- **`tests/mocks/`** — `BlacklistUSDC` (reverts transfers involving blocked addresses, mints exempt) and `ReentrantUSDC` (armed callback on Checkout-involving transfers, records return data).

Agent / Level 3 (`cd agent && npm test`): **14 passing tests** in `agent/tests/simulation.test.ts` covering revert decoding (custom errors, revert strings, panic codes, nested cause chains), every pre-send abort path (expired intent, over cap, non-allowlisted merchant, revoked agent, insufficient USDC, gas-limit abort, insufficient ETH) asserting the send callback is never invoked, successful simulation sends once, custom gas limit, and receipt comparison (match plus mismatch cases).

Frontend/type checks: `frontend` `tsc -b` and `server` `tsc --noEmit` pass.

---

## 10. Deployment

`script/Deploy.s.sol` reads `DEPLOYER_PRIVATE_KEY`, `AGENT_PRIVATE_KEY`, and `MERCHANT_PRIVATE_KEY`, derives owner/agent/merchant addresses, and broadcasts with the deployer key:

- On chain ID `31337` (Anvil): deploys `MockUSDC` (6 decimals), mints 500 mUSDC to owner and 100 mUSDC to SpendingAccount.
- Otherwise (Base Sepolia `84532`): uses the official Base Sepolia USDC `0x036CbD53842c5426634e7929541eC2318f3dCF7e` with real testnet USDC; no minting is performed.
- Deploys `Checkout(usdc, owner, 250)` — 2.5% protocol fee.
- Deploys `SpendingAccount(usdc, checkout, owner, agent, 10e6, 25e6)` — 10 USDC per-tx cap, 25 USDC daily limit.
- Allowlists merchant 1; merchant 2 remains un-allowlisted for the failure demo.

Base Sepolia deployment (recorded in `broadcast/Deploy.s.sol/84532/` and README):

- Checkout: `0x890192f827e8FdC53Ae5ffbA7d0a2d5fc7b42fed`
- SpendingAccount: `0x9Cca438ace838342a27f75464011550B7F527fA3`
- Owner: `0x7c3991275537D59f45Ffb78Dc7622ed0CDA378cE`
- Agent: `0x26B661B58465AcF72EB2aD1AE17e3851a02d023A`
- Merchant 1: `0x263349A3e75aEDdC1CdBB67ad6F3aD9F9C03Fd3C`
- Merchant 2: `0x728c6af782DF85C4ae1b6330d69f2417fA68Cc3E`
- USDC: `0x036CbD53842c5426634e7929541eC2318f3dCF7e`

---

## 11. Design trade-offs and limitations

- **Expiry is an absolute timestamp, not a duration.** The task specifies `createIntent(amount, expiry, reference)`; the server converts its desired lifetime into an absolute expiry. This keeps the contract simple and avoids trusting block times for duration semantics.
- **Fee is deducted from the merchant's credit** (`amount - fee`) inside Checkout; the payer always pays the exact intent amount, and policy budgets count what leaves the SpendingAccount (the gross amount), not the merchant's net.
- **`SpendingAccount` duplicates intent status/expiry checks** for clearer errors and to avoid approving a doomed payment; Checkout remains the backstop.
- **Exact per-payment approval** (`forceApprove` inside `pay`) removes standing allowance risk at the cost of one extra internal call per payment.
- **No deposit function** in SpendingAccount; USDC is held directly by the contract and funded by transfer/mint. Balance is `balanceOf(this)`; there is no internal ledger.
- **Immutable owners** in both contracts; acceptable for this scope, upgrade path is two-step ownership/multisig.
- **Server holds merchant and owner keys** for the local demo (Anvil accounts) and owner controls; in production the merchant keys belong to merchants and owner actions should be signed by the owner's wallet, not the server.
- **In-memory redeemed set** is not durable across restarts or multiple server instances.
- **No explorer locally**; explorer links appear when `VITE_CHAIN=sepolia`.
- **Agent runs inside server for the local market** (server imports `purchaseItem`), satisfying the single-command requirement; it also runs standalone via CLI. On Base Sepolia the same agent logic can be run as a separate process with its own key and env.
- **Fixed preflight ETH threshold** (`0.0001 ETH`) is a simple liveness guard on top of the precise Option B gas-cost comparison.

---

## 12. What I would build next

1. **Durable / on-chain redemption registry** (or signed single-use receipt with server-side persistent store) so replay protection survives restarts and horizontal scaling.
2. **Option A: EIP-712 gasless signed orders** with a relayer, sequential nonces, deadline checks, replay/tamper tests — useful for agents with no ETH and a complement to Option B simulation.
3. **Portal / relayer subscription** for merchant intents so agents can pay without creating a transaction per quote; batching or session-based intents to reduce gas.
4. **Owner key hardening**: `Ownable2Step` or multisig + timelock for policy changes, plus a guardian role for emergency pause.
5. **Allowance/approval hygiene upgrade**: `SpendingAccount` could call `Checkout.pay` through a pull-free internal path or Checkout could expose a `payFor` callback, removing the approve step; current exact approve is already safe.
6. **Richer merchant server**: persist catalog/orders, webhook notifications, idempotency keys, rate limiting, authenticated refunds/cancellations, and a persistent nonce/redemption store.
7. **Agent UX**: richer LLM-driven planning, configurable max price and item policy, retry/backoff on RPC failures, structured JSON logs, and Prometheus metrics.
8. **More fuzzing/invariants**: stateful invariant tests on SpendingAccount (sum of spent/withdrawals vs USDC balance), fee invariant across random sequences, and fork tests against real Base Sepolia USDC.
9. **Production frontend**: wallet connection for the owner (e.g. wagmi/RainbowKit) instead of server-held owner actions, better transaction pending states, and explorer support for local via an optional local explorer (Blockscout).
