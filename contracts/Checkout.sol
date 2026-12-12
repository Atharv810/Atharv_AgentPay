// SPDX-License-Identifier: MIT
pragma solidity ^0.8.13;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

contract Checkout is ReentrancyGuard {
    using SafeERC20 for IERC20;

    enum Status {
        None,
        Created,
        Paid,
        Cancelled
    }

    //merchant (20B) packs with status (1B)
    struct Intent {
        address merchant;
        Status status;
        uint256 expiry;
        address payer;
        uint256 amount;
        bytes32 ref;
    }

    uint256 public nextIntentId = 1;
    uint256 public protocolFees;

    mapping(uint256 => Intent) public intents;
    mapping(address => uint256) public merchantBalance;

    uint256 public constant MAX_FEE_BPS = 500;
    uint256 public constant MAX_LIFETIME = 24 hours;
    uint256 public constant MAX_AMOUNT = 1_000_000e6;

    address public immutable OWNER;
    IERC20 public immutable USDC;
    uint256 public immutable FEE_BPS;

    //constructor
    error ZeroAddress();
    error FeeTooHigh();

    //createIntent
    error ZeroAmount();
    error InvalidExpiry();
    error AmountTooLarge();
    event IntentCreated(
        uint256 indexed intentId, address indexed merchant, uint256 amount, uint256 expiry, bytes32 ref
    );

    error IntentNotFound();
    error InvalidStatus();
    error IntentExpired();
    event IntentPaid(
        uint256 indexed intentId, address indexed merchant, address indexed payer, uint256 amount, uint256 fee
    );

    error NotMerchant();
    error NotOwner();
    event IntentCancelled(uint256 indexed intentId, address indexed merchant);

    error NothingToWithdraw();
    event MerchantWithdrawn(address indexed merchant, uint256 amount);
    event FeesWithdrawn(address indexed owner, uint256 amount);

    constructor(address usdc, address owner, uint256 feeBps) {
        if (owner == address(0) || usdc == address(0)) {
            revert ZeroAddress();
        }
        if (feeBps > MAX_FEE_BPS) {
            revert FeeTooHigh();
        }
        OWNER = owner;
        USDC = IERC20(usdc);
        FEE_BPS = feeBps;
    }

    function createIntent(uint256 amount, uint256 expiry, bytes32 ref) external returns (uint256 intentId) {
        if (amount == 0) {
            revert ZeroAmount();
        }
        if (amount > MAX_AMOUNT) {
            revert AmountTooLarge();
        }
        // Expiry is coarse (minutes to hours), so small timestamp drift is acceptable.
        // forge-lint: disable-next-line(block-timestamp)
        if ((expiry <= block.timestamp || expiry > block.timestamp + MAX_LIFETIME)) {
            revert InvalidExpiry();
        }
        intentId = nextIntentId++;
        intents[intentId] = Intent({
            merchant: msg.sender, status: Status.Created, expiry: expiry, payer: address(0), amount: amount, ref: ref
        });
        emit IntentCreated(intentId, msg.sender, amount, expiry, ref);
    }

    function pay(uint256 intentId) external nonReentrant {
        Intent storage it = intents[intentId];
        if (it.status == Status.None) {
            revert IntentNotFound();
        }
        if (it.status != Status.Created) {
            revert InvalidStatus();
        }
        // Expiry is coarse (minutes to hours), so small timestamp drift is acceptable.
        // forge-lint: disable-next-line(block-timestamp)
        if (it.expiry <= block.timestamp) {
            revert IntentExpired();
        }
        uint256 fee = it.amount * FEE_BPS / 10_000;
        it.status = Status.Paid;
        it.payer = msg.sender;
        merchantBalance[it.merchant] += it.amount - fee;
        protocolFees += fee;
        emit IntentPaid(intentId, it.merchant, msg.sender, it.amount, fee);
        USDC.safeTransferFrom(msg.sender, address(this), it.amount);
    }

    function cancel(uint256 intentId) external {
        Intent storage it = intents[intentId];
        if (it.status == Status.None) {
            revert IntentNotFound();
        }
        if (msg.sender != it.merchant) {
            revert NotMerchant();
        }
        if (it.status != Status.Created) {
            revert InvalidStatus();
        }
        // Expiry is coarse (minutes to hours), so small timestamp drift is acceptable.
        // forge-lint: disable-next-line(block-timestamp)
        if (it.expiry <= block.timestamp) {
            revert IntentExpired();
        }
        it.status = Status.Cancelled;
        emit IntentCancelled(intentId, it.merchant);
    }

    function withdraw() external nonReentrant {
        if (merchantBalance[msg.sender] == 0) {
            revert NothingToWithdraw();
        }
        uint256 amount = merchantBalance[msg.sender];
        merchantBalance[msg.sender] = 0;
        emit MerchantWithdrawn(msg.sender, amount);
        USDC.safeTransfer(msg.sender, amount);
    }

    function withdrawFees() external nonReentrant {
        if (msg.sender != OWNER) {
            revert NotOwner();
        }
        if (protocolFees == 0) {
            revert NothingToWithdraw();
        }
        uint256 amount = protocolFees;
        protocolFees = 0;
        emit FeesWithdrawn(OWNER, amount);
        USDC.safeTransfer(OWNER, amount);
    }

    function getIntent(uint256 intentId) external view returns (Intent memory) {
        return intents[intentId];
    }

    function isPayable(uint256 intentId) external view returns (bool) {
        Intent storage it = intents[intentId];
        // forge-lint: disable-next-line(block-timestamp)
        return it.status == Status.Created && block.timestamp < it.expiry;
    }
}
