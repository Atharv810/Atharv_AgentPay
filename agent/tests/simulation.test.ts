/**
 * Option B tests: every failure mode must be caught by the pre-send simulation
 * and the transaction must never be broadcast. Uses the real decoder and the
 * real `payWithSimulation` control flow with a fake RPC client that returns
 * the revert data each contract failure would produce.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { encodeErrorResult, parseAbi, type Hex } from "viem";
import {
    ERROR_ABI,
    compareReceipt,
    decodeRevertData,
    decodeViemError,
    payWithSimulation,
    simulatePayment,
    type SimulationResult,
} from "../simulation";

const PAY_ABI = parseAbi(["function pay(uint256 intentId) external"]);
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as const;
const ACCOUNT = "0x9Cca438ace838342a27f75464011550B7F527fA3" as const;
const AGENT = "0x26B661B58465AcF72EB2aD1AE17e3851a02d023A" as const;
const INTENT_ID = 7n;
const AMOUNT = 10_000_000n; // 10 USDC

function revert(name: string, args: readonly unknown[] = []): { data: Hex; shortMessage: string } {
    return {
        data: encodeErrorResult({ abi: ERROR_ABI, errorName: name as never, args: args as never }),
        shortMessage: `The contract function "pay" reverted.`,
    };
}

function fakeClient(opts: {
    simulateError?: unknown;
    estimateError?: unknown;
    gasEstimate?: bigint;
    gasPrice?: bigint;
    usdcBalance?: bigint;
    ethBalance?: bigint;
}) {
    return {
        async simulateContract() {
            if (opts.simulateError) throw opts.simulateError;
            return { request: {} };
        },
        async estimateContractGas() {
            if (opts.estimateError) throw opts.estimateError;
            return opts.gasEstimate ?? 150_000n;
        },
        async getGasPrice() {
            return opts.gasPrice ?? 1_000_000_000n;
        },
        async getBalance() {
            return opts.ethBalance ?? 10n ** 18n;
        },
        async readContract() {
            return opts.usdcBalance ?? 100_000_000n;
        },
    } as any;
}

const baseParams = {
    spendingAccount: ACCOUNT,
    abi: PAY_ABI,
    account: { address: AGENT },
    intentId: INTENT_ID,
    usdcAddress: USDC,
    amount: AMOUNT,
    maxGasLimit: 500_000n,
};

// ---------- revert decoding ----------

test("decodes every SpendingAccount custom error into a readable message", () => {
    const cases: [string, unknown[], string][] = [
        ["IntentExpired", [], "IntentExpired"],
        ["AccountPaused", [], "AccountPaused"],
        ["NotAgent", [], "NotAgent"],
        ["MerchantNotAllowed", ["0x728c6af782DF85C4ae1b6330d69f2417fA68Cc3E"], "MerchantNotAllowed"],
        ["ExceedsPerTxCap", [15_000_000n, 10_000_000n], "exceeds the per-transaction cap"],
        ["DailyLimitExceeded", [10_000_000n, 5_000_000n], "remaining daily limit"],
        ["InsufficientUSDC", [5_000_000n, 6_000_000n], "InsufficientUSDC"],
        ["IntentNotFound", [], "IntentNotFound"],
        ["InvalidStatus", [], "InvalidStatus"],
    ];

    for (const [name, args, expected] of cases) {
        const encoded = encodeErrorResult({ abi: ERROR_ABI, errorName: name as never, args: args as never });
        const decoded = decodeRevertData(encoded);
        assert.ok(decoded, `decode returned null for ${name}`);
        assert.equal(decoded.kind, "custom-error");
        assert.equal(decoded.name, name);
        assert.ok(decoded.message.includes(expected), `${name} message was: ${decoded.message}`);
    }
});

test("decodes revert strings and panic codes", () => {
    const stringData = encodeErrorResult({
        abi: parseAbi(["error Error(string)"]),
        errorName: "Error",
        args: ["execution reverted: nope"],
    });
    const d1 = decodeRevertData(stringData);
    assert.equal(d1?.kind, "revert-string");
    assert.ok(d1?.message.includes("nope"));

    // Panic code 0x11 (arithmetic overflow/underflow)
    const panicData = `0x4e487b71${(0x11n).toString(16).padStart(64, "0")}`;
    const d2 = decodeRevertData(panicData);
    assert.equal(d2?.kind, "panic");
    assert.ok(d2?.message.includes("arithmetic overflow"));

    // Unknown selector is reported, not thrown
    const d3 = decodeRevertData("0xdeadbeef");
    assert.equal(d3?.kind, "unknown");
});

test("decodeViemError walks nested cause chains", () => {
    const wrapped = { shortMessage: "wrapper", cause: { data: revert("AccountPaused").data } };
    const decoded = decodeViemError(wrapped);
    assert.equal(decoded.name, "AccountPaused");
    assert.equal(decoded.kind, "custom-error");
});

// ---------- pre-send simulation: each failure caught before sending ----------

const failureCases: {
    label: string;
    opts: Parameters<typeof fakeClient>[0];
    expectedKind: string;
    expectedName: string;
}[] = [
    {
        label: "expired intent",
        opts: { simulateError: revert("IntentExpired") },
        expectedKind: "custom-error",
        expectedName: "IntentExpired",
    },
    {
        label: "over per-tx cap",
        opts: { simulateError: revert("ExceedsPerTxCap", [15_000_000n, 10_000_000n]) },
        expectedKind: "custom-error",
        expectedName: "ExceedsPerTxCap",
    },
    {
        label: "non-allowlisted merchant",
        opts: { simulateError: revert("MerchantNotAllowed", [AGENT]) },
        expectedKind: "custom-error",
        expectedName: "MerchantNotAllowed",
    },
    {
        label: "revoked agent",
        opts: { simulateError: revert("NotAgent") },
        expectedKind: "custom-error",
        expectedName: "NotAgent",
    },
    {
        label: "insufficient USDC",
        opts: { usdcBalance: 5_000_000n },
        expectedKind: "InsufficientUSDC",
        expectedName: "InsufficientUSDC",
    },
    {
        label: "gas-limit abort",
        opts: { gasEstimate: 900_000n },
        expectedKind: "GasLimitExceeded",
        expectedName: "GasLimitExceeded",
    },
    {
        label: "insufficient ETH for gas",
        opts: { ethBalance: 0n },
        expectedKind: "InsufficientGasFunds",
        expectedName: "InsufficientGasFunds",
    },
];

for (const c of failureCases) {
    test(`aborts before sending: ${c.label}`, async () => {
        let sendCalls = 0;
        const result = await payWithSimulation({
            ...baseParams,
            publicClient: fakeClient(c.opts),
            send: async () => {
                sendCalls += 1;
                return "0x" as Hex;
            },
        });

        assert.equal(result.sent, false, "transaction must not be sent");
        assert.equal(sendCalls, 0, "send callback must not be called");
        assert.equal(result.simulation.ok, false);
        assert.equal(result.simulation.errorKind, c.expectedKind);
        assert.equal(result.simulation.errorName, c.expectedName);
        assert.ok((result.simulation.errorMessage ?? "").length > 0);
    });
}

test("sends exactly once when simulation succeeds", async () => {
    let sendCalls = 0;
    const result = await payWithSimulation({
        ...baseParams,
        publicClient: fakeClient({ gasEstimate: 180_000n }),
        send: async () => {
            sendCalls += 1;
            return "0xabc" as Hex;
        },
    });

    assert.equal(result.sent, true);
    assert.equal(sendCalls, 1);
    assert.equal(result.txHash, "0xabc");
    assert.equal(result.simulation.ok, true);
    assert.equal(result.simulation.gasEstimate, 180_000n);
});

test("simulatePayment respects a custom gas limit", async () => {
    const result = await simulatePayment({
        ...baseParams,
        maxGasLimit: 100_000n,
        publicClient: fakeClient({ gasEstimate: 250_000n }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.errorKind, "GasLimitExceeded");
});

// ---------- post-send receipt comparison ----------

test("compareReceipt matches when receipt agrees with simulation", () => {
    const sim: SimulationResult = {
        ok: true,
        gasEstimate: 200_000n,
        gasPrice: 1n,
        gasCostWei: 200_000n,
        maxGasLimit: 500_000n,
    };
    const res = compareReceipt(sim, { status: "success", gasUsed: 150_000n }, 2);
    assert.equal(res.match, true);
    assert.deepEqual(res.mismatches, []);
});

test("compareReceipt logs mismatches for reverted receipt, gas overrun, or wrong intent status", () => {
    const sim: SimulationResult = {
        ok: true,
        gasEstimate: 200_000n,
        gasPrice: 1n,
        gasCostWei: 200_000n,
        maxGasLimit: 500_000n,
    };
    const reverted = compareReceipt(sim, { status: "reverted", gasUsed: 100_000n }, 2);
    assert.equal(reverted.match, false);
    assert.ok(reverted.mismatches.some((m) => m.includes("reverted")));

    const gasOver = compareReceipt(sim, { status: "success", gasUsed: 250_000n }, 2);
    assert.equal(gasOver.match, false);
    assert.ok(gasOver.mismatches.some((m) => m.includes("gasUsed")));

    const wrongStatus = compareReceipt(sim, { status: "success", gasUsed: 100_000n }, 1);
    assert.equal(wrongStatus.match, false);
    assert.ok(wrongStatus.mismatches.some((m) => m.includes("intent status")));
});
