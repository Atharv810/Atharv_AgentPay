import type { StateResponse } from "../types";
import { eth, shortHex, usdc } from "../format";

interface Props {
    state: StateResponse | null;
    error: string | null;
}

export function StatePanel({ state, error }: Props) {
    if (!state) {
        return (
            <section className="panel">
                <h2>Contract state</h2>
                <p className="muted">{error ?? "Loading…"}</p>
            </section>
        );
    }

    const { policy, balances, intents } = state;
    const limit = BigInt(policy.dailyLimit);
    const spent = BigInt(policy.spentToday);
    const pct = limit === 0n ? 0 : Math.min(100, Number((spent * 100n) / limit));

    const rows: [string, string][] = [
        ["Owner", usdc(balances.owner)],
        ["Agent", usdc(balances.agent)],
        ["Merchant 1", usdc(balances.merchant1)],
        ["Merchant 2", usdc(balances.merchant2)],
        ["Checkout contract", usdc(balances.checkout)],
        ["SpendingAccount", usdc(balances.spendingAccount)],
    ];

    return (
        <section className="panel">
            <h2>Contract state</h2>
            {error && <p className="error">{error}</p>}

            <h3>Spending policy</h3>
            <ul className="kv">
                <li><span>Per-transaction cap</span><b>{usdc(policy.perTxCap)} USDC</b></li>
                <li><span>Daily limit</span><b>{usdc(policy.dailyLimit)} USDC</b></li>
                <li><span>Paused</span><b>{policy.paused ? "yes" : "no"}</b></li>
            </ul>
            <p className="muted">
                Spent today: {usdc(policy.spentToday)} / {usdc(policy.dailyLimit)} USDC (remaining{" "}
                {usdc(policy.remainingToday)})
            </p>
            <div className="bar">
                <div className="bar-fill" style={{ width: `${pct}%` }} />
            </div>

            <h3>USDC balances</h3>
            <ul className="kv">
                {rows.map(([name, value]) => (
                    <li key={name}><span>{name}</span><b>{value} USDC</b></li>
                ))}
                <li><span>Agent gas</span><b>{eth(balances.agentEth)} ETH</b></li>
            </ul>

            <h3>Intents</h3>
            {intents.length === 0 ? (
                <p className="muted">No intents yet.</p>
            ) : (
                <table>
                    <thead>
                        <tr><th>ID</th><th>Amount</th><th>Merchant</th><th>Status</th></tr>
                    </thead>
                    <tbody>
                        {intents.map((i) => (
                            <tr key={i.id}>
                                <td>#{i.id}</td>
                                <td>{usdc(i.amount)}</td>
                                <td>{shortHex(i.merchant)}</td>
                                <td><span className={`badge ${i.status}`}>{i.status}</span></td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}
        </section>
    );
}
