// SPDX-License-Identifier: MIT
pragma solidity ^0.8.13;

import {Test} from "forge-std/Test.sol";
import {Checkout} from "../contracts/Checkout.sol";
import {SpendingAccount} from "../contracts/SpendingAccount.sol";
import {MockUSDC} from "../contracts/MockUSDC.sol";

contract SpendingAccountTest is Test {
    MockUSDC usdc;
    Checkout checkout;
    SpendingAccount account;

    address owner = makeAddr("owner");
    address agent = makeAddr("agent");
    address stranger = makeAddr("stranger");
    address merchantA = makeAddr("merchantA"); // allowlisted in setUp
    address merchantB = makeAddr("merchantB"); // NOT allowlisted

    uint256 constant CAP = 10e6;
    uint256 constant LIMIT = 25e6;
    uint256 constant FUNDS = 100e6;
    uint256 constant FEE_BPS = 30;
    bytes32 constant REF = bytes32("order-1");

    function setUp() public {
        vm.warp(1_700_000_000);
        usdc = new MockUSDC();
        checkout = new Checkout(address(usdc), makeAddr("checkoutOwner"), FEE_BPS);
        account = new SpendingAccount(address(usdc), checkout, owner, agent, CAP, LIMIT);

        vm.prank(owner);
        account.setAllowedMerchant(merchantA, true);
        usdc.mint(address(account), FUNDS);
    }

    // ---------- helpers ----------

    /// @dev merchant creates an intent that expires in one hour
    function _intent(address merchant, uint256 amount) internal returns (uint256 id) {
        uint256 expiry = vm.getBlockTimestamp() + 1 hours; // compute BEFORE prank
        vm.prank(merchant);
        id = checkout.createIntent(amount, expiry, REF);
    }

    function _pay(uint256 id) internal {
        vm.prank(agent);
        account.pay(id);
    }

    // ---------- constructor ----------

    function test_constructor_setsState() public view {
        assertEq(address(account.USDC()), address(usdc));
        assertEq(address(account.CHECKOUT()), address(checkout));
        assertEq(account.OWNER(), owner);
        assertEq(account.agent(), agent);
        assertEq(account.perTxCap(), CAP);
        assertEq(account.dailyLimit(), LIMIT);
        assertFalse(account.paused());
        assertEq(account.windowStart(), 0);
        assertEq(account.spentToday(), 0);
        assertFalse(account.isAllowed(merchantB)); // default-deny
    }

    function test_constructor_reverts() public {
        MockUSDC otherToken = new MockUSDC(); // create BEFORE expectRevert

        vm.expectRevert(SpendingAccount.ZeroAddress.selector);
        new SpendingAccount(address(0), checkout, owner, agent, CAP, LIMIT);

        vm.expectRevert(SpendingAccount.ZeroAddress.selector);
        new SpendingAccount(address(usdc), Checkout(address(0)), owner, agent, CAP, LIMIT);

        vm.expectRevert(SpendingAccount.ZeroAddress.selector);
        new SpendingAccount(address(usdc), checkout, address(0), agent, CAP, LIMIT);

        vm.expectRevert(SpendingAccount.ZeroAddress.selector);
        new SpendingAccount(address(usdc), checkout, owner, address(0), CAP, LIMIT);

        // the account's token differs from the one Checkout pulls
        vm.expectRevert(SpendingAccount.TokenMismatch.selector);
        new SpendingAccount(address(otherToken), checkout, owner, agent, CAP, LIMIT);
    }

    // ---------- pay: happy path + integration ----------

    function test_pay_happyPath() public {
        uint256 amount = CAP;
        uint256 fee = amount * FEE_BPS / 10_000;
        uint256 id = _intent(merchantA, amount);

        vm.expectEmit(true, true, true, true);
        emit SpendingAccount.PaymentExecuted(id, merchantA, agent, amount);
        _pay(id);

        // Checkout sees this account as the payer
        Checkout.Intent memory it = checkout.getIntent(id);
        assertEq(uint256(it.status), uint256(Checkout.Status.Paid));
        assertEq(it.payer, address(account));

        // USDC moved, and no allowance is left behind
        assertEq(usdc.balanceOf(address(account)), FUNDS - amount);
        assertEq(usdc.balanceOf(address(checkout)), amount);
        assertEq(usdc.allowance(address(account), address(checkout)), 0);

        // daily bookkeeping
        assertEq(account.spentToday(), amount);
        assertEq(account.windowStart(), vm.getBlockTimestamp());

        // integration: the merchant withdraws from Checkout
        vm.prank(merchantA);
        checkout.withdraw();
        assertEq(usdc.balanceOf(merchantA), amount - fee);
    }

    // ---------- agent role: access, revoke, re-authorise ----------

    function test_agentRole_lifecycle() public {
        uint256 id1 = _intent(merchantA, 1e6);

        // non-agents cannot pay, including the owner
        vm.expectRevert(SpendingAccount.NotAgent.selector);
        vm.prank(stranger);
        account.pay(id1);

        vm.expectRevert(SpendingAccount.NotAgent.selector);
        vm.prank(owner);
        account.pay(id1);

        // the agent can
        _pay(id1);

        // owner revokes: revoke only affects LATER transactions
        vm.expectEmit(true, false, false, true);
        emit SpendingAccount.AgentRevoked(agent);
        vm.prank(owner);
        account.revokeAgent();
        assertEq(account.agent(), address(0));

        // the revoked agent is rejected for a perfectly valid intent
        uint256 id2 = _intent(merchantA, 1e6);
        vm.expectRevert(SpendingAccount.NotAgent.selector);
        _pay(id2);

        // owner authorises a new agent
        address newAgent = makeAddr("newAgent");
        vm.expectEmit(true, false, false, true);
        emit SpendingAccount.AgentSet(newAgent);
        vm.prank(owner);
        account.setAgent(newAgent);

        vm.prank(newAgent);
        account.pay(id2); // new agent works

        // and the old agent is still rejected
        uint256 id3 = _intent(merchantA, 1e6);
        vm.expectRevert(SpendingAccount.NotAgent.selector);
        _pay(id3);

        // setAgent cannot be used to clear the agent
        vm.expectRevert(SpendingAccount.ZeroAddress.selector);
        vm.prank(owner);
        account.setAgent(address(0));
    }

    // ---------- pause ----------

    function test_pause_blocksPayAndUnpauseRestores() public {
        uint256 id = _intent(merchantA, 1e6);

        vm.expectEmit(false, false, false, true);
        emit SpendingAccount.Paused();
        vm.prank(owner);
        account.pause();
        assertTrue(account.paused());

        vm.expectRevert(SpendingAccount.AccountPaused.selector);
        _pay(id);

        vm.expectEmit(false, false, false, true);
        emit SpendingAccount.Unpaused();
        vm.prank(owner);
        account.unpause();
        assertFalse(account.paused());

        _pay(id); // works again
        assertEq(uint256(checkout.getIntent(id).status), uint256(Checkout.Status.Paid));

        // pause and revoke are independent: re-authorising an agent does NOT unpause
        vm.startPrank(owner);
        account.pause();
        account.revokeAgent();
        account.setAgent(agent);
        vm.stopPrank();
        assertTrue(account.paused());

        uint256 id2 = _intent(merchantA, 1e6);
        vm.expectRevert(SpendingAccount.AccountPaused.selector);
        _pay(id2);
    }

    // ---------- intent problems ----------

    function test_pay_revertsOnMissingOrPaidIntent() public {
        uint256 unknownId = checkout.nextIntentId(); // read BEFORE expectRevert
        vm.expectRevert(SpendingAccount.IntentNotFound.selector);
        _pay(unknownId);

        uint256 id = _intent(merchantA, 1e6);
        _pay(id);
        vm.expectRevert(SpendingAccount.InvalidStatus.selector);
        _pay(id);
    }

    function test_pay_expiryBoundary() public {
        uint256 idOk = _intent(merchantA, 1e6);
        uint256 idLate = _intent(merchantA, 1e6);
        uint256 expiry = checkout.getIntent(idOk).expiry;

        vm.warp(expiry - 1);
        _pay(idOk); // one second before expiry: works
        assertEq(uint256(checkout.getIntent(idOk).status), uint256(Checkout.Status.Paid));

        vm.warp(expiry);
        vm.expectRevert(SpendingAccount.IntentExpired.selector);
        _pay(idLate); // exactly at expiry: rejected
    }

    // ---------- policy: allowlist ----------

    function test_allowlist_enforcedAndToggleable() public {
        uint256 id = _intent(merchantB, 1e6);

        vm.expectRevert(abi.encodeWithSelector(SpendingAccount.MerchantNotAllowed.selector, merchantB));
        _pay(id);

        vm.expectEmit(true, false, false, true);
        emit SpendingAccount.MerchantAllowlistUpdated(merchantB, true);
        vm.prank(owner);
        account.setAllowedMerchant(merchantB, true);
        assertTrue(account.isAllowed(merchantB));

        _pay(id); // now works

        // removing the merchant blocks the next intent again
        vm.prank(owner);
        account.setAllowedMerchant(merchantB, false);
        uint256 id2 = _intent(merchantB, 1e6);
        vm.expectRevert(abi.encodeWithSelector(SpendingAccount.MerchantNotAllowed.selector, merchantB));
        _pay(id2);

        vm.expectRevert(SpendingAccount.ZeroAddress.selector);
        vm.prank(owner);
        account.setAllowedMerchant(address(0), true);
    }

    // ---------- policy: per-transaction cap ----------

    function test_pay_perTxCapBoundary() public {
        uint256 atCap = _intent(merchantA, CAP);
        _pay(atCap); // amount == cap passes

        uint256 overCap = _intent(merchantA, CAP + 1);
        vm.expectRevert(abi.encodeWithSelector(SpendingAccount.ExceedsPerTxCap.selector, CAP + 1, CAP));
        _pay(overCap);

        vm.expectEmit(false, false, false, true);
        emit SpendingAccount.PerTxCapUpdated(CAP + 1);
        vm.prank(owner);
        account.setPerTxCap(CAP + 1);

        _pay(overCap); // the same intent now passes
        assertEq(uint256(checkout.getIntent(overCap).status), uint256(Checkout.Status.Paid));
    }

    // ---------- policy: daily limit ----------

    function test_dailyLimit_accumulatesAndRollsOver() public {
        uint256 window = account.WINDOW(); // read BEFORE any expectRevert

        _pay(_intent(merchantA, 10e6));
        _pay(_intent(merchantA, 10e6));
        assertEq(account.spentToday(), 20e6);
        assertEq(account.remainingToday(), 5e6);
        uint256 start = account.windowStart();

        // a third 10e6 payment would reach 30e6 > 25e6
        uint256 third = _intent(merchantA, 10e6);
        vm.expectRevert(abi.encodeWithSelector(SpendingAccount.DailyLimitExceeded.selector, 10e6, 5e6));
        _pay(third);

        // one second before the window ends: still the same window, still blocked
        // (intents last only 1 hour, so create a fresh one after each warp)
        vm.warp(start + window - 1);
        uint256 stillBlocked = _intent(merchantA, 10e6);
        vm.expectRevert(abi.encodeWithSelector(SpendingAccount.DailyLimitExceeded.selector, 10e6, 5e6));
        _pay(stillBlocked);

        // exactly at the boundary: the window is over, the panel shows 0 before anyone pays
        vm.warp(start + window);
        assertEq(account.spentToday(), 0);
        assertEq(account.remainingToday(), LIMIT);

        // the next payment anchors a fresh window at "now"
        _pay(stillBlocked);
        assertEq(account.windowStart(), start + window);
        assertEq(account.spentToday(), 10e6);
    }

    function test_dailyLimit_loweredBelowSpent() public {
        _pay(_intent(merchantA, 10e6));

        vm.expectEmit(false, false, false, true);
        emit SpendingAccount.DailyLimitUpdated(5e6);
        vm.prank(owner);
        account.setDailyLimit(5e6);

        assertEq(account.spentToday(), 10e6); // lowering the limit does not reset spent
        assertEq(account.remainingToday(), 0); // saturates instead of underflowing

        uint256 id = _intent(merchantA, 1e6);
        vm.expectRevert(abi.encodeWithSelector(SpendingAccount.DailyLimitExceeded.selector, 1e6, 0));
        _pay(id);
    }

    // ---------- funds ----------

    function test_pay_revertsOnInsufficientUSDC() public {
        vm.prank(owner);
        account.withdraw(stranger, FUNDS - 5e6); // leaves 5e6 in the account

        uint256 id = _intent(merchantA, 6e6);
        vm.expectRevert(abi.encodeWithSelector(SpendingAccount.InsufficientUSDC.selector, 5e6, 6e6));
        _pay(id);

        assertEq(account.spentToday(), 0); // the failed payment used no budget
        assertEq(usdc.balanceOf(address(account)), 5e6);
    }

    function test_withdraw_worksWhenPausedAndRevoked() public {
        _pay(_intent(merchantA, 10e6));
        uint256 spentBefore = account.spentToday();

        vm.startPrank(owner);
        account.pause();
        account.revokeAgent();
        vm.stopPrank();

        address recipient = makeAddr("recipient");
        uint256 balanceBefore = usdc.balanceOf(address(account));

        vm.expectEmit(true, false, false, true);
        emit SpendingAccount.FundsWithdrawn(recipient, 40e6);
        vm.prank(owner);
        account.withdraw(recipient, 40e6);

        assertEq(usdc.balanceOf(recipient), 40e6);
        assertEq(usdc.balanceOf(address(account)), balanceBefore - 40e6);
        assertEq(account.spentToday(), spentBefore); // owner withdrawals don't touch the daily counter
    }

    function test_withdraw_reverts() public {
        vm.startPrank(owner);

        vm.expectRevert(SpendingAccount.ZeroAddress.selector);
        account.withdraw(address(0), 1e6);

        vm.expectRevert(SpendingAccount.ZeroAmount.selector);
        account.withdraw(stranger, 0);

        vm.expectRevert(abi.encodeWithSelector(SpendingAccount.InsufficientUSDC.selector, FUNDS, FUNDS + 1));
        account.withdraw(stranger, FUNDS + 1);

        vm.stopPrank();
    }

    // ---------- access control ----------

    function test_ownerFunctions_revertForNonOwner() public {
        address[2] memory callers = [stranger, agent];

        for (uint256 i = 0; i < callers.length; i++) {
            vm.startPrank(callers[i]);

            vm.expectRevert(SpendingAccount.NotOwner.selector);
            account.setPerTxCap(1);
            vm.expectRevert(SpendingAccount.NotOwner.selector);
            account.setDailyLimit(1);
            vm.expectRevert(SpendingAccount.NotOwner.selector);
            account.setAllowedMerchant(merchantB, true);
            vm.expectRevert(SpendingAccount.NotOwner.selector);
            account.pause();
            vm.expectRevert(SpendingAccount.NotOwner.selector);
            account.unpause();
            vm.expectRevert(SpendingAccount.NotOwner.selector);
            account.revokeAgent();
            vm.expectRevert(SpendingAccount.NotOwner.selector);
            account.setAgent(stranger);
            vm.expectRevert(SpendingAccount.NotOwner.selector);
            account.withdraw(callers[i], 1e6);

            vm.stopPrank();
        }
    }

    // ---------- fuzz ----------

    function testFuzz_pay_neverExceedsLimits(uint256 cap, uint256 limit, uint256 seed) public {
        cap = bound(cap, 1e6, 50e6);
        limit = bound(limit, 1e6, 100e6);

        vm.startPrank(owner);
        account.setPerTxCap(cap);
        account.setDailyLimit(limit);
        vm.stopPrank();

        usdc.mint(address(account), 1_000e6); // plenty of funds, so the balance check never binds

        uint256 totalPaid;
        for (uint256 i = 0; i < 6; i++) {
            uint256 amount = bound(uint256(keccak256(abi.encode(seed, i))), 1, 60e6);
            uint256 id = _intent(merchantA, amount);

            vm.prank(agent);
            try account.pay(id) {
                assertLe(amount, cap, "paid more than the per-tx cap");
                totalPaid += amount;
                assertLe(totalPaid, limit, "spent more than the daily limit");
                assertEq(account.spentToday(), totalPaid, "spentToday out of sync");
            } catch {}
        }

        assertLe(account.spentToday(), limit);
    }
}
