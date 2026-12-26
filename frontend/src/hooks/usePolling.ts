import { useCallback, useEffect, useState } from "react";
import { getJson } from "../api";

export function usePolling<T>(path: string, intervalMs = 2000) {
    const [data, setData] = useState<T | null>(null);
    const [error, setError] = useState<string | null>(null);

    const refresh = useCallback(async () => {
        try {
            setData(await getJson<T>(path));
            setError(null);
        } catch {
            setError("Backend not reachable");
        }
    }, [path]);

    useEffect(() => {
        refresh();
        const id = setInterval(refresh, intervalMs);
        return () => clearInterval(id);
    }, [refresh, intervalMs]);

    return { data, error, refresh };
}
