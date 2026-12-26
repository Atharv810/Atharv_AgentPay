import { useCallback, useRef, useState } from "react";
import { API } from "../api";
import type { ActivityStep, StepStatus } from "../types";

export function useAgentRun() {
    const [steps, setSteps] = useState<ActivityStep[]>([]);
    const esRef = useRef<EventSource | null>(null);

    const clear = useCallback(() => setSteps([]), []);

    // For messages the UI itself produces (owner actions, double-redeem result, reset)
    const addStep = useCallback((step: string, message: string, status: StepStatus, txHash?: string) => {
        setSteps((s) => [...s, { step, message, status, txHash, timestamp: Date.now() }]);
    }, []);

    // Streams one agent purchase. Resolves when the stream has ended.
    const start = useCallback(
        (itemId: string, forceExpired = false) =>
            new Promise<void>((resolve) => {
                esRef.current?.close();
                const url = `${API}/api/agent/buy/stream?itemId=${encodeURIComponent(itemId)}&forceExpired=${forceExpired}`;
                const es = new EventSource(url);
                esRef.current = es;

                // MUST close on every ending: the server buys on every GET and EventSource auto-reconnects
                const finish = () => {
                    es.close();
                    esRef.current = null;
                    resolve();
                };

                es.addEventListener("step", (e: MessageEvent<string>) => {
                    setSteps((s) => [...s, JSON.parse(e.data) as ActivityStep]);
                });
                es.addEventListener("done", finish);
                es.addEventListener("fail", finish);
                es.onerror = finish;
            }),
        []
    );

    return { steps, start, clear, addStep };
}
