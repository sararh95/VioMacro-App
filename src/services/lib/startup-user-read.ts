export interface StartupDocSnapshotLike {
    exists: () => boolean;
    data: () => Record<string, unknown> | undefined;
}

export const DEFAULT_STARTUP_HANDOFF_TTL_MS = 5_000;

export function isSettingsRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Coalesces the single startup `users/{uid}` document read shared between
 * `initializeUser` (AuthProvider) and `getUserSettings` (AppProvider).
 *
 * - In-flight sharing + one-shot consumption (bounded by a short TTL) eliminates
 *   the duplicate startup read even when `initializeUser` resolves a few ms
 *   before `AppProvider`'s effect runs.
 * - Immediately dropped on consumption, rejection, write invalidation, or auth
 *   session change so `Retry Saved Data` and account switches always read fresh.
 */
export function createStartupUserDocHandoff<TSnapshot extends StartupDocSnapshotLike>(options?: {
    now?: () => number;
    ttlMs?: number;
}) {
    const now = options?.now ?? (() => Date.now());
    const ttlMs = options?.ttlMs ?? DEFAULT_STARTUP_HANDOFF_TTL_MS;

    let sessionId = 0;
    let handoff: {
        uid: string;
        sessionId: number;
        promise: Promise<TSnapshot>;
        createdAt: number;
    } | null = null;

    function getSession(): number {
        return sessionId;
    }

    function clear(): void {
        sessionId += 1;
        handoff = null;
    }

    function invalidate(uid?: string): void {
        if (!handoff) return;
        if (!uid || handoff.uid === uid) {
            handoff = null;
        }
    }

    function beginInitRead(uid: string, reader: () => Promise<TSnapshot>): Promise<TSnapshot> {
        const startSession = sessionId;
        const promise = reader();
        const entry = {
            uid,
            sessionId: startSession,
            promise,
            createdAt: now(),
        };
        handoff = entry;

        // Clear failed reads immediately so Retry Saved Data always reads fresh.
        void promise.catch(() => {
            if (handoff === entry) {
                handoff = null;
            }
        });

        return promise;
    }

    function consumeOrReadForSettings(uid: string, reader: () => Promise<TSnapshot>): Promise<TSnapshot> {
        const current = handoff;
        if (
            current &&
            current.uid === uid &&
            current.sessionId === sessionId &&
            now() - current.createdAt < ttlMs
        ) {
            handoff = null;
            return current.promise;
        }
        return reader();
    }

    return {
        getSession,
        clear,
        invalidate,
        beginInitRead,
        consumeOrReadForSettings,
    };
}

export const startupUserDocHandoff = createStartupUserDocHandoff<StartupDocSnapshotLike>();

export function clearStartupUserRead(): void {
    startupUserDocHandoff.clear();
}
