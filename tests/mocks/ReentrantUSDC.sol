// SPDX-License-Identifier: MIT
pragma solidity ^0.8.13;

import {MockUSDC} from "../../contracts/MockUSDC.sol";

/// @notice Malicious token that, mid-transfer, tries to re-enter the Checkout
/// contract with pre-armed calldata and records whether the re-entry succeeded
/// and what it reverted with.
///
/// Fires only on transfers that involve the target (Checkout), which is exactly
/// the transfers Checkout initiates: `transferFrom` in `pay` and `safeTransfer`
/// out in `withdraw`/`withdrawFees`. Plain mints/transfers between EOAs do not fire it.
/// `armed` is cleared BEFORE the callback so the callback's own token transfers
/// cannot recurse forever.
contract ReentrantUSDC is MockUSDC {
    address public target; // the Checkout
    bytes public attackData; // calldata to fire, e.g. abi.encodeWithSignature("withdraw()")
    bool public armed;
    bool public reentrySucceeded;
    bytes public reentryReturn; // so the test can check WHICH error came back

    function setTarget(address t) external {
        target = t;
    }

    function arm(bytes calldata data) external {
        attackData = data;
        armed = true;
        reentrySucceeded = false;
        reentryReturn = "";
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (!armed) return;
        if (from != target && to != target) return; // only Checkout's own transfers
        armed = false; // clear FIRST, or this recurses forever
        (bool ok, bytes memory ret) = target.call(attackData);
        reentrySucceeded = ok;
        reentryReturn = ret;
    }
}
