// SPDX-License-Identifier: MIT
pragma solidity ^0.8.13;

import {Test} from "forge-std/Test.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Checkout} from "../contracts/Checkout.sol";
import {MockUSDC} from "../contracts/MockUSDC.sol";
import {BlacklistUSDC} from "./mocks/BlacklistUSDC.sol";
import {ReentrantUSDC} from "./mocks/ReentrantUSDC.sol";

/// @notice Safety tests: (1) a blacklisted USDC address cannot block everyone
/// (pull withdrawals isolate failures), and (2) a malicious token cannot
/// re-enter Checkout mid-transfer (`nonReentrant` + checks-effects-interactions).
///
/// Checkout's USDC is immutable, so every scenario deploys a fresh token +
/// Checkout pair instead of reusing the unit-test fixture.
contract SafetyTest is Test {
    address public owner = makeAddr("owner");
    address public merchant = makeAddr("merchant");
    address public merchant2 = makeAddr("merchant2");
    address public payer = makeAddr("payer");

    bytes32 constant REF = bytes32("order-1");
    uint256 constant TEST_FEE_BPS = 30;

    function setUp() public {
        vm.warp(1_700_000_000);
    }

    // ---------- helpers ----------

    function _fee(uint256 amount) internal pure returns (uint256) {
        return amount * TEST_FEE_BPS / 10_000;
    }

    function _openAndPay(Checkout c, MockUSDC token, address merchant_, address payer_, uint256 amount)
        internal
        returns (uint256 id)
    {
        uint256 expiry = block.timestamp + 1 hours;
        vm.prank(merchant_);
        id = c.createIntent(amount, expiry, REF);

        token.mint(payer_, amount);
        vm.prank(payer_);
        token.approve(address(c), amount);

        vm.prank(payer_);
        c.pay(id);
    }

    function _openIntent(Checkout c, address merchant_, uint256 amount) internal returns (uint256 id) {
        vm.prank(merchant_);
        id = c.createIntent(amount, block.timestamp + 1 hours, REF);
    }

    function _assertGuardBlocked(ReentrantUSDC token) internal view {
        assertFalse(token.reentrySucceeded(), "re-entrant call must not succeed");
        assertEq(
            token.reentryReturn(),
            abi.encodeWithSelector(ReentrancyGuard.ReentrancyGuardReentrantCall.selector),
            "revert must be the reentrancy guard, not some other failure"
        );
    }

    // ---------- blacklist: one bad address must not block everyone ----------

    function test_blacklist_blockedMerchantWithdrawReverts_otherMerchantSucceeds() public {
        BlacklistUSDC token = new BlacklistUSDC();
        Checkout c = new Checkout(address(token), owner, TEST_FEE_BPS);

        _openAndPay(c, token, merchant, payer, 100e6);
        _openAndPay(c, token, merchant2, payer, 40e6);

        token.setBlocked(merchant, true);
        uint256 credit = c.merchantBalance(merchant);

        // the revert rolls back the whole withdraw, so the credit is NOT lost
        vm.expectRevert(abi.encodeWithSelector(BlacklistUSDC.Blocked.selector, merchant));
        vm.prank(merchant);
        c.withdraw();
        assertEq(c.merchantBalance(merchant), credit, "balance intact after blocked withdraw");
        assertEq(token.balanceOf(merchant), 0, "no USDC moved to blocked merchant");

        // ...but merchant2 and the owner are completely unaffected
        vm.prank(merchant2);
        c.withdraw();
        assertEq(token.balanceOf(merchant2), 40e6 - _fee(40e6), "merchant2 withdrew in full");

        vm.prank(owner);
        c.withdrawFees();
        assertEq(token.balanceOf(owner), _fee(100e6) + _fee(40e6), "owner withdrew all fees");
    }

    // ---------- reentrancy: the token attacks Checkout mid-transfer ----------

    /// @dev During `pay(id1)`'s transferFrom, the token tries to pay a second
    /// intent. Without the guard this would succeed (the token has funds and
    /// approval); with it, the inner call reverts with the guard error.
    function test_reentrant_reenterPayDuringPay_blocked() public {
        ReentrantUSDC token = new ReentrantUSDC();
        Checkout c = new Checkout(address(token), owner, TEST_FEE_BPS);
        token.setTarget(address(c));

        address tokenAddr = address(token); // the token contract itself is the payer
        uint256 id1 = _openIntent(c, merchant, 100e6);
        uint256 id2 = _openIntent(c, merchant, 50e6);

        token.mint(tokenAddr, 150e6);
        vm.prank(tokenAddr);
        token.approve(address(c), type(uint256).max);

        token.arm(abi.encodeWithSignature("pay(uint256)", id2));
        vm.prank(tokenAddr);
        c.pay(id1);

        _assertGuardBlocked(token);
        (, Checkout.Status s1,,,,) = c.intents(id1);
        (, Checkout.Status s2,,,,) = c.intents(id2);
        assertEq(uint256(s1), uint256(Checkout.Status.Paid), "outer pay succeeded");
        assertEq(uint256(s2), uint256(Checkout.Status.Created), "inner pay was blocked");
        assertEq(c.merchantBalance(merchant), 100e6 - _fee(100e6), "credited exactly once");
        assertEq(token.balanceOf(address(c)), 100e6, "Checkout holds only the outer payment");
    }
}
