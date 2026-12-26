export type StepStatus = "info" | "success" | "error";

export interface ActivityStep {
    step: string;
    message: string;
    txHash?: string;
    status: StepStatus;
    timestamp: number;
}

export interface CatalogItem {
    id: string;
    name: string;
    price: string; // USDC base units (6 decimals), as a string
    merchant: string;
}

export type IntentStatus = "created" | "paid" | "redeemed" | "expired" | "cancelled" | "none";

export interface StateResponse {
    chainTime: number;
    policy: {
        perTxCap: string;
        dailyLimit: string;
        spentToday: string;
        remainingToday: string;
        paused: boolean;
        agent: string;
    };
    merchants: { name: string; address: string; allowlisted: boolean }[];
    balances: {
        owner: string;
        agent: string;
        merchant1: string;
        merchant2: string;
        checkout: string;
        spendingAccount: string;
        agentEth: string;
    };
    intents: {
        id: string;
        merchant: string;
        amount: string;
        expiry: string;
        payer: string;
        status: IntentStatus;
    }[];
}

export interface HistoryRow {
    intentId: string;
    merchant: string;
    agent: string;
    amount: string;
    txHash: string;
}
