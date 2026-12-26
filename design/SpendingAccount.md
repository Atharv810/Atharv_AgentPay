# SpendingAccount Design

## 0. What the task requires (checklist, from the PDF)
- Holds USDC; tracks an owner address and an agent key.
- Owner-set policy: per-transaction cap, daily limit (fixed 24-hour window), merchant allowlist, instant pause and revoke.
- Agent calls `pay(intentId)`. The contract reads the intent directly from Checkout and enforces the
  policy against the real amount and merchant, never values supplied by the agent.
- Edge cases graded: owner revokes while a payment is in flight; malicious merchant with a
  max-amount intent; the exact expiry boundary (Checkout's job, but SpendingAccount must not break it).
- Level 3 choice (A or B) and what it changes here: **undecided, does not change the core design.**
  Both options reuse the same internal payment path: Option A adds `executeOrder(order, signature)`
  (signature check, then the same policy + pay logic); Option B changes only the off-chain agent,
  not this contract. So `pay`'s logic will live in an internal `_executePay(intentId)` that both
  `pay` (agent-direct) and a future `executeOrder` (relayer) call. Deciding A vs B later adds a
  wrapper, not a rewrite.* Note:- pay logic is inline here, and not in _executePay(intentId) *

## 1. Data

**Immutables / constants:**
- `USDC`: `IERC20 public immutable`, the token this account holds and spends.
- `CHECKOUT`: `Checkout public immutable`, the one Checkout it may pay through.
- `WINDOW = 24 hours` (constant): length of the fixed daily-limit window.
- Why immutable: the token and Checkout addresses are fixed at deployment and can never be
  swapped afterwards — a compromised or mistaken owner cannot point the account at a fake
  Checkout that lies about amounts/merchants, and immutable reads cost no storage. Trade-off:
  deploying against the wrong Checkout means redeploying the account and moving funds.
- What is an interface? `IERC20` is an OpenZeppelin type describing only the *functions*
  (balanceOf, transfer, approve, ...) without implementation; typing a variable as `IERC20`
  lets Solidity type-check `USDC.transfer(...)` calls against that ABI. `Checkout` (the
  concrete contract type) plays the same role here: `CHECKOUT.getIntent(id)` is checked
  against Checkout's real ABI, including its `Intent` struct. Using the concrete type costs
  nothing extra and avoids duplicating Checkout's struct in a separate interface file.

**Roles:**
- `OWNER`: immutable, set in constructor. Ownership cannot move (same trade-off as Checkout:
  a lost owner key strands policy control and funds; accepted for simplicity and consistency).
- `agent`: mutable storage, set in constructor, changed only by `setAgent`/`revokeAgent`.
  After a revoke, `agent == address(0)` — no address can ever call `pay` (msg.sender is never
  address(0)), so the account is inert until the owner deliberately calls `setAgent` again.

**Policy (set by the owner):**
- `perTxCap: uint256` — max USDC for a single payment. Constructor-set, owner-adjustable.
- `dailyLimit: uint256` — max USDC across one window. Constructor-set, owner-adjustable.
- `isAllowed: mapping(address => bool) public` — merchant allowlist. Public mapping, so its
  auto-generated getter `isAllowed(merchant)` *is* the view helper; no separate function needed.
  Default is `false` for every address (default-deny): a merchant can never be paid until the
  owner explicitly allows them.
- `paused: bool` — when true, `pay` reverts immediately (see pause vs revoke, decision 3).

**Daily window state:**
- `windowStart: uint256` — timestamp the current window began; `0` until the first payment.
- `spentInWindow: uint256` — USDC spent by the agent in the current window (raw storage;
  the view helper `spentToday()` derives the live value, see §3).
- Window definition (one sentence, stuck to): **the window is a fixed 24-hour interval anchored
  at the first payment after the previous window ended; later payments inside it do not extend
  it, and at `block.timestamp >= windowStart + WINDOW` the next payment starts a fresh window
  anchored at that moment.** So it is *fixed*, not rolling/sliding — but the anchor is the
  first-payment time, not wall-clock midnight. A calendar/noon-to-noon window would need a
  timezone on-chain; the anchor approach gives identical fixed-boundary behaviour with testable
  boundaries (24h−1 same window, exactly 24h new window) and no timezone config. After several
  idle days the next payment simply anchors a new window at `now` — no compounding, no stale debt.

## 2. States and who can change them
- **Pause / unpause:** owner only (`pause()`/`unpause()`). While paused, `pay` reverts `AccountPaused()`
  before anything else moves. Fully reversible: `unpause()` restores the same agent immediately.
  Pause does not touch the agent, caps, allowlist, or funds.
- **Revoke:** owner only (`revokeAgent()`), sets `agent = address(0)`, emits `AgentRevoked`.
  To give access again the owner must explicitly call `setAgent(newAgent)` (same or different
  address) — that is the only way back, by design: revoke is for a *compromised* key, so
  re-authorisation should be a deliberate, visible act, not an unpause. Pause and revoke are
  orthogonal flags: `setAgent` does not clear `paused`.
- **Policy updates:** owner only, three granular setters — `setPerTxCap`, `setDailyLimit`,
  `setAllowedMerchant` — apply immediately to the *next* `pay` call. Lowering `dailyLimit` below
  the current `spentInWindow` does **not** reset spent: payments simply fail until the window
  rolls over. Spent is a fact about the past; a policy change must not rewrite it (that would let
  a limit change silently launder the daily budget).
- **Illegal actions, each with a test and an error:**
  - pay by a non-agent (incl. the old agent after revoke): `NotAgent()`
  - pay while paused: `Paused()`
  - pay after revoke: `NotAgent()` (agent is address(0); there is no separate revoked flag)
  - pay for a nonexistent intent: `IntentNotFound()`
  - pay for a Paid/Cancelled intent: `InvalidStatus()`
  - pay at/after expiry: `IntentExpired()`
  - pay to a non-allowlisted merchant: `MerchantNotAllowed(merchant)`
  - pay over the per-transaction cap: `ExceedsPerTxCap(amount, cap)`
  - pay that would breach the daily limit: `DailyLimitExceeded(amount, remaining)`
  - pay with insufficient USDC balance in this account: `InsufficientUSDC(available, needed)`
  - any owner function by a non-owner: `NotOwner()`
  - owner withdraw of 0, or to address(0): `ZeroAmount()` / `ZeroAddress()`

## 3. Functions

**constructor(usdc, checkout, owner, agent, perTxCap, dailyLimit)**
- Caller: deployer, once.
- Checks, in order: `usdc`, `checkout`, `owner`, `agent` all != address(0) else `ZeroAddress`
  (a zero agent would brick the account until fixed, so fail loudly at deploy);
  `checkout.USDC() == IERC20(usdc)` else `TokenMismatch` — the token this account approves must
  be the token Checkout actually pulls, or every payment would revert for an undiagnosable
  reason. Caps may legitimately be 0 (means "pay nothing ever" — a valid owner choice).
- State: immutables `USDC`, `CHECKOUT`, `OWNER`; `agent`, `perTxCap`, `dailyLimit` set;
  `paused = false`, `windowStart = 0`, `spentInWindow = 0`; allowlist empty (default-deny —
  the deploy script/owner allows merchants after deployment). No event.

**pay(intentId)** [agent only, `nonReentrant`]
- Caller: the agent (msg.sender == agent). In the full system Checkout records this contract
  as the payer, which is exactly the audit trail the server/UI want.
- Checks, IN ORDER — each step is cheap-before-expensive and identity-before-policy, so the
  agent always sees the most actionable error:
  1. `msg.sender == agent`, else `NotAgent` (also the post-revoke outcome: agent is 0).
  2. `!paused`, else `Paused`.
  3. Read the intent from Checkout: `Checkout.Intent memory it = CHECKOUT.getIntent(intentId)`.
     (This is the "reads the intent directly" requirement — amount and merchant come from
     Checkout storage, never from the caller, who supplies only the id.)
  4. `it.status != None`, else `IntentNotFound`.
  5. `it.status == Created`, else `InvalidStatus` (already Paid/Cancelled — terminal in Checkout).
  6. `block.timestamp < it.expiry`, else `IntentExpired` — same `[creation, expiry)` boundary
     as Checkout.pay; Checkout re-checks as backstop (decision 8).
  7. `isAllowed[it.merchant]`, else `MerchantNotAllowed(it.merchant)`.
  8. `it.amount <= perTxCap`, else `ExceedsPerTxCap(it.amount, perTxCap)`.
  9. Rollover is applied in place before the limit check: if `windowStart == 0 || block.timestamp >=
     windowStart + WINDOW`, the effective spent for this check is 0.
  10. `effectiveSpent + it.amount <= dailyLimit`, else `DailyLimitExceeded(it.amount, remaining)`.
  11. `USDC.balanceOf(address(this)) >= it.amount`, else `InsufficientUSDC(balance, it.amount)`.
- Effects (BEFORE any external interaction): apply rollover (`windowStart = block.timestamp`,
  `spentInWindow = 0` if rolled), then `spentInWindow += it.amount`, emit `PaymentExecuted`.
  If the interaction below reverts, the whole transaction reverts and these effects roll back
  with it (decision 10) — the ordering exists to protect against reentrancy *during* the call,
  not to persist on failure.
- Interactions: `USDC.forceApprove(address(CHECKOUT), it.amount)` — approve exactly this
  intent's amount, no standing allowance (decision 7) — then `CHECKOUT.pay(intentId)`, which
  pulls exactly `it.amount` from this account via `transferFrom`. If Checkout reverts (e.g.
  token blacklisted this account between check 11 and the pull — same tx, so really: any
  Checkout-side failure), the error bubbles unchanged and everything above unwinds, including
  the approval (allowance returns to its prior value, 0).
- Leftover allowance: none by construction — Checkout pulls exactly the approved amount or the
  tx reverts. Tests assert `USDC.allowance(this, checkout) == 0` after a successful pay.
- Event: `PaymentExecuted(intentId, merchant, agent, amount)` emitted with the effects
  (before the Checkout call, matching Checkout's own ordering; rolled back on revert).

**Owner functions** (`NotOwner` guard on all; no external calls except where noted):
- `setPerTxCap(newCap)`: sets `perTxCap`, emits `PerTxCapUpdated(newCap)`. Immediate effect;
  lowering it never resets `spentInWindow` (see §2).
- `setDailyLimit(newLimit)`: sets `dailyLimit`, emits `DailyLimitUpdated(newLimit)`. Same rules.
- `setAllowedMerchant(merchant, allowed)`: `merchant != address(0)` else `ZeroAddress`;
  sets `isAllowed[merchant] = allowed`, emits `MerchantAllowlistUpdated(merchant, allowed)`.
- `pause()` / `unpause()`: set `paused`, emit `Paused()` / `Unpaused()`. Idempotent (calling
  `pause` while paused just sets true again and emits); no separate AlreadyPaused error needed.
- `revokeAgent()`: stores old agent, sets `agent = address(0)`, emits `AgentRevoked(oldAgent)`.
- `setAgent(newAgent)`: `newAgent != address(0)` else `ZeroAddress` (clearing must go through
  `revokeAgent` so the event history distinguishes rotation from revocation); sets `agent`,
  emits `AgentSet(newAgent)`. Does not touch `paused`.
- `withdraw(to, amount)` [`nonReentrant`]: owner only; `to != address(0)` else `ZeroAddress`;
  `amount > 0` else `ZeroAmount`; `USDC.balanceOf(this) >= amount` else
  `InsufficientUSDC(balance, amount)`. Then emit `FundsWithdrawn(to, amount)` and
  `USDC.safeTransfer(to, amount)`. The owner can always withdraw — including while paused or
  revoked (this is the emergency fund-recovery path; the agent has no withdraw path at all).
  Withdrawals do **not** count against `dailyLimit`/`spentInWindow`: the daily limit constrains
  *agent spending*, and owner retrieval of their own funds must not burn the agent's budget or
  distort `spentToday` on the State Panel.
- Funding: **no deposit function.** USDC arrives by plain ERC20 transfer to this contract's
  address (the balance *is* `USDC.balanceOf(this)`; there is no internal ledger to credit).
  A `deposit()` would add an approve-pull and an event for no functional gain; the token's own
  `Transfer` event plus `PaymentExecuted`/`FundsWithdrawn` give the Owner Panel everything it
  needs to build history. Tests fund by minting/transferring MockUSDC directly.

**View helpers** (State Panel / Owner Panel):
- `spentToday()`: derived, not raw storage — returns `0` if `windowStart == 0` or the window has
  expired (`block.timestamp >= windowStart + WINDOW`), else `spentInWindow`. (Raw `spentInWindow`
  is stale after expiry until the next pay rolls it; the panel must show 0, not yesterday's spend.)
- `remainingToday()`: `dailyLimit - spentToday()`, saturating at 0 if the owner lowered the limit
  below current spend (`spent >= dailyLimit ? 0 : dailyLimit - spent`).
- `isAllowed(merchant)`: the public mapping getter — no separate function.
- Policy getters: public state vars `agent`, `perTxCap`, `dailyLimit`, `paused`, `windowStart`.

## 4. Decisions, each with a reason

1. **pay takes ONLY intentId.** If the agent supplied amount/merchant, a compromised or buggy
   agent could pass a $1 amount for a $100 intent and sail under the cap, or name an allowlisted
   merchant while paying a different one. Reading the intent from Checkout makes the policy bind
   to the *real* terms the merchant actually created — the agent's only choice is which intent
   to ask for, and every intent is checked against the real merchant/amount.

2. **Revoke vs in-flight payment.** Blockchain transactions are atomic and totally ordered:
   there is no "mid-payment" moment at which a revoke can interleave inside one `pay` tx (a
   reentrant token callback during pay also cannot call `revokeAgent` — it's owner-only and
   would revert `NotOwner`). So the outcome is decided purely by *mining order*: if the revoke
   tx is mined first, the pay executes with `agent == address(0)` and reverts `NotAgent`, no
   funds move; if pay is mined first, it completes legitimately and the revoke takes effect
   from the next transaction. Revocation is never retroactive. The flag is `agent` storage,
   checked at the top of every pay call — i.e. at *execution* time, not at intent creation.

3. **Pause vs revoke.** Pause = temporary freeze (maintenance, suspicion, demos): agent key is
   retained, `unpause()` restores service instantly, error is `Paused`. Revoke = kill the key
   (compromise): agent cleared to 0, restoration requires a deliberate `setAgent` (possibly a
   fresh key), error becomes `NotAgent`. Both must exist because their recovery paths and their
   meaning in the audit history differ; a demo also needs to show each distinctly.

4. **Daily window.** Fixed 24h anchored at the first payment of the window (see §1). Exactly at
   `windowStart + 24h` the window has ended (`>=` rolls over), mirroring Checkout's expiry
   boundary style. After idle days, the next pay anchors a fresh window at `now`; spent does
   not accumulate across the gap. Deliberately *not* calendar-based: no timezone exists on-chain,
   and an epoch-aligned bucket (`timestamp / 24h`) would make rollover times depend on UTC
   midnight rather than on the account's own usage, complicating tests and the demo for no
   policy benefit.
   
5. **Cap before daily limit.** Both must pass for a payment to proceed, so order changes only
   *which* error the agent sees, never the outcome. Per-tx cap is checked first because it is
   a property of this single intent (most actionable: "this purchase is too large"), whereas
   the daily limit is a property of cumulative state. An intent over both reports the cap.
6. **Allowlist defaults to deny.** `mapping` defaults to `false`, so enrolment is explicit and
   opt-in. Fail-closed is the safe direction for an agent wallet: an unlisted merchant — including
   a brand-new or impersonating address — can never be paid, and the owner adds merchants
   deliberately. Default-allow would invert the burden of proof on the dangerous side.
7. **Approve exactly the intent amount per payment** (`forceApprove(checkout, amount)` inside
   the pay tx). A large standing allowance would leave Checkout able to pull up to that allowance
   at any time — exposure far beyond any single intent if Checkout were ever compromised or
   upgraded maliciously. Exact approval bounds exposure to this one intent, costs one internal
   approve call inside the same transaction (not a separate tx), and leaves allowance 0 after
   every pay, which tests assert.

8. **SpendingAccount pre-checks intent status/expiry itself; Checkout re-checks as backstop.**
   Pre-checking in SA (steps 4–6) gives the agent distinct, immediate errors (`IntentNotFound` /
   `InvalidStatus` / `IntentExpired`) from its own call frame and avoids burning an approval on a
   doomed payment. The cost is duplicated boundary logic — accepted because (a) both contracts'
   boundary tests pin the identical `[creation, expiry)` rule, and (b) Checkout.pay remains the
   authority and would revert identically anyway. 

9. **Malicious/compromised merchant + max-amount intent — every layer:**
   (a) Checkout's `MAX_AMOUNT` sanity cap (1,000,000e6) bounds intent creation;
   (b) the **allowlist** means a non-allowlisted attacker's intents can never be paid at all;
   (c) the **per-tx cap** bounds any single payment to `perTxCap` regardless of intent size —
   a 1M USDC intent to an allowlisted merchant still only ever moves `perTxCap`... correction:
   it moves *nothing* — a single intent over the cap reverts (`ExceedsPerTxCap`), it is not
   partially paid. So a max-amount intent is simply unpayable through this account;
   (d) the **daily limit** bounds aggregate damage per window even from many in-cap intents
   (residual risk: a compromised *allowlisted* merchant can drain up to `dailyLimit` per window
   with in-cap intents — accepted, and exactly why caps are owner-tunable);
   (e) intent **expiry** (24h max lifetime in Checkout) limits the window in which a bad intent
   can be paid at all;
   (f) the off-chain **agent** compares the intent amount against the price it expected from the
   402 response before calling pay (defence in depth, Level 2 script — the contract is the real
   enforcement, the agent check is a tripwire);
   (g) owner **pause/revoke/withdraw** as the incident response once detected.
10. **Spent accounting on revert.** Effects are written *before* the external calls (so a
    reentrant pay sees the already-updated spent and cannot double-spend the daily budget —
    belt, plus `nonReentrant` braces). If `checkout.pay` then reverts, the EVM unwinds the
    *entire* transaction — spent, window rollover, approval, and the `PaymentExecuted` event all
    roll back automatically. No manual rollback code is needed, and none should be added:
    an unpaid intent must not consume budget. (The ordering matters precisely because of the
    reentrancy angle; on the revert path, atomicity does the cleanup.)
11. **Gas.** The agent EOA needs ETH on Base Sepolia to submit `pay` transactions; this contract
    itself holds no ETH and spends none (all value movement is USDC ERC20 calls inside the
    agent's tx). Owner funding is USDC-only and separate from the agent's gas money.
    Option A (relayer) removes the agent's ETH need: the relayer submits gas-paid
    `executeOrder(order, signature)`, the contract verifies the agent's signature and runs the
    same `_executePay` path. Option B changes nothing here.  Note:- pay logic is inline. 

12. **Demo values:** `perTxCap = 10e6` (10 USDC), `dailyLimit = 25e6` (25 USDC). Rationale is
    the demo scenarios, not production: catalog items at ≤10 USDC succeed; a >10 USDC item
    triggers the cap rejection; three 10 USDC purchases (30 > 25) trigger the daily-limit
    rejection in the same window. These are constructor/script parameters, settable per network.
13. **Distinct custom errors** (§6), mirroring Checkout's naming style, with parameters where
    the agent/UI needs numbers (amount vs cap, amount vs remaining, available vs needed).

## 5. Events (one per state change)
- `PaymentExecuted(uint256 indexed intentId, address indexed merchant, address indexed agent, uint256 amount)`
  — intentId/merchant/agent indexed so the Owner Panel payment history and Live Activity Feed can
  filter by any of them; amount in data.
- `PerTxCapUpdated(uint256 newCap)`, `DailyLimitUpdated(uint256 newLimit)` — owner is immutable,
  so no owner field needed.
- `Paused()`, `Unpaused()`
- `AgentRevoked(address indexed oldAgent)`, `AgentSet(address indexed newAgent)`
- `FundsWithdrawn(address indexed to, uint256 amount)`
- Funding by plain transfer emits no event here (the token's `Transfer` covers it, see §3).

## 6. Errors (custom)
```
// constructor
error ZeroAddress();              // usdc/checkout/owner/agent (or withdraw `to`, allowlist merchant) is 0
error TokenMismatch();            // checkout.USDC() != usdc

// access control / state
error NotOwner();
error NotAgent();                 // includes pay after revoke (agent == address(0))
error AccountPaused();

// intent problems (mirror Checkout; Checkout re-enforces as backstop)
error IntentNotFound();
error InvalidStatus();
error IntentExpired();

// policy
error MerchantNotAllowed(address merchant);
error ExceedsPerTxCap(uint256 amount, uint256 cap);
error DailyLimitExceeded(uint256 amount, uint256 remaining);

// funds
error InsufficientUSDC(uint256 available, uint256 needed);
error ZeroAmount();               // withdraw(0)
```

## 7. External calls and their protection
- Calls out: `CHECKOUT.getIntent` (view), `USDC.balanceOf` (view), `USDC.forceApprove`,
  `CHECKOUT.pay`; in `withdraw`: `USDC.balanceOf`, `USDC.safeTransfer`.
- Order in pay: **checks** (agent → paused → intent → allowlist → cap → daily → balance) →
  **effects** (window rollover, `spentInWindow += amount`, emit `PaymentExecuted`) →
  **interactions** (`forceApprove`, then `checkout.pay`).
- `nonReentrant` on `pay` and `withdraw`. A hostile token re-entering during `checkout.pay`'s
  `transferFrom` (the callback point) would hit SA's guard on any nested `pay`/`withdraw`, and
  even without it would face already-updated `spentInWindow`. (Real USDC has no transfer hooks;
  this is defence-in-depth, proven with the reentrant mock by making the token contract itself
  the agent — see §8. Checkout's own guard is the inner layer, SA's is the outer one.)
- Owner setters/pause/revoke make no external calls, so no guard is needed there; they are
  `onlyOwner`-gated, which is also what stops a token callback from pausing/revoking mid-pay.

## 8. Tests I must write
- **Constructor:** sets immutables/policy/agent; reverts `ZeroAddress` for each zero arg;
  reverts `TokenMismatch` when checkout's USDC differs.
- **Policy boundaries:** amount == perTxCap passes, perTxCap+1 reverts `ExceedsPerTxCap`;
  daily limit cumulative across payments (spend to exactly limit passes, next increment reverts
  `DailyLimitExceeded`); non-allowlisted merchant reverts `MerchantNotAllowed` even in-cap.
- **Real values:** intent amount/merchant come from Checkout — an intent created for more than
  the cap reverts on cap even though the agent "expected" a smaller price (pay takes no amount,
  so there is nothing to tamper with; assert the SA-recorded/Checkout-pulled amount equals the
  intent amount from Checkout storage).
- **Access control:** pay by non-agent reverts `NotAgent`; every owner function reverts
  `NotOwner` for non-owner (setPerTxCap, setDailyLimit, setAllowedMerchant, pause, unpause,
  revokeAgent, setAgent, withdraw).
- **Pause/revoke:** pay reverts `Paused` while paused, succeeds after unpause; after
  `revokeAgent`, old agent gets `NotAgent`; `setAgent` restores (same or new address);
  in-flight ordering: pay mined before revoke succeeds + next pay fails, revoke mined before pay
  makes that pay fail with no funds moved.
- **Window rollover (vm.warp):** two pays inside one window accumulate; at windowStart+24h−1
  still the same window (limit still binds); at exactly +24h a fresh window allows spending again;
  +24h+1 likewise; after several idle days the next pay starts a new window and `spentToday`
  reported 0 before it. `spentToday`/`remainingToday` views at each point, incl. saturation after
  the owner lowers dailyLimit below current spend (lowering does not reset spent).
- **Intent problems:** nonexistent → `IntentNotFound`; already Paid → `InvalidStatus`;
  Cancelled → `InvalidStatus`; expired (warp to expiry) → `IntentExpired`; boundary expiry−1
  succeeds through SpendingAccount.
- **Funds:** insufficient USDC balance → `InsufficientUSDC` and spent unchanged; spot-check
  allowance is 0 after a successful pay; owner withdraw happy path + `ZeroAmount` +
  `InsufficientUSDC`; owner withdraw works while paused/revoked and does not change `spentToday`.
- **Events:** every state change emits (PaymentExecuted with indexed fields, policy updates,
  allowlist, pause/unpause, revoke/setAgent, FundsWithdrawn).
- **Fuzz:** over amount/cap/limit — any successful pay satisfies amount ≤ perTxCap and
  spent-after ≤ dailyLimit; within one window, cumulative successful spends never exceed
  dailyLimit.
- **Integration:** full flow against real Checkout + MockUSDC — merchant creates intent, agent
  pays via SpendingAccount, Checkout marks Paid with payer == SpendingAccount, merchant
  withdraws from Checkout.
- **Reentrancy:** hostile token as the *agent* (agent == token contract address, fresh SA +
  Checkout deployment since USDC/CHECKOUT are immutable) tries to re-enter `pay` during the
  outer payment's transferFrom; inner call reverts with the guard error, outer succeeds once.
- **Blacklist spot-check:** SA blacklisted on the token → pay reverts and spent rolls back.
- (If Level 3 = A: replay, expired order, wrong signer, tampered fields — against `executeOrder`.)

## 9. Concerns / open questions
- **Resolved above:** interface vs concrete Checkout type; pause vs revoke mechanics and
  reversibility; what "policy updates" are (three granular setters, immediate, no spent reset);
  calendar vs anchored window; approval strategy; pre-check vs bubble Checkout errors;
  deposit function (none — plain transfer); `isAllowed` as the public mapping itself.
- **Owner immutability:** consistent with Checkout, but for an account that also holds funds the
  cost of a lost owner key is higher (funds recoverable only via... nothing — `withdraw` is
  owner-only). Accepted for Level 2 simplicity; Ownable2Step-style transfer is the Level 3+
  upgrade path if ever needed. Note the demo's Owner Panel revoke/pause buttons only need the
  current owner key, so immutability doesn't block any required scenario.
- **Spent vs Checkout fee:** policy is enforced on the *intent amount* (what leaves this
  account), not the merchant's after-fee credit. The fee is Checkout's concern; the budget
  counts cash out the door, which is what `spentToday` on the State Panel should show.
- **Level 3 A vs B:** still open, deliberately non-blocking (see §0). The internal `_executePay`
  split is the only forward-compatibility decision taken here.


  questions: 
  1. do i need any enum for the states? nope
2. should newCap and newLimit be indexed in the event declaration? and why so?
 no, because fields are indexed only when someone will filter events by it