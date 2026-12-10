// SPDX-License-Identifier: MIT
pragma solidity ^0.8.13;

import {Test} from "forge-std/Test.sol";
import {Checkout} from "../contracts/Checkout.sol";
import {MockUSDC} from "../contracts/MockUSDC.sol";

contract CheckoutTest is Test {
    Checkout public checkout;
    MockUSDC public usdc;

    address public owner = makeAddr("owner");
    address public merchant = makeAddr("merchant");

    bytes32 constant REF = bytes32("order-1");

    function setUp() public {
        vm.warp(1_700_000_000); // realistic time, so "now - 1" is safe
        usdc = new MockUSDC();
        checkout = new Checkout(address(usdc), owner, 30);
    }

    function _assertIntent(
        uint256 id,
        address merchant_,
        Checkout.Status status_,
        uint256 expiry_,
        address payer_,
        uint256 amount_,
        bytes32 ref_) internal view {
        (address m, Checkout.Status s, uint256 e, address p, uint256 a, bytes32 r) = checkout.intents(id);
        assertEq(m, merchant_);
        assertEq(uint256(s), uint256(status_));
        assertEq(e, expiry_);
        assertEq(p, payer_);
        assertEq(a, amount_);
        assertEq(r, ref_);
    }

    function test_createIntent_storesCorrectFields() public {
        uint256 amount = 1e6;
        uint256 expiry = block.timestamp + 1 hours;

        vm.prank(merchant);
        uint256 id = checkout.createIntent(amount, expiry, REF);

        assertEq(id, 1);
        assertEq(checkout.nextIntentId(), 2);

        _assertIntent(id, merchant, Checkout.Status.Created, expiry, address(0), amount, REF);
    }

    function test_createIntent_emitsEvent() public {
        uint256 amount = 1e6;
        uint256 expiry = block.timestamp + 1 hours;

        // check topic1 (intentId), topic2 (merchant), no topic3, and the data
        vm.expectEmit(true, true, false, true);
        emit Checkout.IntentCreated(1, merchant, amount, expiry, REF);

        vm.prank(merchant);
        checkout.createIntent(amount, expiry, REF);
    }
    // ---------- createIntent: reverts ----------

    function test_createIntent_revertsOnZeroAmount() public {
        vm.expectRevert(Checkout.ZeroAmount.selector);
        vm.prank(merchant);
        checkout.createIntent(0, block.timestamp + 1 hours, REF);
    }

    function test_createIntent_revertsOnAmountTooLarge() public {
        uint256 tooBig = checkout.MAX_AMOUNT() + 1; // read first because checkout.MAX_AMOUNT is an external call, and prank would get wasted on it if included in the createIntent parameters.
        uint256 expiry = block.timestamp + 1 hours;

        vm.expectRevert(Checkout.AmountTooLarge.selector);
        vm.prank(merchant);
        checkout.createIntent(tooBig, expiry, REF);
    }

    function test_createIntent_revertsWhenExpiryIsNow() public {
        vm.expectRevert(Checkout.InvalidExpiry.selector);
        vm.prank(merchant);
        checkout.createIntent(1e6, block.timestamp, REF); //decision - invalid at second of expiry
    }

    function test_createIntent_revertsWhenExpiryInPast() public {
        vm.expectRevert(Checkout.InvalidExpiry.selector);
        vm.prank(merchant);
        checkout.createIntent(1e6, block.timestamp - 1, REF); // safe because setUp warped or else underflow would occur
    }

    function test_createIntent_revertsWhenExpiryBeyondMaxLifetime() public {
        uint256 tooFar = block.timestamp + checkout.MAX_LIFETIME() + 1; // read first

        vm.expectRevert(Checkout.InvalidExpiry.selector);
        vm.prank(merchant);
        checkout.createIntent(1e6, tooFar, REF);
    }

    // ---------- createIntent: boundaries that must succeed ----------

    function test_createIntent_succeedsAtMaxAmountAndMaxLifetime() public {
        uint256 maxAmount = checkout.MAX_AMOUNT();
        uint256 maxExpiry = block.timestamp + checkout.MAX_LIFETIME();

        vm.prank(merchant);
        uint256 id = checkout.createIntent(maxAmount, maxExpiry, REF);

        _assertIntent(id, merchant, Checkout.Status.Created, maxExpiry, address(0), maxAmount, REF);
    }

    // ---------- constructor ----------

    function test_constructor_setsImmutables() public view {
        assertEq(checkout.USDC(), address(usdc));
        assertEq(checkout.OWNER(), owner);
        assertEq(checkout.FEE_BPS(), 30);
    }

    function test_constructor_revertsOnZeroAddress() public {
        vm.expectRevert(Checkout.ZeroAddress.selector);
        new Checkout(address(0), owner, 30);

        vm.expectRevert(Checkout.ZeroAddress.selector);
        new Checkout(address(usdc), address(0), 30);
    }

    function test_constructor_feeCap() public {
        uint256 cap = checkout.MAX_FEE_BPS(); // read first

        new Checkout(address(usdc), owner, cap); // exactly at the cap: succeeds

        vm.expectRevert(Checkout.FeeTooHigh.selector);
        new Checkout(address(usdc), owner, cap + 1); // above the cap: reverts
    }

    function test_CreateTwoIntentsThatDontOverWrite() public {
        uint256 expiry = block.timestamp + 1 hours;
        bytes32 REF2 = bytes32("order-2");
        address merchant2 = makeAddr("merchant2");
        vm.prank(merchant2);
        uint256 id1 = checkout.createIntent(50e6, expiry, REF);
        vm.prank(merchant);
        uint256 id2 = checkout.createIntent(25e6, expiry + 1 hours, REF2);

        assertEq(id1, 1);
        assertEq(id2, 2);
        _assertIntent(id1, merchant2, Checkout.Status.Created, expiry, address(0), 50e6, REF);
        _assertIntent(id2, merchant, Checkout.Status.Created, expiry + 1 hours, address(0), 25e6, REF2);
    }

    function testFuzz_createIntent_validInputs(address caller, uint256 amount, uint256 offset) public {
        amount = bound(amount, 1, checkout.MAX_AMOUNT());
        offset = bound(offset, 1, checkout.MAX_LIFETIME());
        uint256 expiry = block.timestamp + offset;
        vm.assume(caller != address(0));
        vm.prank(caller);
        uint256 id = checkout.createIntent(amount, expiry, REF);
        _assertIntent(id, caller, Checkout.Status.Created, expiry, address(0), amount, REF);
    }
}
