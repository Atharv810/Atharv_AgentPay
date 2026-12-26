import { shortHex, txUrl } from "../format";

export function TxLink({ hash }: { hash: string }) {
    const url = txUrl(hash);
    return url ? (
        <a href={url} target="_blank" rel="noreferrer">
            {shortHex(hash)}
        </a>
    ) : (
        <code title={hash}>{shortHex(hash)}</code>
    );
}
