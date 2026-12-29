import express, { Request, Response } from "express";
import dotenv from "dotenv";
import path from "path";
import cors from "cors";
import {
    createPublicClient,
    createWalletClient,
    createTestClient,
    http,
    parseAbi,
    keccak256,
    toHex,
    decodeEventLog,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry, baseSepolia } from "viem/chains";
// Import refactored purchaseItem so the React UI can trigger the agent via POST /api/agent/buy
import { purchaseItem } from "../agent/index";

// Load root .env
dotenv.config({ path: path.resolve(__dirname, "../.env") });

const app = express();
app.use(cors()); // Allows React frontend to talk to this server
app.use(express.json());

const RPC_URL = process.env.RPC_URL || "http://127.0.0.1:8545";
const CHECKOUT_ADDRESS = process.env.CHECKOUT_ADDRESS as `0x${string}`;
const MERCHANT_1_KEY = process.env.MERCHANT_PRIVATE_KEY as `0x${string}`;
const MERCHANT_2_KEY = process.env.MERCHANT_2_PRIVATE_KEY as `0x${string}`;
const OWNER_KEY = process.env.DEPLOYER_PRIVATE_KEY as `0x${string}`;
const AGENT_KEY = process.env.AGENT_PRIVATE_KEY as `0x${string}`;
const SPENDING_ACCOUNT_ADDRESS = process.env.SPENDING_ACCOUNT_ADDRESS as `0x${string}`;
const USDC_ADDRESS = process.env.USDC_ADDRESS as `0x${string}`;

const ownerAccount = privateKeyToAccount(OWNER_KEY);
const agentAddress = privateKeyToAccount(AGENT_KEY).address;

// Select chain automatically based on RPC
const chain = RPC_URL.includes("127.0.0.1") || RPC_URL.includes("localhost") ? foundry : baseSepolia;

// Local only: lets the reset button restore the whole chain state
const testClient =
    chain === foundry ? createTestClient({ chain: foundry, mode: "anvil", transport: http(RPC_URL) }) : null;
let snapshotId: `0x${string}` | null = null;

const ownerWallet = createWalletClient({
    account: ownerAccount,
    chain,
    transport: http(RPC_URL),
});

const spendingAccountAbi = parseAbi([
    "function revokeAgent() external",
    "function setAgent(address newAgent) external",
    "function pause() external",
    "function unpause() external",
    "function setAllowedMerchant(address merchant, bool allowed) external",
    "function setPerTxCap(uint256 newCap) external",
    "function setDailyLimit(uint256 newLimit) external",
    "error NotOwner()",
    "error ZeroAddress()",
    "event PaymentExecuted(uint256 indexed intentId, address indexed merchant, address indexed agent, uint256 amount)",
]);

const publicClient = createPublicClient({
    chain,
    transport: http(RPC_URL),
});

const merchant1Account = privateKeyToAccount(MERCHANT_1_KEY);
const merchant2Account = privateKeyToAccount(MERCHANT_2_KEY);

const merchant1Wallet = createWalletClient({
    account: merchant1Account,
    chain,
    transport: http(RPC_URL),
});

const merchant2Wallet = createWalletClient({
    account: merchant2Account,
    chain,
    transport: http(RPC_URL),
});

// Exact ABI matching your Checkout.sol
const checkoutAbi = parseAbi([
    "function createIntent(uint256 amount, uint256 expiry, bytes32 ref) external returns (uint256 intentId)",
    "function getIntent(uint256 intentId) external view returns ((address merchant, uint8 status, uint256 expiry, address payer, uint256 amount, bytes32 ref))",
    "function nextIntentId() external view returns (uint256)",
    "event IntentCreated(uint256 indexed intentId, address indexed merchant, uint256 amount, uint256 expiry, bytes32 ref)",
]);

// One fixed ref per item, so a paid intent can be tied to exactly the item it was issued for
const refFor = (itemId: string) => keccak256(toHex(itemId));

const saViewAbi = parseAbi([
    "function perTxCap() view returns (uint256)",
    "function dailyLimit() view returns (uint256)",
    "function spentToday() view returns (uint256)",
    "function remainingToday() view returns (uint256)",
    "function paused() view returns (bool)",
    "function agent() view returns (address)",
    "function isAllowed(address merchant) view returns (bool)",
]);
const erc20ViewAbi = parseAbi(["function balanceOf(address owner) view returns (uint256)"]);

// Track redeemed intents in memory so an intent cannot be used twice
const redeemedIntents = new Set<string>();
let lastRedeemedIntentId: string | null = null;

// Catalog with 3 items across 2 merchants (6-decimal USDC)
interface CatalogItem {
    id: string;
    name: string;
    price: bigint; // in 6-decimal USDC
    merchantWallet: typeof merchant1Wallet;
    content: object;
}

const CATALOG: Record<string, CatalogItem> = {
    snippet: {
        id: "snippet",
        name: "Market Data Snippet",
        price: 2_000_000n, // 2.00 USDC (Passes policy)
        merchantWallet: merchant1Wallet,
        content: { symbol: "ETH/USDC", price: 3420.5, timestamp: Date.now() },
    },
    report: {
        id: "report",
        name: "Deep Alpha Research Report",
        price: 15_000_000n, // 15.00 USDC (Exceeds 10 USDC perTxCap -> Demo failure!)
        merchantWallet: merchant1Wallet,
        content: { title: "Q4 L2 Liquidity Analysis", summary: "Base TVL up 42%..." },
    },
    bundle: {
        id: "bundle",
        name: "Compute Credits Bundle",
        price: 10_000_000n, // 10.00 USDC (exactly at perTxCap; 3 buys exceed 25 USDC daily limit)
        merchantWallet: merchant1Wallet,
        content: { credits: 1000, unit: "GPU-seconds", expiresInDays: 30 },
    },
    premium: {
        id: "premium",
        name: "Unverified Oracle Feed",
        price: 1_000_000n, // 1.00 USDC (Merchant 2 not allowlisted -> Demo failure!)
        merchantWallet: merchant2Wallet,
        content: { feed: "0x99a...f12", confidence: 0.99 },
    },
};

// Public catalog route for the storefront/agent
// basically if GET/api/catalog - this request is made by the client, catalog of items is JSON response
// Object.values(CATALOG) turns the catalog object into an array of its item entries
// .map((item) => ({ ... })) makes a new array by transforming each catalog entry
// underscore in _req shows that request argument is not used here
app.get("/api/catalog", (_req: Request, res: Response) => {
    const items = Object.values(CATALOG).map((item) => ({
        id: item.id,
        name: item.name,
        price: item.price.toString(), // converted to string because json does not support JS bigint
        merchant: item.merchantWallet.account.address,
    }));
    res.json({ items }); // sends the object items as a json
});

// Paywalled endpoint handler
app.get("/api/buy/:itemId", async (req: Request, res: Response) => {
    const itemId = String(req.params.itemId);
    const item = CATALOG[itemId];

    if (!item) {
        return res.status(404).json({ error: "Item not found" });
    }

    const intentIdHeader = req.headers["x-intent-id"] as string | undefined;

    // 1. No payment proof provided -> Create on-chain intent & return HTTP 402
    if (!intentIdHeader) {
        try {
            // Check if ?expired=true was passed in the URL
            const isExpiredDemo = req.query.expired === "true";
            const lifetimeSeconds = isExpiredDemo ? 5 : 300; // 5s for demo (safe with --block-time 1), 5 mins normal
            const expiry = BigInt(Math.floor(Date.now() / 1000) + lifetimeSeconds);

            const ref = refFor(item.id);

            const txHash = await item.merchantWallet.writeContract({
                address: CHECKOUT_ADDRESS,
                abi: checkoutAbi,
                functionName: "createIntent",
                args: [item.price, expiry, ref],
            });

            const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });

            // Extract intentId from IntentCreated event log
            let intentId: string | null = null;
            for (const log of receipt.logs) {
                try {
                    const decoded = decodeEventLog({
                        abi: checkoutAbi,
                        data: log.data,
                        topics: log.topics,
                    });
                    if (decoded.eventName === "IntentCreated") {
                        intentId = decoded.args.intentId.toString();
                        break;
                    }
                } catch {
                    // Ignore unrelated logs
                }
            }

            if (!intentId) {
                return res.status(500).json({ error: "Intent created but IntentCreated event not found in receipt" });
            }

            console.log(`[402] Created Intent #${intentId} for '${item.name}' (tx: ${txHash})`);

            return res.status(402).json({
                message: "Payment Required",
                intentId,
                amount: item.price.toString(),
                expiry: expiry.toString(),
                merchant: item.merchantWallet.account.address,
                checkoutAddress: CHECKOUT_ADDRESS,
                createTxHash: txHash,
            });
        } catch (err: any) {
            console.error("Failed to create intent:", err);
            return res.status(500).json({ error: "Failed to create on-chain intent", details: err.message });
        }
    }

    // 2. Payment proof provided -> verify on-chain
    let intentId: bigint;
    try {
        intentId = BigInt(intentIdHeader);
    } catch {
        return res.status(400).json({ error: "Invalid x-intent-id header" });
    }
    const key = intentId.toString(); // canonical: "5", "05" and "0x5" all become "5"

    // Reserve synchronously (nothing async above this line) so two concurrent requests cannot both pass
    if (redeemedIntents.has(key)) {
        return res.status(403).json({ error: `Intent #${key} has already been redeemed.` });
    }
    redeemedIntents.add(key);

    const reject = (code: number, error: string) => {
        redeemedIntents.delete(key); // release the reservation: this intent was not redeemed
        return res.status(code).json({ error });
    };

    try {
        const intent = await publicClient.readContract({
            address: CHECKOUT_ADDRESS,
            abi: checkoutAbi,
            functionName: "getIntent",
            args: [intentId],
        });
        const latestBlock = await publicClient.getBlock();

        // Status enum: 0 = None, 1 = Created, 2 = Paid, 3 = Cancelled
        if (intent.status !== 2) return reject(402, `Intent #${key} is not paid (status: ${intent.status}).`);
        if (latestBlock.timestamp >= intent.expiry) return reject(402, `Intent #${key} has expired.`);
        if (intent.merchant.toLowerCase() !== item.merchantWallet.account.address.toLowerCase()) {
            return reject(403, "Intent merchant does not match item merchant.");
        }
        if (intent.amount !== item.price) return reject(403, "Intent amount does not match this item's price.");
        if (intent.ref !== refFor(item.id)) return reject(403, "Intent was not issued for this item.");

        lastRedeemedIntentId = key; // for the double-redeem demo
        console.log(`[200] Verified Intent #${key}. Serving '${item.name}'.`);

        return res.status(200).json({
            status: "paid_and_verified",
            intentId: key,
            item: item.name,
            data: item.content,
        });
    } catch (err: any) {
        console.error("Verification error:", err);
        return reject(500, `On-chain verification failed: ${err.message}`);
    }
});

// JSON has no bigint; simulation results carry bigint fields, so convert them to strings.
const jsonSafe = <T,>(value: T): unknown =>
    JSON.parse(JSON.stringify(value, (_key, v) => (typeof v === "bigint" ? v.toString() : v)));

// UI-triggered Agent Purchase endpoint (returns structured steps + tx hashes for Live Activity Feed)
app.post("/api/agent/buy", async (req: Request, res: Response) => {
    const { itemId, forceExpired } = req.body;
    const result = await purchaseItem(itemId || "snippet", Boolean(forceExpired));
    res.json(jsonSafe(result));
});

// Live (SSE) version: streams each step as it happens for the Live Activity Feed.
app.get("/api/agent/buy/stream", async (req: Request, res: Response) => {
    const itemId = String(req.query.itemId || "snippet");
    const forceExpired = String(req.query.forceExpired) === "true";

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    const send = (event: string, payload: unknown) => {
        res.write(`event: ${event}\n`);
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    try {
        const result = await purchaseItem(itemId, forceExpired, (step) => {
            send("step", step);
        });
        send("done", jsonSafe(result));
    } catch (err: any) {
        send("fail", { error: err?.message || String(err) });
    } finally {
        res.end();
    }
});

// Scenario 5b: Attempt to redeem the same paid intent twice
app.get("/api/demo/double-redeem", async (_req: Request, res: Response) => {
    if (!lastRedeemedIntentId) {
        return res.status(400).json({ error: "No paid intent yet. Run a successful purchase first!" });
    }
    // Forward the request to /api/buy/snippet with the already-used x-intent-id
    const response = await fetch(`http://localhost:${PORT}/api/buy/snippet`, {
        headers: { "x-intent-id": lastRedeemedIntentId },
    });
    const data = await response.json();
    return res.status(response.status).json({
        attemptedIntentId: lastRedeemedIntentId,
        serverStatus: response.status,
        ...data,
    });
});
// Helper to execute an Owner transaction and wait for receipt
async function runOwnerTx(functionName: any, args: readonly unknown[] = []) {
    const hash = await ownerWallet.writeContract({
        address: SPENDING_ACCOUNT_ADDRESS,
        abi: spendingAccountAbi,
        functionName,
        args: args as any,
    });
    await publicClient.waitForTransactionReceipt({ hash });
    return hash;
}
// Owner Panel Controls
app.post("/api/owner/revoke", async (_req: Request, res: Response) => {
    try {
        const hash = await runOwnerTx("revokeAgent");
        res.json({ action: "revoked", txHash: hash });
    } catch (err: any) {
        res.status(500).json({ error: err.shortMessage || err.message });
    }
});
app.post("/api/owner/restore-agent", async (_req: Request, res: Response) => {
    try {
        const hash = await runOwnerTx("setAgent", [agentAddress]);
        res.json({ action: "agent_restored", agent: agentAddress, txHash: hash });
    } catch (err: any) {
        res.status(500).json({ error: err.shortMessage || err.message });
    }
});
app.post("/api/owner/pause", async (_req: Request, res: Response) => {
    try {
        const hash = await runOwnerTx("pause");
        res.json({ action: "paused", txHash: hash });
    } catch (err: any) {
        res.status(500).json({ error: err.shortMessage || err.message });
    }
});
app.post("/api/owner/unpause", async (_req: Request, res: Response) => {
    try {
        const hash = await runOwnerTx("unpause");
        res.json({ action: "unpaused", txHash: hash });
    } catch (err: any) {
        res.status(500).json({ error: err.shortMessage || err.message });
    }
});
app.post("/api/owner/allowlist", async (req: Request, res: Response) => {
    try {
        const { merchant, allowed } = req.body;
        const hash = await runOwnerTx("setAllowedMerchant", [merchant, Boolean(allowed)]);
        res.json({ action: "allowlist_updated", merchant, allowed, txHash: hash });
    } catch (err: any) {
        res.status(500).json({ error: err.shortMessage || err.message });
    }
});
// Reset to clean starting policy + clear redeemed cache.
// On local Anvil (with snapshot), this restores full chain state (balances, spent window, intents).
// On real chains, it only restores policy + server memory.
app.post("/api/demo/reset", async (_req: Request, res: Response) => {
    try {
        if (testClient && snapshotId) {
            // Local Anvil: restore the entire chain (balances, spent window, intents) in one call
            await testClient.revert({ id: snapshotId });
            snapshotId = await testClient.snapshot(); // a snapshot is consumed by revert, take a fresh one
        } else {
            // Base Sepolia: cannot rewind a real chain, so only restore the policy
            await runOwnerTx("unpause");
            await runOwnerTx("setAgent", [agentAddress]);
            await runOwnerTx("setPerTxCap", [10_000_000n]);
            await runOwnerTx("setDailyLimit", [25_000_000n]);
            await runOwnerTx("setAllowedMerchant", [merchant1Account.address, true]);
            await runOwnerTx("setAllowedMerchant", [merchant2Account.address, false]);
        }
        redeemedIntents.clear();
        lastRedeemedIntentId = null;
        res.json({ status: "reset_complete", mode: testClient ? "anvil_snapshot" : "policy_only" });
    } catch (err: any) {
        res.status(500).json({ error: "Reset failed", details: err.message });
    }
});
// Payment history built directly from on-chain PaymentExecuted events
app.get("/api/history", async (_req: Request, res: Response) => {
    try {
        const logs = await publicClient.getLogs({
            address: SPENDING_ACCOUNT_ADDRESS,
            event: parseAbi([
                "event PaymentExecuted(uint256 indexed intentId, address indexed merchant, address indexed agent, uint256 amount)",
            ])[0],
            fromBlock: 0n,
            toBlock: "latest",
        });
        const history = logs.map((log) => ({
            intentId: log.args.intentId?.toString(),
            merchant: log.args.merchant,
            agent: log.args.agent,
            amount: log.args.amount?.toString(),
            txHash: log.transactionHash,
        }));
        res.json({ history });
    } catch (err: any) {
        res.status(500).json({ error: "Failed to fetch event logs", details: err.message });
    }
});

// Everything the State Panel and Owner Panel need, in one call (amounts as strings: JSON has no bigint)
app.get("/api/state", async (_req: Request, res: Response) => {
    try {
        const block = await publicClient.getBlock();
        // On Anvil without block-time, the last block can be old; use the later of block time and wall clock
        const wall = BigInt(Math.floor(Date.now() / 1000));
        const now = block.timestamp > wall ? block.timestamp : wall;
        const sa = SPENDING_ACCOUNT_ADDRESS;

        const [perTxCap, dailyLimit, spentToday, remainingToday, paused, agent] = await Promise.all([
            publicClient.readContract({ address: sa, abi: saViewAbi, functionName: "perTxCap" }),
            publicClient.readContract({ address: sa, abi: saViewAbi, functionName: "dailyLimit" }),
            publicClient.readContract({ address: sa, abi: saViewAbi, functionName: "spentToday" }),
            publicClient.readContract({ address: sa, abi: saViewAbi, functionName: "remainingToday" }),
            publicClient.readContract({ address: sa, abi: saViewAbi, functionName: "paused" }),
            publicClient.readContract({ address: sa, abi: saViewAbi, functionName: "agent" }),
        ]);

        const merchants = [
            { name: "Merchant 1", address: merchant1Account.address },
            { name: "Merchant 2", address: merchant2Account.address },
        ];
        const allowed = await Promise.all(
            merchants.map((m) =>
                publicClient.readContract({ address: sa, abi: saViewAbi, functionName: "isAllowed", args: [m.address] })
            )
        );

        const usdcOf = (who: `0x${string}`) =>
            publicClient.readContract({ address: USDC_ADDRESS, abi: erc20ViewAbi, functionName: "balanceOf", args: [who] });
        const [ownerUsdc, agentUsdc, m1Usdc, m2Usdc, checkoutUsdc, saUsdc, agentEth] = await Promise.all([
            usdcOf(ownerAccount.address),
            usdcOf(agentAddress),
            usdcOf(merchant1Account.address),
            usdcOf(merchant2Account.address),
            usdcOf(CHECKOUT_ADDRESS),
            usdcOf(sa),
            publicClient.getBalance({ address: agentAddress }),
        ]);

        // Last 20 intents, newest first
        const next = await publicClient.readContract({
            address: CHECKOUT_ADDRESS,
            abi: checkoutAbi,
            functionName: "nextIntentId",
        });
        const first = next > 20n ? next - 20n : 1n;
        const ids: bigint[] = [];
        for (let i = first; i < next; i++) ids.push(i);
        const raw = await Promise.all(
            ids.map((id) =>
                publicClient.readContract({
                    address: CHECKOUT_ADDRESS,
                    abi: checkoutAbi,
                    functionName: "getIntent",
                    args: [id],
                })
            )
        );
        const intents = raw
            .map((it, idx) => {
                const id = ids[idx];
                let status: string;
                if (it.status === 1) status = now >= it.expiry ? "expired" : "created";
                else if (it.status === 2) status = redeemedIntents.has(id.toString()) ? "redeemed" : "paid";
                else if (it.status === 3) status = "cancelled";
                else status = "none";
                return {
                    id: id.toString(),
                    merchant: it.merchant,
                    amount: it.amount.toString(),
                    expiry: it.expiry.toString(),
                    payer: it.payer,
                    status,
                };
            })
            .reverse();

        res.json({
            chainTime: Number(now),
            policy: {
                perTxCap: perTxCap.toString(),
                dailyLimit: dailyLimit.toString(),
                spentToday: spentToday.toString(),
                remainingToday: remainingToday.toString(),
                paused,
                agent,
            },
            merchants: merchants.map((m, i) => ({ ...m, allowlisted: allowed[i] })),
            balances: {
                owner: ownerUsdc.toString(),
                agent: agentUsdc.toString(),
                merchant1: m1Usdc.toString(),
                merchant2: m2Usdc.toString(),
                checkout: checkoutUsdc.toString(),
                spendingAccount: saUsdc.toString(),
                agentEth: agentEth.toString(),
            },
            intents,
        });
    } catch (err: any) {
        console.error("State error:", err);
        res.status(500).json({ error: "Failed to read chain state", details: err.message });
    }
});

const PORT = 3001;
app.listen(PORT, async () => {
    console.log(`Merchant Server running on http://localhost:${PORT}`);
    console.log(`Merchant 1 (Allowlisted): ${merchant1Account.address}`);
    console.log(`Merchant 2 (Blocked):     ${merchant2Account.address}`);
    if (testClient) {
        // Start this server AFTER deployment and setup: the snapshot is the "clean starting state"
        snapshotId = await testClient.snapshot();
        console.log(`Anvil snapshot taken (${snapshotId}); the Reset button restores it.`);
    }
});
