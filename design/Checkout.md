# Checkout Design

## 1. Data

**Intent struct:**
- merchant: address (set from msg.sender in createIntent)
- amount: uint256 (USDC, 6 decimals)
- expiry: uint256 (unix timestamp)
- reference: bytes32 (merchant's label, open question on exact meaning)
- status: Status (enum)
- payer: address (set in pay)

**Status values:** enum Status { None, Created, Paid, Cancelled }
- None is the default for IDs that don't exist, so they can't be paid.
- None->Created, Created -> Paid, Created -> Cancelled are the only legal transitions.
- Expired is derived: status == Created && block.timestamp >= expiry. Nothing happens on-chain at the expiry second, so expiry is checked lazily when someone calls pay or cancel.

**Contract-level state:**
- nextIntentId: uint256 counter, incremented in createIntent, which returns the ID
- intents: mapping(uint256 => Intent) , maps intentId to the struct
- usdc: immutable address of the USDC token contract
- feeBps: immutable, set in constructor, reverts if above MAX_FEE_BPS
- MAX_FEE_BPS: constant cap
- MAX_LIFETIME : constant cap
- MAX_AMOUNT: constant cap
- merchantBalance: mapping(address => uint256), pull withdrawals only
- protocolFees: uint256, withdrawable by the owner
- owner: immutable, set in constructor 

## 2. State machine

Legal transitions:
- None -> Created: anyone calls createIntent; the caller becomes the merchant (msg.sender).
- Created -> Paid: any address calls pay(intentId), if status is Created and
  block.timestamp < expiry. The payer is msg.sender, and USDC is pulled from it.
  (In the full system that payer is a SpendingAccount, but Checkout doesn't know.)
- Created -> Cancelled: only intent.merchant calls cancel(intentId), while status is Created and block.timestamp < expiry

Expired is not a status. It is derived: status == Created && block.timestamp >= expiry.
An expired intent can't be paid.: can the merchant still cancel it - no cannot cancel it. because expired, anyways cannot be paid. 

Illegal transitions, each needs a test and an error:
- pay on Paid (double-pay): revert
- pay on Cancelled: revert
- pay on an expired Created intent: revert
- pay on a nonexistent ID (status None): revert
- cancel on None: revert
- cancel on Paid: revert
- cancel on Cancelled: revert
- cancel by anyone other than the merchant: revert (access control)
- Paid and Cancelled are terminal: nothing leaves them.

## 3. Functions

**constructor(usdc, owner, feeBps)**
- Caller: the deployer, once, at deployment. It cannot be called again.
- Parameters: `usdc` (address of the 6-decimal USDC token), `owner` (address that can call
  `withdrawFees`), `feeBps` (protocol fee in basis points).
- Checks (in this order):
  - `usdc != address(0)` and `owner != address(0)`, otherwise revert `ZeroAddress`.
  - `feeBps <= MAX_FEE_BPS`, otherwise revert `FeeTooHigh`. A fee exactly at the cap is allowed.
- State: sets the three immutables `USDC = usdc`, `OWNER = owner`, `FEE_BPS = feeBps`.
  `nextIntentId` starts at its default value (0). `intents`, `merchantBalance` and
  `protocolFees` start empty/zero.
- Constants (not set in the constructor, fixed in the bytecode):
  `MAX_FEE_BPS = 500` (5%), `MAX_LIFETIME = 24 hours`, `MAX_AMOUNT`.
- Event: none. Nothing changes after deployment, and the immutable values can be read from the
  contract. External call: none, so no reentrancy guard is needed.
- Why parameters and not hardcoded values: the same bytecode is deployed on Base Sepolia (real
  testnet USDC address) and on the local Anvil chain (mock 6-decimal USDC address). The deploy
  script passes the right `usdc` for each network.
- Trade-off: `owner` is immutable, so ownership cannot be transferred. If the owner key is lost
  or the owner address is USDC-blacklisted, accumulated `protocolFees` are stuck. Accepted for
  simplicity; merchants are unaffected.

**createIntent(amount, expiry, reference) -> intentId**
- Caller: anyone; msg.sender becomes the merchant.
- Checks: amount > 0; expiry > block.timestamp; expiry <= block.timestamp + MAX_LIFETIME ; amount<= MAX_AMOUNT
- State: intents[id] = {merchant: msg.sender, ..., status: Created}; nextIntentId++.
- Event: IntentCreated(id, merchant, amount, expiry, reference). External call: none.

**pay(intentId)**   [nonReentrant]
- Caller: anyone; msg.sender is the payer (a SpendingAccount in the full system).
- Checks:
1. if status is None
2. if bad status (already Paid or cancelled)
3. if it is expired or not-  block.timestamp < expiry.
- Effects: fee = amount * feeBps / 10_000; status = Paid; payer = msg.sender; 
  merchantBalance[merchant] += amount - fee; protocolFees += fee.
- Event: IntentPaid. Then interaction: usdc.safeTransferFrom(msg.sender, this, amount).

**cancel(intentId)**
- Caller: only intent.merchant. 
Checks:
1. if status is None
2. if called by merchant or not
3. if it is a bad status (already paid or cancelled)
4. if expired or not - block.timestamp< expiry - NOT allowed to cancel an expired intent
- State: status = Cancelled. Event: IntentCancelled. External call: none.

**withdraw()**   [nonReentrant]
- Caller: anyone, paid only their own merchantBalance. Checks: balance > 0.
- Effects: zero the balance, emit MerchantWithdrawn. Then usdc.safeTransfer.

**withdrawFees()**   [nonReentrant]
- Caller: owner only. Checks: protocolFees > 0.
- Effects: zero protocolFees, emit FeesWithdrawn. Then usdc.safeTransfer(owner).

**View helpers:** getIntent(id), isPayable(id), isExpired(id), merchantBalance(addr), protocolFees.


## 4. Decisions, each with a reason

1. Exact expiry boundary: at `block.timestamp == expiry`, does `pay` succeed?
no pay does not succeed, at time>=expiry - won't be able to pay
Valid window is [creation, expiry)

2. Can `amount` be zero?
no, because pollution and a zero-amount intent can be "paid" for nothing, so the server would deliver paid content for free.

3. Can `expiry` be in the past or absurdly far away when creating?
pick a concrete constant MAX_LIFETIME say 24 hours, and expiry >block.timestamp (past half)

4. Who may pay an intent: anyone, or a specific payer?
anyone - Checkout does not care what kind of address calls pay- here the Spending Account calls it though

5. Fee math and rounding (merchant gets `amount - fee`):
fee = amount*feeBps/ 10,000 which rounds down, merchant recieves amount- fee,  so amount==merchantAmount + fee always holds
dust payments (amount * feeBps < 10,000) pay zero fee.

6. Fee cap, and what the constructor does if the fee is above it:
if (feeBps > MAX_FEE_BPS) revert FeeTooHigh();  deployment is reverted

7. Max-amount intent from a malicious merchant: what limits the damage?
Checkout deliberately doesn't cap amounts beyond a sanity MAX_AMOUNT, because legitimate purchases can be large. The enforced defenses are in SpendingAccount: per-transaction cap, daily limit, and the merchant allowlist (a non-allowlisted merchant can't be paid at all). Additional layers: intent expiry in Checkout, and the agent checking the quoted price against its expected price before paying.

8. Blacklisted USDC address: why does pull-based withdrawal stop one bad address blocking everyone?
if push-based withdrawal, anything that loops over many merchants would be blocked by a single bad address- so we DO NOT use it
pull-based -> each merchant withdraws separately,with pull, pay only credits a number in merchantBalance. if payer is blacklisted only that one payment is reverted- does not affect other's withdrawals.

9. Is `reference` unique per merchant, or just a free label? Does it matter for the server?
free label, not unique on-chain, never used in Checkout's logic. The server looks up by intentId and checks that reference matches the requested item. To confirm with mentor.
10. Can the merchant cancel an expired intent?
No, they cannot., an expired intent is already dead, so nothing to cancel

11. Distinct custom errors (InvalidStatus, IntentExpired, NotMerchant, and so on) or one generic one? (I'd say distinct, since logs and Option B decoding benefit.)
distinct errors 

12. The value of MAX_LIFETIME and MAX_FEE_BPS.
MAX_LIFETIME = 24 hours
MAX_FEE_BPS = 500 (5%)
MAX_AMOUNT = 1,000,000e6

13. Whether payer is stored in the struct.
Kept. It's the caller of pay (the SpendingAccount in the full system). It's an audit record for the server and the State Panel. The event also carries it.
## 5. Events (one per state change)

- need indexed fields

- IntentCreated , IntentPaid, IntentCancelled, FeesWithdrawn, MerchantWithdrawn

event IntentCreated(uint256 indexed intentId, address indexed merchant, uint256 amount, uint256 expiry, bytes32 reference);
event IntentPaid(uint256 indexed intentId, address indexed merchant, address indexed payer, uint256 amount, uint256 fee);
event IntentCancelled(uint256 indexed intentId, address indexed merchant);
event MerchantWithdrawn(address indexed merchant, uint256 amount);
event FeesWithdrawn(address indexed owner, uint256 amount);

## 6. Errors (custom)

- // constructor
error FeeTooHigh();
error ZeroAddress();          // usdc or owner is address(0)

// createIntent
error ZeroAmount();
error AmountTooLarge();       // above MAX_AMOUNT
error InvalidExpiry();        // in the past, or beyond MAX_LIFETIME

// pay and cancel (status and time)
error IntentNotFound();       // status is None
error InvalidStatus();        // already Paid or Cancelled
error IntentExpired();        // block.timestamp >= expiry

// access control
error NotMerchant();          // cancel called by someone other than the merchant
error NotOwner();             // withdrawFees called by someone other than the owner

// withdrawals
error NothingToWithdraw();    // balance or fees are zero

## 7. External calls and their protection

- Token calls: pay (safeTransferFrom in), withdraw (safeTransfer out), withdrawFees (safeTransfer out).
- createIntent and cancel make no external calls, so no guard is needed.
- Order in pay: checks (status Created, not expired) -> compute fee -> effects (status, merchantBalance, protocolFees) -> emit IntentPaid -> safeTransferFrom.
- Order in withdraw / withdrawFees: check balance > 0 -> zero it -> emit -> safeTransfer.
- nonReentrant on pay, withdraw, withdrawFees, as a second layer beyond the ordering.
- All token calls go through SafeERC20.

## 8. Tests I must write (from the task)

- happy path
- expiry boundary with vm.warp (expiry-1, expiry, expiry+1)
- double-pay
- wrong amount
- fee rounding (amount = 1, 999, 1_000_001)
- cancellation
- access control

FULL LIST:- 

createIntent

stores the right fields, merchant == msg.sender, status Created, IDs increment
emits IntentCreated with correct fields
reverts: ZeroAmount, AmountTooLarge, InvalidExpiry (in the past, equal to now, and beyond MAX_LIFETIME)
boundary: expiry exactly at now + MAX_LIFETIME succeeds

pay, happy path

merchant credited amount - fee, protocolFees increased, status Paid, Checkout's USDC balance up by amount, payer's down by amount
emits IntentPaid with payer and fee

pay, expiry boundary (vm.warp)

succeeds at expiry - 1, reverts IntentExpired at exactly expiry, and at expiry + 1

pay, failures

double-pay reverts InvalidStatus
pay a cancelled intent reverts InvalidStatus
nonexistent ID reverts IntentNotFound
"wrong amount": pay takes no amount, so this really means the payer can't cover it. Test insufficient allowance and insufficient balance, expecting the token's revert, and confirm that nothing changed (status still Created, no balances moved)
a third party can pay an intent (anyone may pay)

fee rounding

amounts 1, 999 and 1_000_001: assert the exact fee and that fee + merchantAmount == amount
fee of zero for tiny amounts, and feeBps == 0 works

cancel

merchant cancels, status Cancelled, emits IntentCancelled
reverts: NotMerchant (someone else), InvalidStatus (already paid or cancelled), IntentExpired, IntentNotFound
cancelled intent can't be paid afterward

withdraw

merchant receives exactly their balance, balance zeroed, emits MerchantWithdrawn
reverts NothingToWithdraw (zero balance, and a second withdrawal right after)
one merchant's withdrawal doesn't affect another's balance

withdrawFees

owner receives protocolFees, counter zeroed, emits FeesWithdrawn
reverts NotOwner for anyone else, and NothingToWithdraw at zero

constructor

reverts FeeTooHigh above MAX_FEE_BPS, and ZeroAddress
fee exactly at the cap is allowed

access control and safety

list every restricted function with its wrong-caller test (cancel, withdrawFees)
blacklisted merchant: make a mock token that reverts for a chosen address, then show that merchant A's withdraw reverts while merchant B's succeeds
reentrancy: a malicious token or merchant contract that tries to re-enter withdraw or pay and fails

fuzz and invariants

fuzz pay over amount and feeBps: fee + merchantAmount == amount, and fee <= amount
invariant: sum of all merchant balances plus protocolFees <= usdc.balanceOf(address(checkout)), until withdrawals reduce both together (<= in case anyone directly transfers money directly to the Checkout contract)

amount == MAX_AMOUNT succeeds and MAX_AMOUNT + 1 reverts.
cancel on a nonexistent ID, and cancel at exactly expiry.
Check-order tests (for example, cancel by a non-merchant on a nonexistent ID gives IntentNotFound).
The view helpers (isPayable, isExpired) at the expiry boundary.
The reentrancy test needs a malicious token. Deploy a separate Checkout with that token as usdc, since USDC is immutable.
The invariant test needs a handler with ghost variables to track the sum of balances, and a donation scenario.





Some concerns I have :-
1. Regarding payer being in struct- do we really need it, what is it for?
an audit record, so the server and UI can see which account paid,
address stored is the caller of pay, which in the full system is the SpendingAccount
keeping it!
2. Do we really need None as a state, or is it a waste?
No, it's required.
3. What is reference supposed to be- have to ask mentor probably, and is it used in logic anywhere?
It's a merchant-supplied label that links an intent to something off-chain, such as an order ID or resource, for example keccak256("item:report-42"). The contract never uses it in logic. It's stored and emitted so the server can match an intent to what was purchased. It does not need to be unique, because the server looks up by intentId. But the server should check that the paid intent's reference matches the item being requested
4. What and why is usdc a contract-level state? in the #1 Data section- pls explain
usdc is the one token Checkout pulls and pays out. It is the same for every intent, so it's fixed at deployment as an immutable. A per-intent token would let attackers supply fake tokens.
5. why is cancel on None- not an illegal transition -- it is!! added it to the list in #2
6. in createIntent- intents[id] -> id is the nextIntentId withing the function right- the current id before incrementing by 1
YES
7. where exactly do we see the events that are emitted? will we see it in the React frontend we will build later on?
Yes you will
powers the Live Activity Feed and the Owner Panel payment history.
8. the merchant server gives expiry as a parameter in createIntent() while passing it to Checkout, right? why are we taking expiry as a fixed timestamp, and not a duration, is that a design choice? i'm assuming that the merchants will put up their services with a fixed expiry time period. Correct me if i am wrong? 
We will use expiry only as that is what is mentioned- not the time duration
mention in write-up as a design trade-off.
9. pay is not a payable function, why so? why interation at the end? if spending account can directly send usdc along with the function? no external call then, and no reentrand guard required either? For the 2 withdraw functions i get the external calls are necessary- because have to transfer usdc to merchant/ owner.
payable only applies to native ETH. USDC is an ERC-20, so balances live inside the USDC contract, and tokens move only when someone calls transfer or transferFrom on it. There is no "send USDC along with the function call". So an external call is unavoidable. The task also says "pull USDC from the payer", meaning the payer approves Checkout and Checkout calls transferFrom. The call goes last because of checks-effects-interactions: update state first, then call out. If transferFrom fails, the whole transaction reverts and the state changes roll back. nonReentrant is the second layer, and the task requires ReentrancyGuard.
10. what is the need for the view helpers?
 Several parts need to read state. SpendingAccount must "read the intent directly from Checkout" (merchant and amount), and it needs getIntent. The server verifies paid/unexpired on-chain, the agent runs pre-flight checks, the frontend State Panel displays intents, and tests use them
11. what is going on in the constructor of the contract?
It should take (usdc, owner, feeBps). Revert ZeroAddress if usdc or owner is zero, and revert FeeTooHigh if feeBps > MAX_FEE_BPS. Then set the three immutables. There is no other setup. Add this as its own section. One trade-off to note: an immutable owner can't be changed, so a lost or blacklisted owner key strands the fees.
12. are we setting MAX_AMOUNT in the checkout contract or what?
 yes, to 1_000_000e6 usdc


Efficiency
Use uint64 for expiry and pack the struct. For example, put merchant (20B) + expiry (8B) + status (1B) in one slot, payer in the next, then amount and reference. That saves about two storage slots per intent. --skipping it
usdc, feeBps and owner as immutable are the right call, since they cost no storage reads.
If you keep payer only for events, you could drop it from storage, but see Concern 1. 
Optional: let withdraw take a to address, so a blacklisted merchant could redirect funds to a clean address. --skipping it for now
