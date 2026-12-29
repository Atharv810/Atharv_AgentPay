import { useCallback, useState } from "react";
import { API, postJson } from "./api";
import { useAgentRun } from "./hooks/useAgentRun";
import { usePolling } from "./hooks/usePolling";
import { ActivityFeed } from "./components/ActivityFeed";
import { OwnerPanel } from "./components/OwnerPanel";
import { ScenarioBar, type Scenario } from "./components/ScenarioBar";
import { StatePanel } from "./components/StatePanel";
import { Storefront } from "./components/Storefront";
import type { CatalogItem, HistoryRow, StateResponse } from "./types";

// Public Sepolia RPCs rate-limit, so poll less often there
const POLL_MS = import.meta.env.VITE_CHAIN === "sepolia" ? 5000 : 2000;

export default function App() {
    const state = usePolling<StateResponse>("/api/state", POLL_MS);
    const history = usePolling<{ history: HistoryRow[] }>("/api/history", POLL_MS * 2);
    const catalog = usePolling<{ items: CatalogItem[] }>("/api/catalog", 10_000);
    const feed = useAgentRun();
    const [busy, setBusy] = useState(false);

    const refreshState = state.refresh;
    const refreshHistory = history.refresh;

    // One agent wallet means one action at a time: lock every button while a job runs
    const withBusy = useCallback(
        async (job: () => Promise<void>) => {
            setBusy(true);
            try {
                await job();
            } finally {
                setBusy(false);
                await Promise.all([refreshState(), refreshHistory()]);
            }
        },
        [refreshState, refreshHistory]
    );

    const buy = (itemId: string) =>
        withBusy(async () => {
            feed.clear();
            await feed.start(itemId);
        });

    const runScenario = (kind: Scenario) =>
        withBusy(async () => {
            feed.clear();
            if (kind === "success") {
                await feed.start("snippet");
            } else if (kind === "cap") {
                await feed.start("report");
            } else if (kind === "daily") {
                // Two 10 USDC purchases use 20/25 of the daily limit; the third must be rejected.
                for (let i = 0; i < 3; i++) {
                    await feed.start("bundle");
                }
            } else if (kind === "allowlist") {
                await feed.start("premium");
            } else if (kind === "expired") {
                await feed.start("snippet", true);
            } else if (kind === "revoke") {
                const r = await postJson<{ txHash?: string; error?: string }>("/api/owner/revoke");
                feed.addStep(
                    "OWNER_REVOKE",
                    r.ok ? "Owner revoked the agent" : `Revoke failed: ${r.data.error ?? "unknown error"}`,
                    r.ok ? "success" : "error",
                    r.data.txHash
                );
                if (r.ok) await feed.start("snippet");
            } else if (kind === "double") {
                const res = await fetch(`${API}/api/demo/double-redeem`);
                const body = (await res.json()) as { attemptedIntentId?: string; error?: string };
                feed.addStep(
                    "DOUBLE_REDEEM",
                    body.attemptedIntentId
                        ? `Re-presented paid intent #${body.attemptedIntentId} → HTTP ${res.status}: ${
                              body.error ?? "content served again (BUG)"
                          }`
                        : (body.error ?? "No paid intent yet. Run scenario 1 first."),
                    "error"
                );
            }
        });

    const reset = () =>
        withBusy(async () => {
            feed.clear();
            const r = await postJson<{ mode?: string; error?: string; details?: string }>("/api/demo/reset");
            feed.addStep(
                "RESET",
                r.ok ? `Demo reset (${r.data.mode ?? "ok"})` : `Reset failed: ${r.data.error ?? ""} ${r.data.details ?? ""}`,
                r.ok ? "success" : "error"
            );
        });

    const ownerAction = (path: string, body?: unknown) =>
        withBusy(async () => {
            const r = await postJson<{ action?: string; txHash?: string; error?: string }>(path, body);
            feed.addStep(
                "OWNER_ACTION",
                r.ok ? `Owner action: ${r.data.action}` : `Owner action failed: ${r.data.error ?? "unknown error"}`,
                r.ok ? "success" : "error",
                r.data.txHash
            );
        });

    return (
        <div className="app">
            <header>
                <h1>AgentPay Market</h1>
                <span className="muted">An AI agent buys through a spending-limited wallet. Every step is a real chain call.</span>
                {state.error && <span className="error">{state.error}</span>}
            </header>

            <ScenarioBar disabled={busy} onRun={runScenario} onReset={reset} />

            <div className="grid">
                <Storefront items={catalog.data?.items ?? []} state={state.data} disabled={busy} onBuy={buy} />
                <ActivityFeed steps={feed.steps} />
                <StatePanel state={state.data} error={state.error} />
                <OwnerPanel
                    state={state.data}
                    history={history.data?.history ?? []}
                    disabled={busy}
                    onAction={ownerAction}
                />
            </div>
        </div>
    );
}
