import { useEffect, useRef } from "react";
import type { ActivityStep } from "../types";
import { TxLink } from "./TxLink";

const TITLES: Record<string, string> = {
    START: "Agent started",
    "402_RECEIVED": "402 received · intent created",
    WAIT_EXPIRY: "Waiting for the intent to expire",
    PREFLIGHT_CHECK: "Budget and gas check",
    SIMULATION: "Pre-send simulation",
    SIMULATION_REJECTED: "Simulation rejected (not sent)",
    POLICY_CHECK: "Policy check",
    POLICY_REJECTED: "Policy rejected",
    PAYMENT_TX: "Payment transaction",
    PAYMENT_CONFIRMED: "Payment confirmed",
    PAYMENT_REVERTED: "Payment reverted",
    RECEIPT_MATCH: "Receipt matches simulation",
    RECEIPT_MISMATCH: "Receipt mismatch",
    VERIFY_REQUEST: "On-chain verification",
    VERIFY_FAILED: "Verification failed",
    CONTENT_DELIVERED: "Content delivered",
    ABORT: "Aborted",
    ERROR: "Error",
    OWNER_REVOKE: "Owner: revoke agent",
    OWNER_ACTION: "Owner action",
    DOUBLE_REDEEM: "Redeem the same intent again",
    RESET: "Reset",
};

export function ActivityFeed({ steps }: { steps: ActivityStep[] }) {
    const endRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        endRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }, [steps.length]);

    return (
        <section className="panel">
            <h2>Live activity feed</h2>
            <div className="feed">
                {steps.length === 0 && <p className="muted">Run a scenario to watch each step happen.</p>}
                {steps.map((s, i) => (
                    <div className={`step ${s.status}`} key={i}>
                        <div className="step-head">
                            <b>{TITLES[s.step] ?? s.step}</b>
                            <span className="muted">{new Date(s.timestamp).toLocaleTimeString()}</span>
                        </div>
                        <div className="step-msg">{s.message}</div>
                        {s.txHash && (
                            <div>
                                tx: <TxLink hash={s.txHash} />
                            </div>
                        )}
                    </div>
                ))}
                <div ref={endRef} />
            </div>
        </section>
    );
}
