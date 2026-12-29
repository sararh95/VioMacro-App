const registeredClears = new Set<() => void>();

export function registerRecipeCacheClear(clearFn: () => void): () => void {
    registeredClears.add(clearFn);
    return () => { registeredClears.delete(clearFn); };
}

export function clearAllRecipeCaches(): void {
    for (const clearFn of registeredClears) {
        clearFn();
    }
}
