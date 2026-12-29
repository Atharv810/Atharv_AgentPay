/**
 * Level 3 (Option B): simulate every payment before sending it.
 *
 * Order of checks:
 *   1. eth_call simulation (simulateContract)
 *   2. gas estimation (estimateContractGas)
 *   3. gas limit, SpendingAccount USDC balance, and agent ETH-for-gas checks
 *   4. send only if all checks pass
 *   5. compare the mined receipt with the simulation afterwards
 */
import {
    decodeErrorResult,
    formatUnits,
    parseAbi,
    type Abi,
    type Address,
    type Hex,
} from "viem";

/** Small structural type so tests can pass a fake client with only these methods. */
export interface PublicClientLike {
    simulateContract(args: any): Promise<unknown>;
    estimateContractGas(args: any): Promise<bigint>;
    getGasPrice(): Promise<bigint>;
    readContract(args: any): Promise<unknown>;
    getBalance(args: any): Promise<bigint>;
}

/** All errors the agent might receive from SpendingAccount, Checkout, or USDC. */
export const ERROR_ABI = parseAbi([
    "error ZeroAddress()",
    "error TokenMismatch()",
    "error NotOwner()",
    "error NotAgent()",
    "error AccountPaused()",
    "error IntentNotFound()",
    "error InvalidStatus()",
    "error IntentExpired()",
    "error MerchantNotAllowed(address merchant)",
    "error ExceedsPerTxCap(uint256 amount, uint256 cap)",
    "error DailyLimitExceeded(uint256 amount, uint256 remaining)",
    "error InsufficientUSDC(uint256 available, uint256 needed)",
    "error ZeroAmount()",
    "error FeeTooHigh()",
    "error InvalidExpiry()",
    "error AmountTooLarge()",
    "error NotMerchant()",
    "error NothingToWithdraw()",
    "error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)",
    "error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)",
    "error ERC20InvalidSender(address sender)",
    "error ERC20InvalidReceiver(address receiver)",
    "error ERC20InvalidApprover(address approver)",
    "error ERC20InvalidSpender(address spender)",
    "error SafeERC20FailedOperation(address token)",
    "error ReentrancyGuardReentrantCall()",
]);

export type RevertKind = "custom-error" | "revert-string" | "panic" | "unknown";

export interface DecodedRevert {
    kind: RevertKind;
    name: string;
    message: string;
    args: string[];
}

const PANIC_CODES: Record<string, string> = {
    "0x0": "generic compiler panic",
    "0x1": "assertion failed",
    "0x11": "arithmetic overflow or underflow",
    "0x12": "division or modulo by zero",
    "0x21": "invalid enum conversion",
    "0x22": "incorrectly encoded storage byte array",
    "0x31": "pop on an empty array",
    "0x32": "array index out of bounds",
    "0x41": "out of memory",
    "0x51": "call to a zero-initialized function pointer",
};

function describeError(name: string, args: string[]): string {
    const usdc = (v: string) => `${formatUnits(BigInt(v), 6)} USDC`;
    switch (name) {
        case "IntentExpired":
            return "IntentExpired: the intent has expired (block.timestamp >= expiry), so nothing was sent";
        case "InvalidStatus":
            return "InvalidStatus: the intent is already paid or cancelled";
        case "IntentNotFound":
            return "IntentNotFound: no intent exists with that id";
        case "MerchantNotAllowed":
            return `MerchantNotAllowed: merchant ${args[0]} is not on the owner's allowlist`;
        case "ExceedsPerTxCap":
            return `ExceedsPerTxCap: payment of ${usdc(args[0])} exceeds the per-transaction cap of ${usdc(args[1])}`;
        case "DailyLimitExceeded":
            return `DailyLimitExceeded: payment of ${usdc(args[0])} exceeds the remaining daily limit of ${usdc(args[1])}`;
        case "InsufficientUSDC":
            return `InsufficientUSDC: SpendingAccount holds ${usdc(args[0])} but needs ${usdc(args[1])}`;
        case "NotAgent":
            return "NotAgent: this key is not the SpendingAccount's active agent (it may have been revoked)";
        case "AccountPaused":
            return "AccountPaused: the owner has paused the SpendingAccount";
        case "NotOwner":
            return "NotOwner: caller is not the owner";
        case "ZeroAmount":
            return "ZeroAmount: amount must be greater than zero";
        case "ZeroAddress":
            return "ZeroAddress: address must not be the zero address";
        case "ERC20InsufficientBalance":
            return `ERC20InsufficientBalance: token balance ${args[1]} is below required ${args[2]}`;
        case "ERC20InsufficientAllowance":
            return `ERC20InsufficientAllowance: allowance ${args[1]} is below required ${args[2]}`;
        case "SafeERC20FailedOperation":
            return `SafeERC20FailedOperation: token transfer failed (token ${args[0]}; possibly a blacklisted address)`;
        default:
            return args.length > 0 ? `${name}(${args.join(", ")})` : name;
    }
}

/** Decode raw revert data into custom error, Error(string), or Panic(uint256). */
export function decodeRevertData(data: string | undefined | null): DecodedRevert | null {
    if (!data || !data.startsWith("0x") || data.length < 10) return null;
    const hex = data as Hex;
    const selector = hex.slice(0, 10).toLowerCase();

    // Panic(uint256) selector: 0x4e487b71
    if (selector === "0x4e487b71") {
        try {
            const code = BigInt(`0x${hex.slice(10, 74)}`);
            const key = `0x${code.toString(16)}`;
            return {
                kind: "panic",
                name: "Panic",
                message: `Panic(${key}): ${PANIC_CODES[key] ?? "unknown panic code"}`,
                args: [key],
            };
        } catch {
            return null;
        }
    }

    // Error(string) selector: 0x08c379a0
    if (selector === "0x08c379a0") {
        try {
            const decoded = decodeErrorResult({ abi: parseAbi(["error Error(string)"]), data: hex });
            const reason = String((decoded.args as readonly unknown[])[0] ?? "");
            return { kind: "revert-string", name: "Error", message: `revert: ${reason}`, args: [reason] };
        } catch {
            return null;
        }
    }

    // Known custom error from ERROR_ABI
    try {
        const decoded = decodeErrorResult({ abi: ERROR_ABI, data: hex });
        const args = ((decoded.args ?? []) as readonly unknown[]).map(String);
        return {
            kind: "custom-error",
            name: decoded.errorName,
            message: describeError(decoded.errorName, args),
            args,
        };
    } catch {
        return {
            kind: "unknown",
            name: "UnknownError",
            message: `unknown revert data ${selector} (raw: ${hex.slice(0, 74)})`,
            args: [],
        };
    }
}

/** Find decodable revert data anywhere in viem's nested error cause chain. */
export function decodeViemError(err: unknown): DecodedRevert {
    const walk = (node: any, depth: number): DecodedRevert | null => {
        if (!node || typeof node !== "object" || depth > 6) return null;

        // viem sometimes pre-decodes into { data: { errorName, args } }.
        if (typeof node.data?.errorName === "string") {
            const args: string[] = Array.isArray(node.data.args) ? node.data.args.map(String) : [];
            return {
                kind: "custom-error",
                name: node.data.errorName,
                message: describeError(node.data.errorName, args),
                args,
            };
        }

        for (const value of [node.data, node.raw, node.revertData]) {
            if (typeof value === "string") {
                const decoded = decodeRevertData(value);
                if (decoded) return decoded;
            }
        }

        for (const key of ["cause", "error", "originalError"]) {
            const nested = walk(node[key], depth + 1);
            if (nested) return nested;
        }
        return null;
    };

    const decoded = walk(err, 0);
    if (decoded) return decoded;

    // Fallback: use viem's human-readable message fields.
    const e = err as any;
    const parts: string[] = [
        e?.shortMessage,
        e?.cause?.shortMessage,
        e?.details,
        e?.cause?.details,
        e?.message,
    ].filter((v): v is string => typeof v === "string" && v.length > 0);
    const specific = parts.find((p) => !/^The contract function ".*" reverted\.$/.test(p));
    return { kind: "unknown", name: "Error", message: specific || parts[0] || String(err), args: [] };
}

export const DEFAULT_MAX_GAS_LIMIT = 500_000n;

export interface SimulationResult {
    ok: boolean;
    errorKind?: RevertKind | "GasLimitExceeded" | "InsufficientUSDC" | "InsufficientGasFunds";
    errorName?: string;
    errorMessage?: string;
    gasEstimate?: bigint;
    gasPrice?: bigint;
    gasCostWei?: bigint;
    maxGasLimit: bigint;
    usdcBalance?: bigint;
    ethBalance?: bigint;
}

export interface SimulatePaymentParams {
    publicClient: PublicClientLike;
    spendingAccount: Address;
    abi: Abi | readonly unknown[];
    account: { address: Address };
    intentId: bigint;
    usdcAddress: Address;
    amount: bigint;
    maxGasLimit?: bigint;
}

const ERC20_BALANCE_ABI = parseAbi(["function balanceOf(address owner) view returns (uint256)"]);

/** Run eth_call + gas estimation + balance/gas-limit checks without sending anything. */
export async function simulatePayment(params: SimulatePaymentParams): Promise<SimulationResult> {
    const {
        publicClient,
        spendingAccount,
        abi,
        account,
        intentId,
        usdcAddress,
        amount,
        maxGasLimit = DEFAULT_MAX_GAS_LIMIT,
    } = params;

    const call = {
        address: spendingAccount,
        abi: abi as Abi,
        functionName: "pay",
        args: [intentId],
        account: account.address,
    } as const;

    // 1. eth_call simulation: let the contract decide if pay() would succeed.
    try {
        await publicClient.simulateContract(call);
    } catch (err) {
        const d = decodeViemError(err);
        return { ok: false, errorKind: d.kind, errorName: d.name, errorMessage: d.message, maxGasLimit };
    }

    // 2. Estimate gas for the same call.
    let gasEstimate: bigint;
    try {
        gasEstimate = await publicClient.estimateContractGas(call);
    } catch (err) {
        const d = decodeViemError(err);
        return {
            ok: false,
            errorKind: d.kind,
            errorName: d.name,
            errorMessage: `gas estimation failed: ${d.message}`,
            maxGasLimit,
        };
    }

    // 3. Read gas price and balances (USDC pays the merchant, ETH pays gas).
    let gasPrice: bigint;
    let usdcBalance: bigint;
    let ethBalance: bigint;
    try {
        [gasPrice, usdcBalance, ethBalance] = await Promise.all([
            publicClient.getGasPrice(),
            publicClient.readContract({
                address: usdcAddress,
                abi: ERC20_BALANCE_ABI,
                functionName: "balanceOf",
                args: [spendingAccount],
            }) as Promise<bigint>,
            publicClient.getBalance({ address: account.address }),
        ]);
    } catch (err) {
        const d = decodeViemError(err);
        return {
            ok: false,
            errorKind: d.kind,
            errorName: d.name,
            errorMessage: `preflight read failed: ${d.message}`,
            gasEstimate,
            maxGasLimit,
        };
    }

    const gasCostWei = gasEstimate * gasPrice;
    const base = { gasEstimate, gasPrice, gasCostWei, maxGasLimit, usdcBalance, ethBalance };

    if (gasEstimate > maxGasLimit) {
        return {
            ...base,
            ok: false,
            errorKind: "GasLimitExceeded",
            errorName: "GasLimitExceeded",
            errorMessage: `GasLimitExceeded: estimated gas ${gasEstimate} exceeds configured limit ${maxGasLimit}`,
        };
    }
    if (usdcBalance < amount) {
        return {
            ...base,
            ok: false,
            errorKind: "InsufficientUSDC",
            errorName: "InsufficientUSDC",
            errorMessage: `InsufficientUSDC: SpendingAccount holds ${formatUnits(usdcBalance, 6)} USDC but needs ${formatUnits(amount, 6)} USDC`,
        };
    }
    if (ethBalance < gasCostWei) {
        return {
            ...base,
            ok: false,
            errorKind: "InsufficientGasFunds",
            errorName: "InsufficientGasFunds",
            errorMessage: `InsufficientGasFunds: agent has ${ethBalance} wei but estimated gas costs ${gasCostWei} wei`,
        };
    }

    return { ok: true, ...base };
}

export interface PayWithSimulationParams extends SimulatePaymentParams {
    send: () => Promise<Hex>;
}

/** Send only if simulatePayment() succeeded. Tests assert send is never called on failure. */
export async function payWithSimulation(
    params: PayWithSimulationParams
): Promise<{ simulation: SimulationResult; sent: boolean; txHash?: Hex }> {
    const { send, ...simParams } = params;
    const simulation = await simulatePayment(simParams);
    if (!simulation.ok) return { simulation, sent: false };
    const txHash = await send();
    return { simulation, sent: true, txHash };
}

export interface ReceiptLike {
    status: "success" | "reverted";
    gasUsed: bigint;
}

/** Compare the simulated outcome with the actual receipt and post-tx intent status (2 = Paid). */
export function compareReceipt(
    simulation: SimulationResult,
    receipt: ReceiptLike,
    actualIntentStatus?: number | bigint
): { match: boolean; mismatches: string[] } {
    const mismatches: string[] = [];
    if (!simulation.ok) mismatches.push("simulation did not succeed, yet a transaction was mined");
    if (receipt.status !== "success") {
        mismatches.push(`actual receipt status is '${receipt.status}', but simulation predicted success`);
    }
    if (simulation.gasEstimate !== undefined && receipt.gasUsed > simulation.gasEstimate) {
        mismatches.push(`actual gasUsed ${receipt.gasUsed} exceeded simulated estimate ${simulation.gasEstimate}`);
    }
    if (actualIntentStatus !== undefined && Number(actualIntentStatus) !== 2) {
        mismatches.push(`intent status after payment is ${Number(actualIntentStatus)}, expected Paid (2)`);
    }
    return { match: mismatches.length === 0, mismatches };
}
