export const API = (import.meta.env.VITE_API_URL as string | undefined) ?? "http://localhost:3001";

export async function getJson<T>(path: string): Promise<T> {
    const res = await fetch(`${API}${path}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as T;
}

// Returns the body even on error statuses, so the UI can show the server's message
export async function postJson<T = unknown>(path: string, body?: unknown): Promise<{ ok: boolean; data: T }> {
    const res = await fetch(`${API}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { ok: res.ok, data: (await res.json()) as T };
}
