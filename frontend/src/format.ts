// 6-decimal USDC base units (string) -> "15" or "1.5"
export function usdc(value: string): string {
    const n = BigInt(value);
    const whole = n / 1_000_000n;
    const frac = (n % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
    return frac ? `${whole}.${frac}` : `${whole}`;
}

// 18-decimal wei (string) -> "0.0123"
export function eth(value: string): string {
    const n = BigInt(value);
    const unit = 10n ** 18n;
    const frac = (n % unit).toString().padStart(18, "0").slice(0, 4);
    return `${n / unit}.${frac}`;
}

export function shortHex(h: string, head = 6, tail = 4): string {
    return h.length > head + tail + 2 ? `${h.slice(0, head + 2)}…${h.slice(-tail)}` : h;
}

// Explorer link on Base Sepolia; locally there is no explorer, so undefined
export function txUrl(hash: string): string | undefined {
    return import.meta.env.VITE_CHAIN === "sepolia" ? `https://sepolia.basescan.org/tx/${hash}` : undefined;
}
