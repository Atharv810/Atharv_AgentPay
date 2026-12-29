import dotenv from "dotenv";
import path from "path";
import {
    createPublicClient,
    createWalletClient,
    http,
    parseAbi,
    formatUnits,
    formatEther,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry, baseSepolia } from "viem/chains";
import {
    DEFAULT_MAX_GAS_LIMIT,
    payWithSimulation,
    compareReceipt,
    decodeViemError,
    type SimulationResult,
} from "./simulation";

dotenv.config({ path: path.resolve(__dirname, "../.env") });

const RPC_URL = process.env.RPC_URL || "http://127.0.0.1:8545";
const SERVER_URL = process.env.SERVER_URL || "http://localhost:3001";
const USDC_ADDRESS = process.env.USDC_ADDRESS as `0x${string}`;
const SPENDING_ACCOUNT_ADDRESS = process.env.SPENDING_ACCOUNT_ADDRESS as `0x${string}`;
const AGENT_KEY = process.env.AGENT_PRIVATE_KEY as `0x${string}`;
const CHECKOUT_ADDRESS = process.env.CHECKOUT_ADDRESS as `0x${string}`;

// Configurable gas ceiling for the Option B pre-send simulation (default 500k).
const MAX_GAS_LIMIT = process.env.AGENT_MAX_GAS_LIMIT
    ? BigInt(process.env.AGENT_MAX_GAS_LIMIT)
    : DEFAULT_MAX_GAS_LIMIT;

const chain = RPC_URL.includes("127.0.0.1") || RPC_URL.includes("localhost") ? foundry : baseSepolia;

const spendingAccountAbi = parseAbi([
    "function pay(uint256 intentId) external",
    "error NotAgent()",
    "error AccountPaused()",
    "error IntentNotFound()",
    "error InvalidStatus()",
    "error IntentExpired()",
    "error MerchantNotAllowed(address merchant)",
    "error ExceedsPerTxCap(uint256 amount, uint256 cap)",
    "error DailyLimitExceeded(uint256 amount, uint256 remaining)",
    "error InsufficientUSDC(uint256 available, uint256 needed)",
]);

const publicClient = createPublicClient({
    chain,
    transport: http(RPC_URL),
});

const agentAccount = privateKeyToAccount(AGENT_KEY);
const agentWallet = createWalletClient({
    account: agentAccount,
    chain,
    transport: http(RPC_URL),
});

const erc20Abi = parseAbi([
    "function balanceOf(address owner) external view returns (uint256)",
]);

const checkoutViewAbi = parseAbi([
    "function getIntent(uint256 intentId) external view returns ((address merchant, uint8 status, uint256 expiry, address payer, uint256 amount, bytes32 ref))",
]);

// Structured step format returned to server/index.ts so React can display the Live Activity Feed
export interface ActivityStep {
    step: string;
    message: string;
    txHash?: string;
    status: "info" | "success" | "error";
    timestamp: number;
}

export interface PurchaseResult {
    success: boolean;
    steps: ActivityStep[];
    intentId?: string;
    data?: unknown;
    error?: string;
    simulation?: SimulationResult;
}

function formatErr(err: any): string {
    return decodeViemError(err).message;
}

export async function purchaseItem(
    itemId: string,
    forceExpired = false,
    onStep?: (step: ActivityStep) => void
): Promise<PurchaseResult> {
    const steps: ActivityStep[] = [];

    // Logs to terminal, stores for the final result, and optionally emits live (for SSE).
    const logStep = (
        step: string,
        message: string,
        status: "info" | "success" | "error" = "info",
        txHash?: string
    ) => {
        const entry: ActivityStep = { step, message, status, txHash, timestamp: Date.now() };
        console.log(`[${step}] ${message}${txHash ? ` (tx: ${txHash})` : ""}`);
        steps.push(entry);
        onStep?.(entry);
    };

    logStep("START", `=== Agent Starting Purchase: '${itemId}' === (Agent: ${agentAccount.address})`);

    // 1. Append ?expired=true if testing the expired intent scenario or Request protected endpoint
    const url = forceExpired
        ? `${SERVER_URL}/api/buy/${itemId}?expired=true`
        : `${SERVER_URL}/api/buy/${itemId}`;

    console.log(`[1] Requesting ${url}...`);

    const initialRes = await fetch(url);

    if (initialRes.status !== 402) {
        const body = await initialRes.json();
        const errMsg = `Unexpected response (${initialRes.status}): ${JSON.stringify(body)}`;
        logStep("ERROR", errMsg, "error");
        return { success: false, steps, error: errMsg };
    }

    const intentData = await initialRes.json();

    // 2. If testing expiry, wait 6 seconds so the 5-second intent expires on-chain
    if (forceExpired) {
        logStep("WAIT_EXPIRY", "Waiting 6 seconds for the 5-second intent to expire...", "info");
        await new Promise((resolve) => setTimeout(resolve, 6000));
    }

    const intentId = BigInt(intentData.intentId);
    const amount = BigInt(intentData.amount);

    logStep(
        "402_RECEIVED",
        `Received HTTP 402 Payment Required — Intent #${intentId} (${formatUnits(amount, 6)} USDC) from ${intentData.merchant}`,
        "info",
        intentData.createTxHash
    );

    // 3. Pre-flight budget & gas checks
    const [ethBalance, accountUsdcBalance] = await Promise.all([
        publicClient.getBalance({ address: agentAccount.address }),
        publicClient.readContract({
            address: USDC_ADDRESS,
            abi: erc20Abi,
            functionName: "balanceOf",
            args: [SPENDING_ACCOUNT_ADDRESS],
        }),
    ]);

    logStep(
        "PREFLIGHT_CHECK",
        `Pre-flight Check — Gas: ${formatEther(ethBalance)} ETH | SpendingAccount USDC: ${formatUnits(accountUsdcBalance, 6)} USDC`,
        "info"
    );

    // Return an error result instead of process.exit(1) so importing into server/index.ts never crashes the server
    if (ethBalance < 100_000_000_000_000n) {
        const errMsg = "[ABORT] Insufficient ETH for gas.";
        logStep("ABORT", errMsg, "error");
        return { success: false, steps, intentId: intentId.toString(), error: errMsg };
    }

    if (accountUsdcBalance < amount) {
        const errMsg = `[ABORT] Insufficient USDC in SpendingAccount (Have: ${formatUnits(accountUsdcBalance, 6)}, Need: ${formatUnits(amount, 6)}).`;
        logStep("ABORT", errMsg, "error");
        return { success: false, steps, intentId: intentId.toString(), error: errMsg };
    }

    // 3b. Option B — simulate before paying:
    //     eth_call simulation + gas estimation + gas-limit/USDC/ETH checks.
    //     Failure reverts are decoded into readable messages and nothing is sent.
    logStep(
        "SIMULATION",
        `Simulating SpendingAccount.pay(${intentId}) with eth_call + gas estimation (gas limit ${MAX_GAS_LIMIT})...`,
        "info"
    );

    try {
        const { simulation, sent, txHash } = await payWithSimulation({
            publicClient,
            spendingAccount: SPENDING_ACCOUNT_ADDRESS,
            abi: spendingAccountAbi,
            account: agentAccount,
            intentId,
            usdcAddress: USDC_ADDRESS,
            amount,
            maxGasLimit: MAX_GAS_LIMIT,
            send: () =>
                agentWallet.writeContract({
                    address: SPENDING_ACCOUNT_ADDRESS,
                    abi: spendingAccountAbi,
                    functionName: "pay",
                    args: [intentId],
                }),
        });

        if (!simulation.ok || !sent || !txHash) {
            const reason = simulation.errorMessage ?? "Simulation failed";
            logStep(
                "SIMULATION_REJECTED",
                `Simulation aborted before sending: ${reason}`,
                "error"
            );
            return {
                success: false,
                steps,
                intentId: intentId.toString(),
                error: reason,
                simulation,
            };
        }

        logStep(
            "SIMULATION",
            `Simulation succeeded — estimated gas ${simulation.gasEstimate} (limit ${MAX_GAS_LIMIT}), ` +
                `max gas cost ${formatEther(simulation.gasCostWei ?? 0n)} ETH, ` +
                `SpendingAccount USDC ${formatUnits(simulation.usdcBalance ?? 0n, 6)}`,
            "success"
        );

        const payTxHash = txHash;
        logStep(
            "PAYMENT_TX",
            `Sending SpendingAccount.pay(${intentId}) transaction: ${payTxHash}`,
            "info",
            payTxHash
        );

        const receipt = await publicClient.waitForTransactionReceipt({ hash: payTxHash });
        if (receipt.status !== "success") {
            const errMsg = `Payment transaction reverted on-chain (status: ${receipt.status}), despite a successful simulation.`;
            logStep("PAYMENT_REVERTED", errMsg, "error", payTxHash);
            return {
                success: false,
                steps,
                intentId: intentId.toString(),
                error: errMsg,
                simulation,
            };
        }

        logStep(
            "PAYMENT_CONFIRMED",
            `Payment Confirmed! Tx Hash: ${payTxHash} (Status: ${receipt.status})`,
            "success",
            payTxHash
        );

        // Compare the simulated result with the actual receipt + on-chain effect.
        let actualStatus: bigint | undefined;
        try {
            const it = await publicClient.readContract({
                address: CHECKOUT_ADDRESS,
                abi: checkoutViewAbi,
                functionName: "getIntent",
                args: [intentId],
            });
            actualStatus = BigInt((it as { status: number }).status);
        } catch {
            // Non-fatal: comparison still checks receipt status and gas.
        }

        const comparison = compareReceipt(simulation, receipt, actualStatus);
        if (comparison.match) {
            logStep(
                "RECEIPT_MATCH",
                `Simulation matched actual receipt — gasUsed ${receipt.gasUsed} <= estimate ${simulation.gasEstimate}, intent Paid`,
                "success",
                payTxHash
            );
        } else {
            logStep(
                "RECEIPT_MISMATCH",
                `Simulation/receipt mismatch: ${comparison.mismatches.join("; ")}`,
                "error",
                payTxHash
            );
            if (actualStatus !== undefined && actualStatus !== 2n) {
                return {
                    success: false,
                    steps,
                    intentId: intentId.toString(),
                    error: `Receipt mismatch: ${comparison.mismatches.join("; ")}`,
                    simulation,
                };
            }
        }

        // 5. Retry request with proof of payment
        logStep("VERIFY_REQUEST", `Retrying request with header x-intent-id: ${intentId}...`, "info");
        const finalRes = await fetch(url, {
            headers: { "x-intent-id": intentId.toString() },
        });

        const finalData = await finalRes.json();
        if (finalRes.status !== 200) {
            const errMsg = finalData.error || `Server rejected verification (${finalRes.status})`;
            logStep("VERIFY_FAILED", errMsg, "error");
            return {
                success: false,
                steps,
                intentId: intentId.toString(),
                error: errMsg,
                simulation,
            };
        }

        logStep("CONTENT_DELIVERED", `Server Response (${finalRes.status}): Delivered '${finalData.item}'`, "success");
        return {
            success: true,
            steps,
            intentId: intentId.toString(),
            data: finalData.data,
            simulation,
        };
    } catch (err: any) {
        const reason = formatErr(err);
        logStep("PAYMENT_REVERTED", `[FAILED] Payment failed: ${reason}`, "error");
        return {
            success: false,
            steps,
            intentId: intentId.toString(),
            error: reason,
        };
    }
}

// Only run via CLI if executed directly (prevents auto-running when imported into server/index.ts)
declare const require: any;
if (typeof require !== "undefined" && require.main === module) {
    const targetItem = process.argv[2] || "snippet";
    const forceExpired = process.argv[3] === "expired";
    purchaseItem(targetItem, forceExpired).then((result) => {
        if (!result.success) {
            console.error(`Agent purchase failed: ${result.error}`);
            process.exitCode = 1;
        }
    });
}
