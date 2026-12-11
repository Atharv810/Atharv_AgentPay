// SPDX-License-Identifier: MIT
pragma solidity ^0.8.13;

import {Test} from "forge-std/Test.sol";
import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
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
        bytes32 ref_
    ) internal view {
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
        assertEq(address(checkout.USDC()), address(usdc));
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

    // ---------- pay: helpers ----------

    /// @dev mints `amount` to `who` and lets Checkout pull it
    function _fundAndApprove(address who, uint256 amount) internal {
        usdc.mint(who, amount);
        vm.prank(who);
        usdc.approve(address(checkout), type(uint256).max); //because checkout call transferFrom(payer, address(checkout), amount) hence it needs approval
    }

    function _openIntent(address merchant_, uint256 amount, uint256 expiry_) internal returns (uint256 id) {
        vm.prank(merchant_);
        id = checkout.createIntent(amount, expiry_, REF);
    }

    // ---------- pay: happy path ----------

    function test_pay_happyPath() public {
        uint256 amount = 100e6;
        uint256 expiry = block.timestamp + 1 hours;
        uint256 fee = amount * 30 / 10_000; // test fee is 30 bps
        address payer = makeAddr("payer");

        uint256 id = _openIntent(merchant, amount, expiry);
        _fundAndApprove(payer, amount);

        vm.prank(payer);
        checkout.pay(id);

        // intent updated: Paid, payer recorded
        _assertIntent(id, merchant, Checkout.Status.Paid, expiry, payer, amount, REF);

        // money split: payer pays `amount`, merchant gets amount - fee, protocol gets fee
        assertEq(checkout.merchantBalance(merchant), amount - fee);
        assertEq(checkout.protocolFees(), fee);
        assertEq(checkout.merchantBalance(merchant) + checkout.protocolFees(), amount);

        // USDC actually moved: Checkout holds it, payer spent it
        assertEq(usdc.balanceOf(address(checkout)), amount);
        assertEq(usdc.balanceOf(payer), 0);
    }

    function test_pay_emitsIntentPaid() public {
        uint256 amount = 100e6;
        uint256 expiry = block.timestamp + 1 hours;
        uint256 fee = amount * 30 / 10_000;
        address payer = makeAddr("payer");

        uint256 id = _openIntent(merchant, amount, expiry);
        _fundAndApprove(payer, amount);

        vm.expectEmit(true, true, true, true);
        emit Checkout.IntentPaid(id, merchant, payer, amount, fee);

        vm.prank(payer);
        checkout.pay(id);
    }

    // ---------- pay: expiry boundary (vm.warp) ----------

    function test_pay_succeedsOneSecondBeforeExpiry() public {
        uint256 amount = 10e6;
        uint256 expiry = vm.getBlockTimestamp() + 1 hours;
        address payer = makeAddr("payer");

        uint256 id = _openIntent(merchant, amount, expiry);
        _fundAndApprove(payer, amount);

        vm.warp(expiry - 1);
        vm.prank(payer);
        checkout.pay(id);

        _assertIntent(id, merchant, Checkout.Status.Paid, expiry, payer, amount, REF);
    }

    function test_pay_revertsAtExactExpiry() public {
        uint256 amount = 10e6;
        uint256 expiry = vm.getBlockTimestamp() + 1 hours;
        address payer = makeAddr("payer");

        uint256 id = _openIntent(merchant, amount, expiry);
        _fundAndApprove(payer, amount);

        vm.warp(expiry);
        vm.expectRevert(Checkout.IntentExpired.selector);
        vm.prank(payer);
        checkout.pay(id);

        _assertIntent(id, merchant, Checkout.Status.Created, expiry, address(0), amount, REF);
        assertEq(usdc.balanceOf(payer), amount);
    }

    function test_pay_revertsAfterExpiry() public {
        uint256 amount = 10e6;
        uint256 expiry = vm.getBlockTimestamp() + 1 hours;
        address payer = makeAddr("payer");

        uint256 id = _openIntent(merchant, amount, expiry);
        _fundAndApprove(payer, amount);

        vm.warp(expiry + 1);
        vm.expectRevert(Checkout.IntentExpired.selector);
        vm.prank(payer);
        checkout.pay(id);

        _assertIntent(id, merchant, Checkout.Status.Created, expiry, address(0), amount, REF);
    }

    // ---------- pay: failures ----------

    function test_pay_revertsOnDoublePay() public {
        uint256 amount = 100e6;
        uint256 expiry = block.timestamp + 1 hours;
        uint256 fee = amount * 30 / 10_000;
        address payer = makeAddr("payer");
        address payer2 = makeAddr("payer2");

        uint256 id = _openIntent(merchant, amount, expiry);
        _fundAndApprove(payer, amount);
        vm.prank(payer);
        checkout.pay(id);

        _fundAndApprove(payer2, amount);
        vm.expectRevert(Checkout.InvalidStatus.selector);
        vm.prank(payer2);
        checkout.pay(id);

        // second payment changed nothing
        assertEq(checkout.merchantBalance(merchant), amount - fee);
        assertEq(checkout.protocolFees(), fee);
        assertEq(usdc.balanceOf(payer2), amount);
        _assertIntent(id, merchant, Checkout.Status.Paid, expiry, payer, amount, REF);
    }

    function test_pay_revertsOnCancelledIntent() public {
        uint256 amount = 100e6;
        uint256 expiry = block.timestamp + 1 hours;
        address payer = makeAddr("payer");

        uint256 id = _openIntent(merchant, amount, expiry);
        vm.prank(merchant);
        checkout.cancel(id);

        _fundAndApprove(payer, amount);
        vm.expectRevert(Checkout.InvalidStatus.selector);
        vm.prank(payer);
        checkout.pay(id);

        // nothing moved, payer keeps their USDC
        _assertIntent(id, merchant, Checkout.Status.Cancelled, expiry, address(0), amount, REF);
        assertEq(checkout.merchantBalance(merchant), 0);
        assertEq(checkout.protocolFees(), 0);
        assertEq(usdc.balanceOf(payer), amount);
        assertEq(usdc.balanceOf(address(checkout)), 0);
    }

    function test_pay_revertsOnNonexistentId() public {
        address payer = makeAddr("payer");
        uint256 unknownId = checkout.nextIntentId(); // read first: a call here would eat the prank

        // id 0 is never handed out (nextIntentId starts at 1)
        vm.expectRevert(Checkout.IntentNotFound.selector);
        vm.prank(payer);
        checkout.pay(0);

        // an id that has not been created yet
        vm.expectRevert(Checkout.IntentNotFound.selector);
        vm.prank(payer);
        checkout.pay(unknownId);

        assertEq(checkout.merchantBalance(merchant), 0);
        assertEq(checkout.protocolFees(), 0);
        assertEq(usdc.balanceOf(address(checkout)), 0);
    }

    function test_pay_revertsOnInsufficientAllowance() public {
        uint256 amount = 100e6;
        uint256 expiry = block.timestamp + 1 hours;
        address payer = makeAddr("payer");

        uint256 id = _openIntent(merchant, amount, expiry);
        usdc.mint(payer, amount);
        vm.prank(payer);
        usdc.approve(address(checkout), amount - 1);

        vm.expectRevert(
            abi.encodeWithSelector(
                IERC20Errors.ERC20InsufficientAllowance.selector, address(checkout), amount - 1, amount
            )
        );
        vm.prank(payer);
        checkout.pay(id);

        // reverted: intent still Created, nothing credited, nothing moved
        _assertIntent(id, merchant, Checkout.Status.Created, expiry, address(0), amount, REF);
        assertEq(checkout.merchantBalance(merchant), 0);
        assertEq(checkout.protocolFees(), 0);
        assertEq(usdc.balanceOf(address(checkout)), 0);
        assertEq(usdc.balanceOf(payer), amount);
    }

    function test_pay_revertsOnInsufficientBalance() public {
        uint256 amount = 100e6;
        uint256 expiry = block.timestamp + 1 hours;
        address payer = makeAddr("payer");

        uint256 id = _openIntent(merchant, amount, expiry);
        usdc.mint(payer, amount - 1);
        vm.prank(payer);
        usdc.approve(address(checkout), type(uint256).max);

        vm.expectRevert(
            abi.encodeWithSelector(IERC20Errors.ERC20InsufficientBalance.selector, payer, amount - 1, amount)
        );
        vm.prank(payer);
        checkout.pay(id);

        // reverted: intent still Created, nothing credited, nothing moved
        _assertIntent(id, merchant, Checkout.Status.Created, expiry, address(0), amount, REF);
        assertEq(checkout.merchantBalance(merchant), 0);
        assertEq(checkout.protocolFees(), 0);
        assertEq(usdc.balanceOf(address(checkout)), 0);
        assertEq(usdc.balanceOf(payer), amount - 1);
    }

    // ---------- pay: fee rounding ----------

    function test_pay_feeRoundsDown() public {
        uint256 expiry = block.timestamp + 1 hours;
        address payer = makeAddr("payer");

        uint256[3] memory amounts = [uint256(1), uint256(999), uint256(1_000_001)];
        uint256[3] memory expectedFees = [uint256(0), uint256(2), uint256(3000)]; // amount * 30 / 10_000, floored

        uint256 feeAccum;
        uint256 creditAccum;
        uint256 paidAccum;

        for (uint256 i = 0; i < amounts.length; i++) {
            uint256 id = _openIntent(merchant, amounts[i], expiry);
            _fundAndApprove(payer, amounts[i]);

            vm.prank(payer);
            checkout.pay(id);

            feeAccum += expectedFees[i];
            creditAccum += amounts[i] - expectedFees[i];
            paidAccum += amounts[i];

            assertEq(checkout.protocolFees(), feeAccum, "protocol fee");
            assertEq(checkout.merchantBalance(merchant), creditAccum, "merchant credit");
            assertEq(checkout.protocolFees() + checkout.merchantBalance(merchant), paidAccum, "fee + credit == paid");
        }
    }

    function test_pay_zeroFeeBpsCreditsFullAmount() public {
        Checkout zeroFeeCheckout = new Checkout(address(usdc), owner, 0);
        uint256 amount = 5e6;
        uint256 expiry = block.timestamp + 1 hours;
        address payer = makeAddr("payer");

        vm.prank(merchant);
        uint256 id = zeroFeeCheckout.createIntent(amount, expiry, REF);

        usdc.mint(payer, amount);
        vm.prank(payer);
        usdc.approve(address(zeroFeeCheckout), amount);

        vm.prank(payer);
        zeroFeeCheckout.pay(id);

        assertEq(zeroFeeCheckout.protocolFees(), 0);
        assertEq(zeroFeeCheckout.merchantBalance(merchant), amount);
        assertEq(usdc.balanceOf(address(zeroFeeCheckout)), amount);
    }

    // ---------- pay: fuzz ----------

    function testFuzz_pay_feeSplit(uint256 amount, uint256 feeBps) public {
        amount = bound(amount, 1, checkout.MAX_AMOUNT());
        feeBps = bound(feeBps, 0, checkout.MAX_FEE_BPS());

        Checkout fuzzCheckout = new Checkout(address(usdc), owner, feeBps);
        address payer = makeAddr("fuzzPayer");
        uint256 expiry = block.timestamp + 1 hours;

        vm.prank(merchant);
        uint256 id = fuzzCheckout.createIntent(amount, expiry, REF);

        usdc.mint(payer, amount);
        vm.prank(payer);
        usdc.approve(address(fuzzCheckout), amount);

        vm.prank(payer);
        fuzzCheckout.pay(id);

        uint256 fee = amount * feeBps / 10_000;

        assertEq(fuzzCheckout.protocolFees(), fee, "fee");
        assertEq(fuzzCheckout.merchantBalance(merchant), amount - fee, "merchant credit");
        assertEq(fuzzCheckout.protocolFees() + fuzzCheckout.merchantBalance(merchant), amount, "split sums to amount");
        assertLe(fee, amount, "fee never exceeds amount");
        assertEq(usdc.balanceOf(address(fuzzCheckout)), amount, "checkout holds the payment");
    }

    // ---------- cancel: happy path ----------

    function test_cancel_happyPath() public {
        uint256 amount = 50e6;
        uint256 expiry = block.timestamp + 1 hours;

        uint256 id = _openIntent(merchant, amount, expiry);

        vm.prank(merchant);
        checkout.cancel(id);

        // only status changes: payer stays zero, amount/expiry/ref are untouched
        _assertIntent(id, merchant, Checkout.Status.Cancelled, expiry, address(0), amount, REF);

        // no USDC moves on cancel
        assertEq(checkout.merchantBalance(merchant), 0);
        assertEq(checkout.protocolFees(), 0);
        assertEq(usdc.balanceOf(address(checkout)), 0);
    }

    function test_cancel_emitsIntentCancelled() public {
        uint256 amount = 50e6;
        uint256 expiry = block.timestamp + 1 hours;

        uint256 id = _openIntent(merchant, amount, expiry);

        vm.expectEmit(true, true, false, true);
        emit Checkout.IntentCancelled(id, merchant);

        vm.prank(merchant);
        checkout.cancel(id);
    }

    function test_cancel_ValidBeforeExpiry() public {
        uint256 amount = 50e6;
        uint256 expiry = vm.getBlockTimestamp() + 1 hours;

        uint256 id = _openIntent(merchant, amount, expiry);

        vm.warp(expiry - 1);
        vm.prank(merchant);
        checkout.cancel(id);

        _assertIntent(id, merchant, Checkout.Status.Cancelled, expiry, address(0), 50e6, REF);
    }

    // ---------- cancel: failures ----------

    function test_cancel_revertsWhenCallerIsNotMerchant() public {
        uint256 amount = 50e6;
        uint256 expiry = block.timestamp + 1 hours;
        address stranger = makeAddr("stranger");

        uint256 id = _openIntent(merchant, amount, expiry);

        vm.expectRevert(Checkout.NotMerchant.selector);
        vm.prank(stranger);
        checkout.cancel(id);

        _assertIntent(id, merchant, Checkout.Status.Created, expiry, address(0), amount, REF);
    }

    function test_cancel_revertsOnNonexistentId() public {
        uint256 unknownId = checkout.nextIntentId(); // read first: a call here would eat the prank

        vm.expectRevert(Checkout.IntentNotFound.selector);
        vm.prank(merchant);
        checkout.cancel(0);

        vm.expectRevert(Checkout.IntentNotFound.selector);
        vm.prank(merchant);
        checkout.cancel(unknownId);
    }

    function test_cancel_revertsOnAlreadyCancelled() public {
        uint256 amount = 50e6;
        uint256 expiry = block.timestamp + 1 hours;

        uint256 id = _openIntent(merchant, amount, expiry);
        vm.prank(merchant);
        checkout.cancel(id);

        vm.expectRevert(Checkout.InvalidStatus.selector);
        vm.prank(merchant);
        checkout.cancel(id);

        _assertIntent(id, merchant, Checkout.Status.Cancelled, expiry, address(0), amount, REF);
    }

    function test_cancel_revertsOnPaidIntent() public {
        uint256 amount = 50e6;
        uint256 expiry = block.timestamp + 1 hours;
        address payer = makeAddr("payer");

        uint256 id = _openIntent(merchant, amount, expiry);
        _fundAndApprove(payer, amount);
        vm.prank(payer);
        checkout.pay(id);

        vm.expectRevert(Checkout.InvalidStatus.selector);
        vm.prank(merchant);
        checkout.cancel(id);

        _assertIntent(id, merchant, Checkout.Status.Paid, expiry, payer, amount, REF);
    }

    function test_cancel_revertsAtExactExpiry() public {
        uint256 amount = 50e6;
        uint256 expiry = vm.getBlockTimestamp() + 1 hours;

        uint256 id = _openIntent(merchant, amount, expiry);

        vm.warp(expiry);
        vm.expectRevert(Checkout.IntentExpired.selector);
        vm.prank(merchant);
        checkout.cancel(id);

        _assertIntent(id, merchant, Checkout.Status.Created, expiry, address(0), amount, REF);
    }

    function test_cancel_revertsAfterExpiry() public {
        uint256 amount = 50e6;
        uint256 expiry = vm.getBlockTimestamp() + 1 hours;

        uint256 id = _openIntent(merchant, amount, expiry);

        vm.warp(expiry + 1);
        vm.expectRevert(Checkout.IntentExpired.selector);
        vm.prank(merchant);
        checkout.cancel(id);

        _assertIntent(id, merchant, Checkout.Status.Created, expiry, address(0), amount, REF);
    }

    /// @dev check order: caller identity is checked before status,
    /// so a non-merchant on a paid intent gets NotMerchant, not InvalidStatus
    function test_cancel_checkOrder_notMerchantBeforeInvalidStatus() public {
        uint256 amount = 50e6;
        uint256 expiry = block.timestamp + 1 hours;
        address payer = makeAddr("payer");
        address stranger = makeAddr("stranger");

        uint256 id = _openIntent(merchant, amount, expiry);
        _fundAndApprove(payer, amount);
        vm.prank(payer);
        checkout.pay(id);

        vm.expectRevert(Checkout.NotMerchant.selector);
        vm.prank(stranger);
        checkout.cancel(id);
    }
}
