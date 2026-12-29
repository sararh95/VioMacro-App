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
 * - One-shot consumption (with TTL measured from settlement, and rejected
 *   initializations retained until consumed once or replaced by a retry) drops
 *   the handoff on consumption, write invalidation, or auth session change so
 *   `Retry Saved Data` and account switches always read fresh.
 */
export function createStartupUserDocHandoff<TResult = Record<string, unknown> | null>(options?: {
    now?: () => number;
    ttlMs?: number;
}) {
    const now = options?.now ?? (() => Date.now());
    const ttlMs = options?.ttlMs ?? DEFAULT_STARTUP_HANDOFF_TTL_MS;

    let sessionId = 0;
    let handoff: {
        uid: string;
        sessionId: number;
        promise: Promise<TResult>;
        settledAt: number | null;
        failed: boolean;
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

    function beginInitRead(uid: string, reader: () => Promise<TResult>): Promise<TResult> {
        const startSession = sessionId;
        const promise = reader();
        const entry = {
            uid,
            sessionId: startSession,
            promise,
            settledAt: null as number | null,
            failed: false,
        };
        handoff = entry;

        // Expiry applies only after successful settlement so a slow in-flight
        // initialization never expires while owning authoritative settings.
        // A rejected initialization stays available for one-shot consumption
        // by a delayed `getUserSettings` call (preventing an independent read
        // from publishing onboarding defaults after init failure) and is
        // immediately cleared once consumed or replaced by a retry.
        void promise.then(
            () => {
                if (handoff === entry) {
                    entry.settledAt = now();
                }
            },
            () => {
                if (handoff === entry) {
                    entry.failed = true;
                    entry.settledAt = now();
                }
            },
        );

        return promise;
    }

    function consumeOrReadForSettings(uid: string, reader: () => Promise<TResult>): Promise<TResult> {
        const current = handoff;
        if (
            current &&
            current.uid === uid &&
            current.sessionId === sessionId &&
            (current.failed || current.settledAt === null || now() - current.settledAt < ttlMs)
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

export const startupUserDocHandoff = createStartupUserDocHandoff<Record<string, unknown> | null>();

export function clearStartupUserRead(): void {
    startupUserDocHandoff.clear();
}

type SettingsCommitListener = (uid: string, originSession: number | null) => void;
const settingsCommitListeners = new Set<SettingsCommitListener>();
let activeSettingsWriteOrigin: number | null = null;

/**
 * Tags a settings/check-in write started by a store session so same-session
 * writes skip redundant reconciliation while a write that originated in a
 * prior session (e.g. `A -> pending save -> sign out -> A`) reconciles the
 * replacement session cleanly once it commits.
 */
export function withSettingsWriteOrigin<T>(originSession: number, fn: () => Promise<T>): Promise<T> {
    const previous = activeSettingsWriteOrigin;
    activeSettingsWriteOrigin = originSession;
    try {
        return fn();
    } finally {
        activeSettingsWriteOrigin = previous;
    }
}

export function captureSettingsWriteOrigin(): number | null {
    return activeSettingsWriteOrigin;
}

export function notifyUserSettingsCommitted(uid: string, originSession: number | null): void {
    for (const listener of [...settingsCommitListeners]) {
        listener(uid, originSession);
    }
}

export function subscribeUserSettingsCommitted(listener: SettingsCommitListener): () => void {
    settingsCommitListeners.add(listener);
    return () => {
        settingsCommitListeners.delete(listener);
    };
}

export interface StartupReadinessState {
    planReady: boolean;
    groceryReady: boolean;
    planError: string | null;
    groceryError: string | null;
    loading: {
        initial: boolean;
        plan: boolean;
        grocery: boolean;
    };
}

/**
 * Pure sequence/readiness reducer helpers used by `AppProvider` (`store.tsx`)
 * so replacement reads (such as `Retry Saved Data`), failed reads, and
 * out-of-order completions can never leave stale `planReady`/`groceryReady`
 * flags active or overwrite a newer confirmed plan/grocery list.
 */
export function startStartupLoadReadiness(
    state: StartupReadinessState,
): StartupReadinessState {
    return {
        ...state,
        planReady: false,
        groceryReady: false,
        planError: null,
        groceryError: null,
        loading: {
            initial: true,
            plan: true,
            grocery: true,
        },
    };
}

export function applyPlanErrorReadiness(
    state: StartupReadinessState,
    error: string | null,
): StartupReadinessState {
    return {
        ...state,
        planReady: false,
        planError: error,
        loading: {
            ...state.loading,
            plan: false,
        },
    };
}

export function applyGroceryErrorReadiness(
    state: StartupReadinessState,
    error: string | null,
): StartupReadinessState {
    return {
        ...state,
        groceryReady: false,
        groceryError: error,
        loading: {
            ...state.loading,
            grocery: false,
        },
    };
}

export function isCurrentReadSequence(
    activeSession: number,
    expectedSession: number,
    activeSeq: number,
    expectedSeq: number,
): boolean {
    return activeSession === expectedSession && activeSeq === expectedSeq;
}
