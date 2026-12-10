// SPDX-License-Identifier: MIT
pragma solidity ^0.8.13;

contract Checkout {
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
    address public immutable USDC;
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

    constructor(address usdc, address owner, uint256 feeBps) {
        if (owner == address(0) || usdc == address(0)) {
            revert ZeroAddress();
        }
        if (feeBps > MAX_FEE_BPS) {
            revert FeeTooHigh();
        }
        OWNER = owner;
        USDC = usdc;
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
}
