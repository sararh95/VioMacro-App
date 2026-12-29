import { getDoc, getDocFromServer, setDoc, Timestamp, query, orderBy, getDocs, runTransaction, increment, limit, writeBatch } from 'firebase/firestore';
import { db } from './firebase/firebase';
import { toLocalDateKey } from '../shared/date-utils';
import { dailyMetricDoc, userDoc, weightHistoryCollection } from './firebase/paths';
import {
    captureSettingsWriteOrigin,
    isSettingsRecord,
    notifyUserSettingsCommitted,
    startupUserDocHandoff,
} from './lib/startup-user-read';

/** A daily goal and the time it was set. */
export type TimedGoal = { calories: number; protein: number; carbs: number; fat: number; at: number };

export interface UserSettings {
    currentWeight?: number;
    goalWeight?: number;
    rateOfChange?: number;
    macroSplit?: { protein: number; carbs: number; fat: number };
    dietaryTags?: string[];
    dailyCalorieTarget?: number;
    allergies?: string[];
    measurementUnit?: 'imperial' | 'metric';
    onboardingCompleted?: boolean;
    phase?: 'fat-loss' | 'maintenance' | 'muscle-gain';
    phaseStartDate?: string;
    bottleSize?: number; // Custom bottle size in ml
    macroMode?: 'percentage' | 'grams';
    macroTargets?: { protein: number; carbs: number; fat: number }; // Exact gram targets
    profileName?: string;
    profileAvatar?: string;
    /** Every goal by the local date it counts from. See features/meal-planning/lib/plan-goal.ts. */
    goalHistory?: Record<string, TimedGoal>;
    updatedAt?: Timestamp;
}

export interface WeightLog {
    id?: string;
    weight?: number; // Make optional as we might log only water/sleep
    date: string;
    energy?: number;
    hunger?: number;
}

export interface DailyLog extends WeightLog {
    waterMl?: number;
    sleepHours?: number;
    sleepQuality?: number;
    sleepNotes?: string;
}

export interface WeightCheckIn extends Omit<WeightLog, 'id' | 'weight'> {
    weight: number;
}

function consumeDevFailure(key: string): boolean {
    if (!import.meta.env.DEV || typeof window === 'undefined') return false;

    const storageKey = `viomacro:e2e:fail:${key}`;
    const value = window.sessionStorage.getItem(storageKey);
    if (!value) return false;

    if (value === 'once') {
        window.sessionStorage.removeItem(storageKey);
    }

    return value === 'once' || value === 'always';
}

function consumeDevDelay(key: string): number {
    if (!import.meta.env.DEV || typeof window === 'undefined') return 0;

    const storageKey = `viomacro:e2e:delay:${key}`;
    const value = window.sessionStorage.getItem(storageKey);
    if (!value) return 0;

    window.sessionStorage.removeItem(storageKey);
    const delay = Number.parseInt(value, 10);
    return Number.isFinite(delay) && delay > 0 ? delay : 0;
}

function wait(ms: number): Promise<void> {
    return new Promise((resolve) => window.setTimeout(resolve, ms));
}

export function createDefaultUserSettings(): UserSettings {
    return {
        macroSplit: { protein: 30, carbs: 35, fat: 35 },
        dailyCalorieTarget: 0,
        dietaryTags: [],
        allergies: [],
        measurementUnit: 'metric',
        onboardingCompleted: false,
        phase: 'maintenance',
        phaseStartDate: new Date().toISOString()
    };
}

export async function getUserSettings(userId: string): Promise<UserSettings | null> {
    // AUD-015: a test hook, one-shot and DEV-only like the others above. The
    // store's initial load has cancellation, and this delay stays AFTER the
    // shared user-doc read so initializeUser never stalls behind it.
    const delay = consumeDevDelay('getUserSettings');

    const settingsRef = userDoc(db, userId);
    const settings = await startupUserDocHandoff.consumeOrReadForSettings(
        userId,
        async () => {
            let snapshot = await getDoc(settingsRef);
            if (snapshot.metadata?.fromCache) {
                snapshot = await getDocFromServer(settingsRef);
            }
            if (snapshot.metadata?.hasPendingWrites) {
                // `getDocFromServer` can still include uncommitted local mutations;
                // read committed server state via a read-only transaction.
                return runTransaction(db, async (transaction) => {
                    const committed = await transaction.get(settingsRef);
                    if (!committed.exists()) return null;
                    const rawSettings = committed.data()?.settings;
                    return isSettingsRecord(rawSettings) ? rawSettings : null;
                });
            }
            if (!snapshot.exists()) return null;
            const rawSettings = snapshot.data()?.settings;
            return isSettingsRecord(rawSettings) ? rawSettings : null;
        },
    );

    if (delay > 0) {
        await wait(delay);
    }

    return isSettingsRecord(settings) ? (settings as UserSettings) : null;
}

export async function updateUserSettings(userId: string, settings: Partial<UserSettings>): Promise<void> {
    const originSession = captureSettingsWriteOrigin();
    startupUserDocHandoff.invalidate(userId);
    const delay = consumeDevDelay('updateUserSettings');
    if (delay > 0) await wait(delay);
    if (consumeDevFailure('updateUserSettings')) {
        throw new Error('Injected updateUserSettings failure');
    }

    const userRef = userDoc(db, userId);
    await setDoc(userRef, {
        settings: {
            ...settings,
            updatedAt: Timestamp.now()
        }
    }, { merge: true });
    startupUserDocHandoff.invalidate(userId);
    notifyUserSettingsCommitted(userId, originSession);
    const afterCommitDelay = consumeDevDelay('updateUserSettingsAfterCommit');
    if (afterCommitDelay > 0) await wait(afterCommitDelay);
}

export async function addWeightLog(userId: string, data: Omit<WeightLog, 'id'>): Promise<void> {
    // AUD-039: Object.keys().includes('weight') is true even when the value is
    // undefined, so { weight: undefined, energy: 4 } was classified as a weight
    // log. Classify on the value instead.
    const isWeightLog = typeof data.weight === 'number' && Number.isFinite(data.weight);
    return logDailyMetric(userId, isWeightLog ? 'weight' : 'biofeedback', data);
}

export async function saveWeightCheckIn(userId: string, data: WeightCheckIn): Promise<void> {
    const originSession = captureSettingsWriteOrigin();
    startupUserDocHandoff.invalidate(userId);
    if (!Number.isFinite(data.weight) || data.weight <= 0 || data.weight >= 1000) {
        throw new Error('Enter a weight greater than 0 and less than 1000.');
    }
    const delay = consumeDevDelay('updateUserSettings');
    if (delay > 0) await wait(delay);
    if (consumeDevFailure('updateUserSettings') || consumeDevFailure('logDailyMetric:weight') || consumeDevFailure('logDailyMetric')) {
        throw new Error('Injected check-in failure');
    }
    const date = data.date.split('T')[0];
    const timestamp = Timestamp.now();
    // The profile and history describe the same check-in. A rejected history
    // write must leave both unchanged. Merge preserves today's water and sleep.
    const batch = writeBatch(db);
    batch.set(userDoc(db, userId), { settings: { currentWeight: data.weight, updatedAt: timestamp } }, { merge: true });
    batch.set(dailyMetricDoc(db, userId, date), { ...data, date, timestamp }, { merge: true });
    await batch.commit();
    startupUserDocHandoff.invalidate(userId);
    notifyUserSettingsCommitted(userId, originSession);
}

export async function logDailyMetric(
    userId: string,
    type: 'weight' | 'water' | 'sleep' | 'biofeedback',
    data: Partial<DailyLog>
): Promise<void> {
    if (consumeDevFailure(`logDailyMetric:${type}`) || consumeDevFailure('logDailyMetric')) {
        throw new Error(`Injected logDailyMetric ${type} failure`);
    }

    // Use YYYY-MM-DD as ID to allow updates
    const dateId = data.date ? data.date.split('T')[0] : toLocalDateKey(new Date());
    const logRef = dailyMetricDoc(db, userId, dateId);

    // We use setDoc with merge: true
    await setDoc(logRef, {
        ...data,
        date: dateId,
        timestamp: Timestamp.now()
    }, { merge: true });
}

/**
 * AUD-047: water quick-add computed `current + amount` from state loaded on the
 * last refresh, so two fast taps both read the same base and one increment was
 * lost. increment() is applied server-side against whatever is actually stored,
 * so concurrent taps add up correctly.
 *
 * AUD-048: the quick-add path also skipped the 0-10000 range check the
 * correction form does, so exceeding the cap produced a Firestore rules
 * rejection reported to the user as a connection problem. The caller clamps
 * before calling; this returns the applied delta so the UI can say when it
 * clamped rather than silently doing less than asked.
 */
export async function addWaterMl(userId: string, deltaMl: number, dateId?: string): Promise<void> {
    if (consumeDevFailure('logDailyMetric:water') || consumeDevFailure('logDailyMetric')) {
        throw new Error('Injected logDailyMetric water failure');
    }
    if (!Number.isFinite(deltaMl) || deltaMl === 0) return;

    const key = dateId ?? toLocalDateKey(new Date());
    const logRef = dailyMetricDoc(db, userId, key);

    await setDoc(logRef, {
        date: key,
        timestamp: Timestamp.now(),
        waterMl: increment(deltaMl),
    }, { merge: true });
}

/**
 * AUD-029: one document per day, so this grows by 365 a year and was read in
 * full on every Progress visit and every water tap. The chart shows 90 days;
 * this is the ceiling that keeps the read proportional to what is displayed.
 */
export const MAX_WEIGHT_HISTORY_DAYS = 400;

export async function getWeightHistory(
    userId: string,
    maxDays: number = MAX_WEIGHT_HISTORY_DAYS,
): Promise<DailyLog[]> {
    if (consumeDevFailure('getWeightHistory')) {
        throw new Error('Injected getWeightHistory failure');
    }

    const historyRef = weightHistoryCollection(db, userId);
    // Descending + limit, then reversed. Ascending + limit would return the
    // OLDEST days and silently drop everything recent -- the opposite of what
    // every caller wants.
    const q = query(historyRef, orderBy('date', 'desc'), limit(maxDays));
    const snapshot = await getDocs(q);
    return snapshot.docs
        .map(doc => ({ id: doc.id, ...doc.data() } as DailyLog))
        .reverse();
}

const INITIAL_USER_READ_TIMEOUT_MS = 10_000;

function withInitReadTimeout<T>(promise: Promise<T>, timeoutMs: number = INITIAL_USER_READ_TIMEOUT_MS): Promise<T> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new Error('Account setup timed out. Please check your connection and try again.'));
        }, timeoutMs);
        promise.then(
            (value) => { clearTimeout(timer); resolve(value); },
            (error) => { clearTimeout(timer); reject(error); },
        );
    });
}

export async function initializeUser(userId: string, email: string | null): Promise<void> {
    const userRef = userDoc(db, userId);
    const delayAfterRead = consumeDevDelay('initializeUserAfterRead');
    const initTimeoutMs = INITIAL_USER_READ_TIMEOUT_MS + delayAfterRead;

    // Bound the complete initialization operation (preliminary read + fallback
    // transaction) with a single application deadline so a stalled transaction
    // can never trap SavedDataGate on Loading forever or expose onboarding defaults.
    await startupUserDocHandoff.beginInitRead(userId, () => withInitReadTimeout((async () => {
        // Fast path for returning accounts: read once and verify against the
        // server if Firestore returned a cache-only snapshot, then share the
        // authoritative settings with `getUserSettings` so startup avoids a
        // duplicate user-doc read AND skips an unnecessary transaction when
        // committed server-backed settings already exist. If local writes are
        // still pending (even on `getDocFromServer`), fall through to the
        // authoritative transaction below so uncommitted writes are never trusted.
        let existing = await getDoc(userRef);
        if (existing.metadata?.fromCache) {
            existing = await getDocFromServer(userRef);
        }
        if (
            !existing.metadata?.hasPendingWrites &&
            existing.exists() &&
            isSettingsRecord(existing.data()?.settings)
        ) {
            return existing.data()!.settings as Record<string, unknown>;
        }

        // Missing account or missing settings field: run the authoritative
        // AUD-010 onboarding transaction inside the shared startup promise so
        // `getUserSettings` waits for and receives the exact settings read or
        // created by the transaction (never resolving early with null/defaults).
        let authoritativeSettings: Record<string, unknown> | null = null;
        await runTransaction(db, async (transaction) => {
            const snapshot = await transaction.get(userRef);

            if (!snapshot.exists()) {
                if (delayAfterRead > 0) {
                    await wait(delayAfterRead);
                }

                const defaults = createDefaultUserSettings();
                transaction.set(userRef, {
                    email,
                    createdAt: Timestamp.now(),
                    settings: defaults
                });
                authoritativeSettings = defaults as Record<string, unknown>;
                return;
            }

            const existingSettings = snapshot.data()?.settings;
            if (!isSettingsRecord(existingSettings)) {
                const defaults = createDefaultUserSettings();
                transaction.set(userRef, {
                    settings: defaults
                }, { merge: true });
                authoritativeSettings = defaults as Record<string, unknown>;
                return;
            }

            authoritativeSettings = existingSettings;
        });

        return authoritativeSettings;
    })(), initTimeoutMs));
}
