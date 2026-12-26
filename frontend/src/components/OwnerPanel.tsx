import type { HistoryRow, StateResponse } from "../types";
import { shortHex, usdc } from "../format";
import { TxLink } from "./TxLink";

const ZERO = "0x0000000000000000000000000000000000000000";

interface Props {
    state: StateResponse | null;
    history: HistoryRow[];
    disabled: boolean;
    onAction: (path: string, body?: unknown) => void;
}

export function OwnerPanel({ state, history, disabled, onAction }: Props) {
    if (!state) {
        return (
            <section className="panel">
                <h2>Owner panel</h2>
                <p className="muted">Loading…</p>
            </section>
        );
    }

    const { policy, balances, merchants } = state;
    const revoked = policy.agent.toLowerCase() === ZERO;

    return (
        <section className="panel">
            <h2>Owner panel</h2>
            <ul className="kv">
                <li><span>Account balance</span><b>{usdc(balances.spendingAccount)} USDC</b></li>
                <li><span>Per-transaction cap</span><b>{usdc(policy.perTxCap)} USDC</b></li>
                <li><span>Daily limit</span><b>{usdc(policy.dailyLimit)} USDC</b></li>
                <li><span>Agent</span><b>{revoked ? "revoked" : shortHex(policy.agent)}</b></li>
            </ul>

            <div className="row">
                {policy.paused ? (
                    <button disabled={disabled} onClick={() => onAction("/api/owner/unpause")}>Unpause</button>
                ) : (
                    <button className="danger" disabled={disabled} onClick={() => onAction("/api/owner/pause")}>Pause</button>
                )}
                {revoked ? (
                    <button disabled={disabled} onClick={() => onAction("/api/owner/restore-agent")}>Restore agent</button>
                ) : (
                    <button className="danger" disabled={disabled} onClick={() => onAction("/api/owner/revoke")}>Revoke agent</button>
                )}
            </div>

            <h3>Merchant allowlist</h3>
            {merchants.map((m) => (
                <div className="row between" key={m.address}>
                    <span>{m.name} · {shortHex(m.address)} · {m.allowlisted ? "allowed" : "blocked"}</span>
                    <button
                        disabled={disabled}
                        onClick={() => onAction("/api/owner/allowlist", { merchant: m.address, allowed: !m.allowlisted })}
                    >
                        {m.allowlisted ? "Remove" : "Allow"}
                    </button>
                </div>
            ))}

            <h3>Payment history (from PaymentExecuted events)</h3>
            {history.length === 0 ? (
                <p className="muted">No payments yet.</p>
            ) : (
                <table>
                    <thead>
                        <tr><th>Intent</th><th>Merchant</th><th>Amount</th><th>Tx</th></tr>
                    </thead>
                    <tbody>
                        {[...history].reverse().map((h) => (
                            <tr key={h.txHash}>
                                <td>#{h.intentId}</td>
                                <td>{shortHex(h.merchant)}</td>
                                <td>{usdc(h.amount)}</td>
                                <td><TxLink hash={h.txHash} /></td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}
        </section>
    );
}
