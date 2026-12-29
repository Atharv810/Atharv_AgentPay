export type Scenario = "success" | "cap" | "daily" | "allowlist" | "revoke" | "expired" | "double";

const BUTTONS: { id: Scenario; label: string }[] = [
    { id: "success", label: "1 · Successful purchase" },
    { id: "cap", label: "2a · Over the per-tx cap" },
    { id: "daily", label: "2b · Over the daily limit (3 × 10 USDC)" },
    { id: "allowlist", label: "3 · Merchant not allowlisted" },
    { id: "revoke", label: "4 · Owner revokes the agent" },
    { id: "expired", label: "5a · Expired intent" },
    { id: "double", label: "5b · Redeem the same intent twice" },
];

interface Props {
    disabled: boolean;
    onRun: (s: Scenario) => void;
    onReset: () => void;
}

export function ScenarioBar({ disabled, onRun, onReset }: Props) {
    return (
        <section className="panel">
            <h2>Demo scenarios</h2>
            <div className="row wrap">
                {BUTTONS.map((b) => (
                    <button key={b.id} disabled={disabled} onClick={() => onRun(b.id)}>
                        {b.label}
                    </button>
                ))}
                <button className="danger" disabled={disabled} onClick={onReset}>
                    Reset
                </button>
            </div>
            <p className="muted">
                Run 1 before 5b (it needs a paid intent). After 4, press Reset or "Restore agent" to continue.
            </p>
        </section>
    );
}
