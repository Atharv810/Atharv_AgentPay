import type { CatalogItem, StateResponse } from "../types";
import { shortHex, usdc } from "../format";

interface Props {
    items: CatalogItem[];
    state: StateResponse | null;
    disabled: boolean;
    onBuy: (itemId: string) => void;
}

export function Storefront({ items, state, disabled, onBuy }: Props) {
    const allowlisted = (merchant: string) =>
        state?.merchants.find((m) => m.address.toLowerCase() === merchant.toLowerCase())?.allowlisted;

    return (
        <section className="panel">
            <h2>Storefront</h2>
            {items.length === 0 && <p className="muted">Loading catalog…</p>}
            <div className="items">
                {items.map((item) => {
                    const ok = allowlisted(item.merchant);
                    return (
                        <div className="item" key={item.id}>
                            <h3>{item.name}</h3>
                            <p className="price">{usdc(item.price)} USDC</p>
                            <p className="muted">Merchant {shortHex(item.merchant)}</p>
                            {ok !== undefined && (
                                <span className={`badge ${ok ? "green" : "red"}`}>
                                    {ok ? "allowlisted" : "not allowlisted"}
                                </span>
                            )}
                            <button disabled={disabled} onClick={() => onBuy(item.id)}>
                                Buy with agent
                            </button>
                        </div>
                    );
                })}
            </div>
        </section>
    );
}
