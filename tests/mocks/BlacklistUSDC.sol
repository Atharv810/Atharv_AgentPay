// SPDX-License-Identifier: MIT
pragma solidity ^0.8.13;

import {MockUSDC} from "../../contracts/MockUSDC.sol";

/// @notice Mock USDC that can blacklist addresses, mimicking Circle USDC behaviour
/// where a blacklisted address cannot send or receive tokens via transfer/transferFrom.
/// Mints (`from == address(0)`) are exempt so tests can fund an address before
/// blacklisting it, and so setup code never trips the blacklist accidentally.
contract BlacklistUSDC is MockUSDC {
    mapping(address => bool) public blocked;

    error Blocked(address who);

    function setBlocked(address who, bool isBlocked) external {
        blocked[who] = isBlocked;
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0)) {
            if (blocked[from]) revert Blocked(from);
            if (blocked[to]) revert Blocked(to);
        }
        super._update(from, to, value);
    }
}
