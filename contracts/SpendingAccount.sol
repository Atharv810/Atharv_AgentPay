// SPDX-License-Identifier: MIT
pragma solidity ^0.8.13;

import {Checkout} from "./Checkout.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

contract SpendingAccount is ReentrancyGuard {
    using SafeERC20 for IERC20;

    address public immutable OWNER;
    address public agent;
    IERC20 public immutable USDC;
    Checkout public immutable CHECKOUT;
    uint256 public constant WINDOW = 24 hours;

    uint256 public perTxCap;
    uint256 public dailyLimit;
    mapping(address => bool) public isAllowed;
    bool public paused;

    uint256 public windowStart;
    uint256 public spentInWindow;

    // constructor
    error ZeroAddress();
    error TokenMismatch();

    // access control / state
    error NotOwner();
    error NotAgent();
    error AccountPaused();

    // intent problems
    error IntentNotFound();
    error InvalidStatus();
    error IntentExpired();

    // policy
    error MerchantNotAllowed(address merchant);
    error ExceedsPerTxCap(uint256 amount, uint256 cap);
    error DailyLimitExceeded(uint256 amount, uint256 remaining);

    // funds
    error InsufficientUSDC(uint256 available, uint256 needed);
    error ZeroAmount();

    event PaymentExecuted(uint256 indexed intentId, address indexed merchant, address indexed agent, uint256 amount);
    event PerTxCapUpdated(uint256 newCap);
    event DailyLimitUpdated(uint256 newLimit);
    event MerchantAllowlistUpdated(address indexed merchant, bool allowed);
    event Paused();
    event Unpaused();
    event AgentRevoked(address indexed oldAgent);
    event AgentSet(address indexed newAgent);
    event FundsWithdrawn(address indexed to, uint256 amount);

    modifier onlyOwner() {
        if (msg.sender != OWNER) {
            revert NotOwner();
        }
        _;
    }

    constructor(address usdc, Checkout ch, address owner, address _agent, uint256 pertxcap, uint256 dailylimit) {
        if (address(usdc) == address(0) || address(ch) == address(0) || owner == address(0) || _agent == address(0)) {
            revert ZeroAddress();
        }
        if (address(ch.USDC()) != usdc) {
            revert TokenMismatch();
        }
        USDC = IERC20(usdc);
        CHECKOUT = ch;
        OWNER = owner;
        agent = _agent;
        perTxCap = pertxcap;
        dailyLimit = dailylimit;
        paused = false;
        windowStart = 0;
        spentInWindow = 0;
    }

    function pay(uint256 intentId) external nonReentrant {
        if (msg.sender != agent) {
            revert NotAgent();
        }
        if (paused) {
            revert AccountPaused();
        }
        Checkout.Intent memory it = CHECKOUT.getIntent(intentId);
        if (it.status == Checkout.Status.None) {
            revert IntentNotFound();
        }
        if (it.status != Checkout.Status.Created) {
            revert InvalidStatus();
        }
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp >= it.expiry) {
            revert IntentExpired();
        }
        if (!isAllowed[it.merchant]) {
            revert MerchantNotAllowed(it.merchant);
        }
        if (it.amount > perTxCap) {
            revert ExceedsPerTxCap(it.amount, perTxCap);
        }
        // forge-lint: disable-next-line(block-timestamp)
        if (windowStart == 0 || block.timestamp >= windowStart + WINDOW) {
            windowStart = block.timestamp;
            spentInWindow = 0;
        }
        if (spentInWindow + it.amount > dailyLimit) {
            revert DailyLimitExceeded(it.amount, (dailyLimit < spentInWindow) ? 0 : dailyLimit - spentInWindow);
        }
        if (USDC.balanceOf(address(this)) < it.amount) {
            revert InsufficientUSDC(USDC.balanceOf(address(this)), it.amount);
        }
        spentInWindow += it.amount;
        USDC.forceApprove(address(CHECKOUT), it.amount);
        emit PaymentExecuted(intentId, it.merchant, agent, it.amount);
        CHECKOUT.pay(intentId);
    }

    function setPerTxCap(uint256 newCap) external onlyOwner {
        perTxCap = newCap;
        emit PerTxCapUpdated(newCap);
    }

    function setDailyLimit(uint256 newLimit) external onlyOwner {
        dailyLimit = newLimit;
        emit DailyLimitUpdated(newLimit);
    }

    function setAllowedMerchant(address merchant, bool allowed) external onlyOwner {
        if (merchant == address(0)) {
            revert ZeroAddress();
        }
        isAllowed[merchant] = allowed;
        emit MerchantAllowlistUpdated(merchant, allowed);
    }

    function pause() external onlyOwner {
        paused = true;
        emit Paused();
    }

    function unpause() external onlyOwner {
        paused = false;
        emit Unpaused();
    }

    function revokeAgent() external onlyOwner {
        emit AgentRevoked(agent);
        agent = address(0);
    }

    function setAgent(address newAgent) external onlyOwner {
        if (newAgent == address(0)) {
            revert ZeroAddress();
        }
        agent = newAgent;
        emit AgentSet(newAgent);
    }

    function withdraw(address to, uint256 amount) external nonReentrant onlyOwner {
        if (to == address(0)) {
            revert ZeroAddress();
        }
        if (amount == 0) {
            revert ZeroAmount();
        }
        if (USDC.balanceOf(address(this)) < amount) {
            revert InsufficientUSDC(USDC.balanceOf(address(this)), amount);
        }
        emit FundsWithdrawn(to, amount);
        USDC.safeTransfer(to, amount);
    }

    /// @notice USDC spent by the agent in the current 24-hour window.
    /// @dev Returns zero after the window expires, even before the next payment resets storage.
    function spentToday() external view returns (uint256) {
        // forge-lint: disable-next-line(block-timestamp)
        if (windowStart == 0 || block.timestamp >= windowStart + WINDOW) {
            return 0;
        }
        return spentInWindow;
    }

    /// @notice USDC the agent may still spend in the current window.
    /// @dev Saturates at zero if the owner lowered dailyLimit below current spend.
    function remainingToday() external view returns (uint256) {
        uint256 spent = 0;
        // forge-lint: disable-next-line(block-timestamp)
        if (windowStart != 0 && block.timestamp < windowStart + WINDOW) {
            spent = spentInWindow;
        }
        if (spent >= dailyLimit) {
            return 0;
        }
        return dailyLimit - spent;
    }
}
