import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement, Fragment } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import ts from 'typescript';
import {
    applyGroceryErrorReadiness,
    applyPlanErrorReadiness,
    createStartupUserDocHandoff,
    DEFAULT_STARTUP_HANDOFF_TTL_MS,
    isCurrentReadSequence,
    isSettingsRecord,
    startStartupLoadReadiness,
} from '../../src/services/lib/startup-user-read.ts';

const dataModule = (source: string) =>
    `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;

const compileTs = (filePath: string, jsx = false) =>
    ts.transpileModule(readFileSync(resolve(filePath), 'utf8'), {
        compilerOptions: {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.ESNext,
            ...(jsx ? { jsx: ts.JsxEmit.ReactJSX } : {}),
        },
        fileName: resolve(filePath),
    }).outputText;

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

test('startup user-doc handoff shares one read between initializeUser and getUserSettings (in-flight and fast settle)', async () => {
    let now = 1_000;
    let reads = 0;
    const handoff = createStartupUserDocHandoff<Record<string, unknown> | null>({ now: () => now, ttlMs: 5_000 });

    // 1. In-flight sharing: initializeUser and getUserSettings run concurrently -> 1 Firestore read.
    const first = deferred<Record<string, unknown> | null>();
    const initPromise = handoff.beginInitRead('user-a', () => {
        reads += 1;
        return first.promise;
    });
    const settingsPromise = handoff.consumeOrReadForSettings('user-a', async () => {
        reads += 1;
        return { dailyCalorieTarget: 9999 };
    });
    assert.equal(reads, 1, 'concurrent startup reads must coalesce to 1 getDoc');
    first.resolve({ dailyCalorieTarget: 2100, onboardingCompleted: true });
    const [initSettings, consumedSettings] = await Promise.all([initPromise, settingsPromise]);
    assert.equal(initSettings?.dailyCalorieTarget, 2100);
    assert.equal(consumedSettings, initSettings);

    // 2. One-shot consumption: a second getUserSettings call (e.g. Retry Saved Data) reads fresh.
    const retrySettings = await handoff.consumeOrReadForSettings('user-a', async () => {
        reads += 1;
        return { dailyCalorieTarget: 2250, onboardingCompleted: true };
    });
    assert.equal(reads, 2, 'retry after consumption must issue a fresh read');
    assert.equal(retrySettings?.dailyCalorieTarget, 2250);

    // 3. Fast-settle handoff: initializeUser finishes 2ms before AppProvider effect mounts -> still 1 read.
    await handoff.beginInitRead('user-a', async () => {
        reads += 1;
        return { dailyCalorieTarget: 2300, onboardingCompleted: true };
    });
    now += 2;
    const consumedFast = await handoff.consumeOrReadForSettings('user-a', async () => {
        reads += 1;
        return { dailyCalorieTarget: 9999 };
    });
    assert.equal(reads, 3, 'fast-settled init read must be consumed once by getUserSettings');
    assert.equal(consumedFast?.dailyCalorieTarget, 2300);

    // 4. Pending handoff NEVER expires while still in flight (e.g. slow transaction > 5s),
    //    and TTL starts counting only after settlement.
    const slowPending = deferred<Record<string, unknown> | null>();
    const pendingInit = handoff.beginInitRead('user-a', () => {
        reads += 1;
        return slowPending.promise;
    });
    now += 15_000; // > 5s TTL while still pending!
    const joinedPending = handoff.consumeOrReadForSettings('user-a', async () => {
        reads += 1;
        return { dailyCalorieTarget: 9999 };
    });
    assert.equal(reads, 4, 'pending handoff must remain active past TTL until settled');
    slowPending.resolve({ dailyCalorieTarget: 2250, onboardingCompleted: true });
    assert.deepEqual(await pendingInit, { dailyCalorieTarget: 2250, onboardingCompleted: true });
    assert.deepEqual(await joinedPending, { dailyCalorieTarget: 2250, onboardingCompleted: true });

    // 5. Expired handoff (past TTL AFTER settlement) is ignored and reads fresh.
    await handoff.beginInitRead('user-a', async () => {
        reads += 1;
        return { dailyCalorieTarget: 1800 };
    });
    now += 6_000;
    const expiredSnap = await handoff.consumeOrReadForSettings('user-a', async () => {
        reads += 1;
        return { dailyCalorieTarget: 1950 };
    });
    assert.equal(reads, 6, 'settled handoff past TTL must not be reused');
    assert.equal(expiredSnap?.dailyCalorieTarget, 1950);
    assert.equal(DEFAULT_STARTUP_HANDOFF_TTL_MS, 5_000);
});

test('startup user-doc handoff isolates accounts, clears rejections, and drops on write invalidation', async () => {
    let reads = 0;
    const handoff = createStartupUserDocHandoff<Record<string, unknown> | null>();

    // 1. Account switch clears Account A handoff so Account B never reads A's settings (AUD-015).
    await handoff.beginInitRead('user-a', async () => {
        reads += 1;
        return { dailyCalorieTarget: 1111 };
    });
    handoff.clear();
    const bSettings = await handoff.consumeOrReadForSettings('user-b', async () => {
        reads += 1;
        return { dailyCalorieTarget: 2222 };
    });
    assert.equal(reads, 2);
    assert.equal(bSettings?.dailyCalorieTarget, 2222);

    // 2. Same-account sign-out -> sign-in (clear) also drops prior session handoff.
    await handoff.beginInitRead('user-a', async () => {
        reads += 1;
        return { dailyCalorieTarget: 1111 };
    });
    handoff.clear();
    const freshA = await handoff.consumeOrReadForSettings('user-a', async () => {
        reads += 1;
        return { dailyCalorieTarget: 1500 };
    });
    assert.equal(reads, 4);
    assert.equal(freshA?.dailyCalorieTarget, 1500);

    // 3. Failed init read clears immediately so Retry Saved Data reads fresh (and late A rejection never clears B).
    const failA = deferred<Record<string, unknown> | null>();
    const failingA = handoff.beginInitRead('user-a', () => failA.promise);
    handoff.clear();
    await handoff.beginInitRead('user-b', async () => {
        reads += 1;
        return { dailyCalorieTarget: 2400 };
    });
    failA.reject(new Error('offline A'));
    await assert.rejects(failingA, /offline A/);
    const bAfterAReject = await handoff.consumeOrReadForSettings('user-b', async () => {
        reads += 1;
        return { dailyCalorieTarget: 9999 };
    });
    assert.equal(reads, 5, 'late A rejection must not clear B handoff');
    assert.equal(bAfterAReject?.dailyCalorieTarget, 2400);

    // 4. Write invalidation drops unconsumed handoff so post-write read is fresh.
    await handoff.beginInitRead('user-a', async () => {
        reads += 1;
        return { dailyCalorieTarget: 1700 };
    });
    handoff.invalidate('user-a');
    const afterWrite = await handoff.consumeOrReadForSettings('user-a', async () => {
        reads += 1;
        return { dailyCalorieTarget: 2000 };
    });
    assert.equal(reads, 7);
    assert.equal(afterWrite?.dailyCalorieTarget, 2000);

    // 5. Settings-object check rejects null, undefined, primitives, and arrays.
    assert.equal(isSettingsRecord({ onboardingCompleted: true }), true);
    assert.equal(isSettingsRecord(null), false);
    assert.equal(isSettingsRecord(undefined), false);
    assert.equal(isSettingsRecord([]), false);
    assert.equal(isSettingsRecord('invalid'), false);
});

test('readiness and sequence helpers reset stale readiness on retry/error and drop delayed startup reads', () => {
    const afterFirstGrocery = {
        planReady: true,
        groceryReady: true,
        planError: null,
        groceryError: null,
        loading: { initial: false, plan: false, grocery: false },
    };
    const duringRetry = startStartupLoadReadiness(afterFirstGrocery);
    assert.equal(duringRetry.groceryReady, false, 'Retry Saved Data must reset groceryReady while replacement read is pending');
    assert.equal(duringRetry.planReady, false, 'Retry Saved Data must reset planReady while replacement read is pending');
    assert.deepEqual(duringRetry.loading, { initial: true, plan: true, grocery: true });

    const afterGroceryFailure = applyGroceryErrorReadiness(afterFirstGrocery, 'Could not load your grocery list.');
    assert.equal(afterGroceryFailure.groceryReady, false);
    assert.equal(afterGroceryFailure.loading.grocery, false);
    assert.equal(afterGroceryFailure.groceryError, 'Could not load your grocery list.');

    const afterPlanFailure = applyPlanErrorReadiness(afterFirstGrocery, 'Could not load your weekly plan.');
    assert.equal(afterPlanFailure.planReady, false);
    assert.equal(afterPlanFailure.loading.plan, false);
    assert.equal(afterPlanFailure.planError, 'Could not load your weekly plan.');

    assert.equal(isCurrentReadSequence(1, 1, 1, 1), true);
    assert.equal(isCurrentReadSequence(1, 1, 2, 1), false, 'delayed startup plan read must not overwrite confirmed plan');
    assert.equal(isCurrentReadSequence(2, 1, 1, 1), false, 'prior account session read must be dropped');
});

test('behavioral (Finding 2): initializeUser transaction hands off authoritative settings without resolving null early', async () => {
    const key = `startupUserService_${Math.random()}`;
    const txGate = deferred<void>();
    const harnessState = {
        getDocReads: 0,
        serverDocReads: 0,
        transactions: 0,
        preliminarySnapshot: { exists: () => true, metadata: { fromCache: false, hasPendingWrites: false }, data: () => ({ settings: { dailyCalorieTarget: 2100, onboardingCompleted: true } }) } as { exists: () => boolean; metadata?: { fromCache: boolean; hasPendingWrites?: boolean }; data: () => Record<string, unknown> | undefined },
        serverSnapshot: { exists: () => true, metadata: { fromCache: false, hasPendingWrites: false }, data: () => ({ settings: { dailyCalorieTarget: 2250, onboardingCompleted: true } }) } as { exists: () => boolean; metadata?: { fromCache: boolean; hasPendingWrites?: boolean }; data: () => Record<string, unknown> | undefined },
        failServerDoc: false,
        failTx: false,
        txSnapshot: { exists: () => true, data: () => ({ settings: { dailyCalorieTarget: 2250, onboardingCompleted: true } }) } as { exists: () => boolean; data: () => Record<string, unknown> | undefined },
        txWrites: [] as unknown[],
        waitForTxGate: false,
        txGate,
    };
    Object.assign(globalThis, { [key]: harnessState });

    const firebaseMod = dataModule(`
        const s = globalThis[${JSON.stringify(key)}];
        export const Timestamp = { now: () => ({ seconds: 1, nanoseconds: 0 }) };
        export async function getDoc() { s.getDocReads += 1; return s.preliminarySnapshot; }
        export async function getDocFromServer() {
            s.serverDocReads += 1;
            if (s.failServerDoc) throw new Error('offline user server read failed');
            return s.serverSnapshot;
        }
        export async function setDoc() {}
        export async function getDocs() { return { docs: [] }; }
        export const query = (...args) => args;
        export const orderBy = (...args) => args;
        export const limit = (...args) => args;
        export const increment = (v) => v;
        export const writeBatch = () => ({ set() {}, commit: async () => {} });
        export async function runTransaction(_db, fn) {
            s.transactions += 1;
            if (s.waitForTxGate) await s.txGate.promise;
            if (s.failTx) throw new Error('transaction failed');
            const tx = {
                get: async () => s.txSnapshot,
                set: (_ref, payload) => { s.txWrites.push(payload); },
            };
            return fn(tx);
        }
    `);
    const startupMod = dataModule(compileTs('src/services/lib/startup-user-read.ts'));
    const userServiceMod = dataModule(
        compileTs('src/services/userService.ts')
            .replaceAll("'firebase/firestore'", JSON.stringify(firebaseMod))
            .replaceAll("'./firebase/firebase'", JSON.stringify(dataModule('export const db = {};')))
            .replaceAll("'../shared/date-utils'", JSON.stringify(dataModule('export const toLocalDateKey = () => "2026-12-29";')))
            .replaceAll("'./firebase/paths'", JSON.stringify(dataModule('export const userDoc = (_db, uid) => uid; export const dailyMetricDoc = () => "m"; export const weightHistoryCollection = () => "w";')))
            .replaceAll("'./lib/startup-user-read'", JSON.stringify(startupMod))
            .replaceAll('import.meta.env.DEV', 'false'),
    );

    const { initializeUser, getUserSettings } = await import(userServiceMod);

    // 1. Returning account fast path (server-backed): 1 getDoc, 0 getDocFromServer, 0 transactions.
    const fastInit = initializeUser('user-returning', 'r@example.com');
    const fastSettings = getUserSettings('user-returning');
    await fastInit;
    assert.deepEqual(await fastSettings, { dailyCalorieTarget: 2100, onboardingCompleted: true });
    assert.equal(harnessState.getDocReads, 1);
    assert.equal(harnessState.serverDocReads, 0);
    assert.equal(harnessState.transactions, 0);

    // 1b. Finding 2 (R5): Cache-only user settings (fromCache: true) MUST be verified via
    //     getDocFromServer before accepting initialization, and reject if server is unreachable.
    harnessState.preliminarySnapshot = {
        exists: () => true,
        metadata: { fromCache: true },
        data: () => ({ settings: { dailyCalorieTarget: 0, onboardingCompleted: false } }),
    };
    harnessState.serverSnapshot = {
        exists: () => true,
        metadata: { fromCache: false },
        data: () => ({ settings: { dailyCalorieTarget: 2250, onboardingCompleted: true } }),
    };
    const cachedInit = initializeUser('user-cached', 'c@example.com');
    const cachedSettings = await getUserSettings('user-cached');
    await cachedInit;
    assert.deepEqual(cachedSettings, { dailyCalorieTarget: 2250, onboardingCompleted: true });
    assert.equal(harnessState.serverDocReads, 1);

    // 1c. Finding 2 (R6/R7): Even when BOTH `getDoc` (including `fromCache: true`) and
    //     `getDocFromServer` return `hasPendingWrites: true`, `initializeUser` and independent
    //     `getUserSettings` MUST fall through to `runTransaction` to read committed server state
    //     so a subsequently rejected pending onboarding write is never accepted as authoritative.
    const pendingServerSnapshot = {
        exists: () => true,
        metadata: { fromCache: false, hasPendingWrites: true },
        data: () => ({ settings: { dailyCalorieTarget: 2444, onboardingCompleted: true } }),
    };
    harnessState.preliminarySnapshot = {
        ...pendingServerSnapshot,
        metadata: { fromCache: true, hasPendingWrites: true },
    };
    harnessState.serverSnapshot = pendingServerSnapshot;
    harnessState.txSnapshot = {
        exists: () => true,
        data: () => ({ settings: { dailyCalorieTarget: 0, onboardingCompleted: false } }),
    };
    const txBeforePending = harnessState.transactions;
    const serverReadsBeforePending = harnessState.serverDocReads;
    const pendingWriteInit = initializeUser('user-pending-write', 'pw@example.com');
    const pendingWriteSettings = await getUserSettings('user-pending-write');
    await pendingWriteInit;
    assert.deepEqual(pendingWriteSettings, { dailyCalorieTarget: 0, onboardingCompleted: false });
    assert.equal(harnessState.serverDocReads, serverReadsBeforePending + 1, 'cache-only pending snapshot must check getDocFromServer before falling through to transaction');
    assert.equal(harnessState.transactions, txBeforePending + 1, 'pending-write init must fall through to authoritative transaction');

    // Independent getUserSettings (without handoff) when BOTH getDoc (fromCache) and
    // getDocFromServer carry hasPendingWrites: true also reads committed server state via transaction.
    const independentPendingSettings = await getUserSettings('user-pending-write');
    assert.deepEqual(independentPendingSettings, { dailyCalorieTarget: 0, onboardingCompleted: false });
    assert.equal(harnessState.serverDocReads, serverReadsBeforePending + 2);
    assert.equal(harnessState.transactions, txBeforePending + 2, 'independent pending-write settings read must also use transaction');

    // If the pending-write transaction fails (e.g. offline), rejection propagates for recovery.
    harnessState.failTx = true;
    await assert.rejects(initializeUser('user-pending-fail', 'pf@example.com'), /transaction failed/);
    await assert.rejects(getUserSettings('user-pending-fail'), /transaction failed/);
    harnessState.failTx = false;

    harnessState.preliminarySnapshot = {
        exists: () => true,
        metadata: { fromCache: true, hasPendingWrites: false },
        data: () => ({ settings: { dailyCalorieTarget: 0, onboardingCompleted: false } }),
    };
    harnessState.failServerDoc = true;
    await assert.rejects(initializeUser('user-cached-offline', 'co@example.com'), /offline user server read failed/);
    // Finding 1 (R5): A delayed getUserSettings call after failed initialization consumes
    // the failed handoff once and rejects instead of reading independently and returning null.
    await assert.rejects(getUserSettings('user-cached-offline'), /offline user server read failed/);
    harnessState.failServerDoc = false;
    harnessState.preliminarySnapshot = { exists: () => false, metadata: { fromCache: false, hasPendingWrites: false }, data: () => undefined };

    // 2. Preliminary getDoc reports missing, while runTransaction discovers an existing
    //    completed 2,250-kcal profile. getUserSettings MUST wait for the transaction
    //    and return 2,250 kcal + onboardingCompleted: true (never null/default onboarding).
    harnessState.preliminarySnapshot = { exists: () => false, data: () => undefined };
    harnessState.txSnapshot = {
        exists: () => true,
        data: () => ({ settings: { dailyCalorieTarget: 2250, onboardingCompleted: true } }),
    };
    harnessState.waitForTxGate = true;

    let settingsSettledEarly = false;
    const recoveryInit = initializeUser('user-recover', 'rec@example.com');
    const recoverySettingsPromise = getUserSettings('user-recover').then((res: unknown) => {
        settingsSettledEarly = true;
        return res;
    });

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(settingsSettledEarly, false, 'getUserSettings must not resolve while initializeUser transaction is pending');

    txGate.resolve();
    await recoveryInit;
    const recovered = await recoverySettingsPromise;
    assert.deepEqual(recovered, { dailyCalorieTarget: 2250, onboardingCompleted: true });
    assert.equal(harnessState.transactions, txBeforePending + 4);
    assert.equal(harnessState.txWrites.length, 0, 'existing settings discovered in transaction must not be overwritten');

    // 3. Truly new account (missing in both getDoc and transaction) hands off created defaults.
    harnessState.waitForTxGate = false;
    harnessState.txSnapshot = { exists: () => false, data: () => undefined };
    const newInit = initializeUser('user-new', 'new@example.com');
    const newSettings = await getUserSettings('user-new');
    await newInit;
    assert.equal(newSettings?.onboardingCompleted, false);
    assert.equal(newSettings?.dailyCalorieTarget, 0);
    assert.equal(harnessState.txWrites.length, 1);

    // 4. Finding 4 (R4): A stalled fallback runTransaction hits the application timeout,
    //    clears the handoff so neither initializeUser nor getUserSettings stalls or exposes
    //    onboarding defaults, and a subsequent retry recovers cleanly.
    const stalledTx = deferred<void>();
    harnessState.waitForTxGate = true;
    harnessState.txGate = stalledTx;
    harnessState.txSnapshot = { exists: () => true, data: () => ({ settings: { dailyCalorieTarget: 2400, onboardingCompleted: true } }) };
    const scheduled: Array<() => void> = [];
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    Object.assign(globalThis, {
        setTimeout: (fn: () => void, ms?: number) => {
            if (ms && ms >= 10_000) {
                scheduled.push(fn);
                return scheduled.length;
            }
            return origSetTimeout(fn, ms);
        },
        clearTimeout: (id: unknown) => {
            if (typeof id === 'number' && id <= scheduled.length) return;
            origClearTimeout(id as ReturnType<typeof setTimeout>);
        },
    });
    try {
        const stalledInit = initializeUser('user-stalled-tx', 'stalled@example.com');
        const stalledSettings = getUserSettings('user-stalled-tx');
        await new Promise((r) => origSetTimeout(r, 15));
        assert.equal(scheduled.length, 1, 'complete initializeUser including fallback transaction must schedule timeout');
        scheduled[0]();
        await assert.rejects(stalledInit, /Account setup timed out/);
        await assert.rejects(stalledSettings, /Account setup timed out/);

        // Subsequent retry runs fresh and returns authoritative settings even if the old tx settles later.
        harnessState.waitForTxGate = false;
        const freshInit = initializeUser('user-stalled-tx', 'stalled@example.com');
        const freshSettings = await getUserSettings('user-stalled-tx');
        await freshInit;
        assert.deepEqual(freshSettings, { dailyCalorieTarget: 2400, onboardingCompleted: true });
        stalledTx.resolve();

        // 5. Finding 1 (R5): If initializeUser times out BEFORE getUserSettings is even invoked,
        //    the delayed getUserSettings consumes the failed handoff once and rejects (never
        //    issuing a competing read that could publish onboarding defaults), and a subsequent
        //    retry reads fresh.
        const delayedTx = deferred<void>();
        harnessState.waitForTxGate = true;
        harnessState.txGate = delayedTx;
        const delayedInit = initializeUser('user-delayed-consumer', 'dc@example.com');
        await new Promise((r) => origSetTimeout(r, 15));
        scheduled[scheduled.length - 1]();
        await assert.rejects(delayedInit, /Account setup timed out/);

        // Delayed store effect arrives AFTER init already failed: must receive the rejection.
        await assert.rejects(getUserSettings('user-delayed-consumer'), /Account setup timed out/);

        // Now user retries -> reads fresh and succeeds with authoritative 2,400-kcal settings.
        harnessState.waitForTxGate = false;
        const afterRetryInit = initializeUser('user-delayed-consumer', 'dc@example.com');
        const afterRetrySettings = await getUserSettings('user-delayed-consumer');
        await afterRetryInit;
        assert.deepEqual(afterRetrySettings, { dailyCalorieTarget: 2400, onboardingCompleted: true });
        delayedTx.resolve();
    } finally {
        Object.assign(globalThis, { setTimeout: origSetTimeout, clearTimeout: origClearTimeout });
    }
});

test('behavioral (Finding 3 R4): overlapping Retry Saved Data and Retry setup never deadlock SavedDataGate initializing state', async () => {
    const key = `authRetryOverlap_${Math.random()}`;
    const firstRetry = deferred<void>();
    const secondRetry = deferred<void>();
    let initCalls = 0;
    let authListener: ((u: { uid: string; email: string } | null) => void) | null = null;
    const harnessState = {
        get initCalls() { return initCalls; },
        setListener(cb: (u: { uid: string; email: string } | null) => void) { authListener = cb; },
        async runInit() {
            initCalls += 1;
            if (initCalls === 1) throw new Error('initial failure');
            if (initCalls === 2) return firstRetry.promise;
            return secondRetry.promise;
        },
    };
    Object.assign(globalThis, { [key]: harnessState });

    const reactStub = dataModule(`
        let activeInstance = null;
        export function createContext(defaultValue) {
            return { _current: defaultValue, Provider({ value, children }) { this._current = value; if (activeInstance) activeInstance.latestValue = value; return children; } };
        }
        export function useContext(ctx) { return ctx._current; }
        export function useRef(initial) {
            const inst = activeInstance; const i = inst.cursor++;
            if (!(i in inst.hooks)) inst.hooks[i] = { current: initial };
            return inst.hooks[i];
        }
        export function useState(initial) {
            const inst = activeInstance; const i = inst.cursor++;
            if (!(i in inst.hooks)) inst.hooks[i] = typeof initial === 'function' ? initial() : initial;
            const setState = (next) => { inst.hooks[i] = typeof next === 'function' ? next(inst.hooks[i]) : next; inst.scheduleRender(); };
            return [inst.hooks[i], setState];
        }
        export function useCallback(fn, deps) {
            const inst = activeInstance; const i = inst.cursor++; const prev = inst.hooks[i];
            if (!prev || !deps || deps.some((d, idx) => !Object.is(d, prev.deps[idx]))) inst.hooks[i] = { fn, deps };
            return inst.hooks[i].fn;
        }
        export function useMemo(fn, deps) {
            const inst = activeInstance; const i = inst.cursor++; const prev = inst.hooks[i];
            if (!prev || !deps || deps.some((d, idx) => !Object.is(d, prev.deps[idx]))) inst.hooks[i] = { value: fn(), deps };
            return inst.hooks[i].value;
        }
        export function useEffect(fn, deps) {
            const inst = activeInstance; const i = inst.cursor++; const prev = inst.effects[i];
            const changed = !prev || !deps || deps.some((d, idx) => !Object.is(d, prev.deps[idx]));
            if (changed) {
                inst.effects[i] = { deps, cleanup: prev?.cleanup ?? null };
                inst.pendingEffects.push(() => { prev?.cleanup?.(); const c = fn(); inst.effects[i] = { deps, cleanup: typeof c === 'function' ? c : null }; });
            }
        }
        export function mountProvider(Component) {
            const inst = {
                hooks: {}, effects: {}, pendingEffects: [], cursor: 0, latestValue: null, rendering: false, dirty: false,
                scheduleRender() { if (inst.rendering) { inst.dirty = true; return; } inst.render(); },
                render() {
                    inst.rendering = true;
                    try {
                        do {
                            inst.dirty = false; activeInstance = inst; inst.cursor = 0;
                            const el = Component({ children: null });
                            if (el && el.props && 'value' in el.props) inst.latestValue = el.props.value;
                            for (const run of inst.pendingEffects.splice(0)) run();
                        } while (inst.dirty);
                    } finally { inst.rendering = false; }
                },
            };
            inst.render();
            return inst;
        }
    `);
    const jsxRuntimeStub = dataModule(`export const jsx = (type, props) => ({ type, props }); export const jsxs = jsx;`);
    const firebaseAuthStub = dataModule(`
        const s = globalThis[${JSON.stringify(key)}];
        export function onAuthStateChanged(_auth, cb) { s.setListener(cb); return () => {}; }
        export class GoogleAuthProvider {}
        export const signInWithPopup = async () => {};
        export const signOut = async () => {};
        export const signInWithEmailAndPassword = async () => {};
        export const createUserWithEmailAndPassword = async () => {};
        export const updateProfile = async () => {};
    `);
    const firebaseAppStub = dataModule(`export const auth = { currentUser: { uid: 'uid-overlap', email: 'o@example.com' } };`);
    const userServiceStub = dataModule(`const s = globalThis[${JSON.stringify(key)}]; export const initializeUser = () => s.runInit();`);

    const authSource = compileTs('src/app/providers/auth-context.tsx', true)
        .replace(/(['"])react\/jsx-runtime\1/g, JSON.stringify(jsxRuntimeStub))
        .replace(/(['"])react\1/g, JSON.stringify(reactStub))
        .replace(/(['"])firebase\/auth\1/g, JSON.stringify(firebaseAuthStub))
        .replace(/(['"])\.\.\/\.\.\/services\/firebase\/firebase\1/g, JSON.stringify(firebaseAppStub))
        .replace(/(['"])\.\.\/\.\.\/services\/userService\1/g, JSON.stringify(userServiceStub))
        .replace(/(['"])\.\.\/\.\.\/services\/lib\/startup-user-read\1/g, JSON.stringify(dataModule('export const clearStartupUserRead = () => {};')))
        .replace(/(['"])\.\.\/\.\.\/features\/recipes\/lib\/recipe-cache-registry\1/g, JSON.stringify(dataModule('export const clearAllRecipeCaches = () => {};')));

    const { AuthProvider } = await import(dataModule(authSource));
    const { mountProvider } = await import(reactStub);
    const inst = mountProvider(AuthProvider);

    // Trigger initial sign-in -> initial initializeUser fails, initError set, initializing false.
    authListener!({ uid: 'uid-overlap', email: 'o@example.com' });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(inst.latestValue.initializing, false);
    assert.ok(inst.latestValue.initError);

    // 1. Click Retry Saved Data (blockOutlet: true), then overlap Retry setup (blockOutlet: false).
    const blockingRetry = inst.latestValue.retryInitialize({ blockOutlet: true });
    assert.equal(inst.latestValue.initializing, true);
    const nonBlockingOverlap = inst.latestValue.retryInitialize();
    assert.equal(initCalls, 2, 'overlapping retry buttons must coalesce into one operation');

    firstRetry.resolve();
    await Promise.all([blockingRetry, nonBlockingOverlap]);
    assert.equal(inst.latestValue.initializing, false, 'SavedDataGate must unlock once coalesced recovery settles');
    assert.equal(inst.latestValue.initError, null);

    // 2. Reverse order: non-blocking Retry setup starts first, then Retry Saved Data upgrades to blockOutlet: true.
    const nonBlockingFirst = inst.latestValue.retryInitialize();
    const blockingUpgrade = inst.latestValue.retryInitialize({ blockOutlet: true });
    assert.equal(inst.latestValue.initializing, true);
    assert.equal(initCalls, 3, 'upgraded retry must still coalesce onto the single in-flight operation');

    secondRetry.resolve();
    await Promise.all([nonBlockingFirst, blockingUpgrade]);
    assert.equal(inst.latestValue.initializing, false, 'upgraded blocking retry must also release initializing on settle');
    assert.equal(inst.latestValue.initError, null);
});

test('behavioral (Finding 5): getMealPlanByDate verifies cache-only empty snapshots against server without extra online reads', async () => {
    const key = `startupPlanService_${Math.random()}`;
    const harnessState = {
        fromCache: false,
        empty: true,
        serverDocs: [] as Array<{ id: string; data: () => Record<string, unknown>; metadata: { hasPendingWrites: boolean } }>,
        serverReads: 0,
        failServer: false,
    };
    Object.assign(globalThis, { [key]: harnessState });

    const firebaseMod = dataModule(`
        const s = globalThis[${JSON.stringify(key)}];
        export const query = (...args) => args;
        export const where = (...args) => args;
        export const orderBy = (...args) => args;
        export const limit = (...args) => args;
        export const Timestamp = { now: () => ({ seconds: 1, nanoseconds: 0 }) };
        export class FieldPath { constructor(...parts) { this.parts = parts; } }
        export async function getDocs() {
            return { docs: [], empty: s.empty, metadata: { fromCache: s.fromCache } };
        }
        export async function getDocsFromServer() {
            s.serverReads += 1;
            if (s.failServer) throw new Error('offline server read failed');
            return { docs: s.serverDocs, empty: s.serverDocs.length === 0, metadata: { fromCache: false } };
        }
        export async function getDoc() { return { exists: () => false, data: () => undefined, metadata: { hasPendingWrites: false } }; }
        export async function updateDoc() {}
        export async function runTransaction() {}
    `);
    const planServiceMod = dataModule(
        compileTs('src/features/meal-planning/planService.ts')
            .replaceAll("'firebase/firestore'", JSON.stringify(firebaseMod))
            .replaceAll("'../../services/firebase/firebase'", JSON.stringify(dataModule('export const db = {};')))
            .replaceAll("'../../services/firebase/paths'", JSON.stringify(dataModule('export const mealPlanDoc = () => "p"; export const mealPlansCollection = () => "plans";')))
            .replaceAll("'./lib/plan-limits'", JSON.stringify(dataModule('export const assertPlanWithinLimits = () => {};')))
            .replaceAll("'./plan-drafts'", JSON.stringify(dataModule('export const getSavedPlanVersion = () => null; export const sameSavedPlanVersion = () => true; export class PlanDraftConflictError extends Error {}')))
            .replaceAll("'./lib/meal-status'", JSON.stringify(dataModule('export const assertMealStatusWithinLimits = () => {}; export const extractMealStatus = (p) => ({ plan: p, mealStatus: {} }); export const hydratePlanStatus = (p) => p;')))
            .replaceAll('import.meta.env.DEV', 'false'),
    );

    const { getMealPlanByDate } = await import(planServiceMod);

    // 1. Online empty snapshot (fromCache: false) returns null with 0 server fallback reads.
    assert.equal(await getMealPlanByDate('uid-1', '2026-12-28'), null);
    assert.equal(harnessState.serverReads, 0);

    // 2. Cache-only empty snapshot (fromCache: true) verifies with server and returns server plan.
    harnessState.fromCache = true;
    harnessState.serverDocs = [{
        id: '2026-12-28',
        data: () => ({ weekStart: '2026-12-28', weekEnd: '2027-01-03', goal: 'Maintenance', days: [] }),
        metadata: { hasPendingWrites: false },
    }];
    const recoveredPlan = await getMealPlanByDate('uid-1', '2026-12-28');
    assert.equal(recoveredPlan?.id, '2026-12-28');
    assert.equal(harnessState.serverReads, 1);

    // 3. Cache-only empty snapshot while offline rejects instead of returning null.
    harnessState.failServer = true;
    await assert.rejects(getMealPlanByDate('uid-1', '2026-12-28'), /offline server read failed/);
    assert.equal(harnessState.serverReads, 2);
});

test('behavioral (Findings 3 & 4): store reconciles superseded startup plan read independently of stalled acknowledgeOwnTicks and keeps Grocery recoverable when offline write supersedes refresh', async () => {
    const key = `startupStoreBehavior_${Math.random()}`;
    const startupPlan = deferred<Record<string, unknown> | null>();
    const refreshPlanResult = deferred<Record<string, unknown> | null>();
    const stalledAcknowledge = deferred<Record<string, unknown> | null>();
    const queuedOfflineGroceryWrite = deferred<void>();
    const slowGroceryRefresh = deferred<Array<Record<string, unknown>>>();

    const harnessState = {
        planDateCalls: 0,
        getMealPlanCalls: 0,
        groceryListCalls: 0,
        toggleMealCalls: 0,
        startupPlan,
        refreshPlanResult,
        stalledAcknowledge,
        queuedOfflineGroceryWrite,
        slowGroceryRefresh,
    };
    Object.assign(globalThis, { [key]: harnessState });

    // Minimal synchronous React hooks harness so we run the REAL AppProvider logic in Node.
    const reactStub = dataModule(`
        let activeInstance = null;
        export function createContext(defaultValue) {
            return {
                _current: defaultValue,
                Provider({ value, children }) {
                    this._current = value;
                    if (activeInstance) activeInstance.latestValue = value;
                    return children;
                },
            };
        }
        export function useContext(ctx) { return ctx._current; }
        export function useRef(initial) {
            const inst = activeInstance;
            const i = inst.cursor++;
            if (!(i in inst.hooks)) inst.hooks[i] = { current: initial };
            return inst.hooks[i];
        }
        export function useState(initial) {
            const inst = activeInstance;
            const i = inst.cursor++;
            if (!(i in inst.hooks)) inst.hooks[i] = typeof initial === 'function' ? initial() : initial;
            const setState = (next) => {
                inst.hooks[i] = typeof next === 'function' ? next(inst.hooks[i]) : next;
                inst.scheduleRender();
            };
            return [inst.hooks[i], setState];
        }
        export function useReducer(reducer, initial) {
            const inst = activeInstance;
            const i = inst.cursor++;
            if (!(i in inst.hooks)) inst.hooks[i] = initial;
            const dispatch = (action) => {
                inst.hooks[i] = reducer(inst.hooks[i], action);
                inst.scheduleRender();
            };
            return [inst.hooks[i], dispatch];
        }
        export function useCallback(fn, deps) {
            const inst = activeInstance;
            const i = inst.cursor++;
            const prev = inst.hooks[i];
            if (!prev || !deps || deps.some((d, idx) => !Object.is(d, prev.deps[idx]))) {
                inst.hooks[i] = { fn, deps };
            }
            return inst.hooks[i].fn;
        }
        export function useMemo(fn, deps) {
            const inst = activeInstance;
            const i = inst.cursor++;
            const prev = inst.hooks[i];
            if (!prev || !deps || deps.some((d, idx) => !Object.is(d, prev.deps[idx]))) {
                inst.hooks[i] = { value: fn(), deps };
            }
            return inst.hooks[i].value;
        }
        export function useEffect(fn, deps) {
            const inst = activeInstance;
            const i = inst.cursor++;
            const prev = inst.effects[i];
            const changed = !prev || !deps || deps.some((d, idx) => !Object.is(d, prev.deps[idx]));
            if (changed) {
                inst.effects[i] = { deps, cleanup: prev?.cleanup ?? null };
                inst.pendingEffects.push(() => {
                    prev?.cleanup?.();
                    const cleanup = fn();
                    inst.effects[i] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : null };
                });
            }
        }
        export function mountProvider(Component) {
            const inst = {
                hooks: {},
                effects: {},
                pendingEffects: [],
                cursor: 0,
                latestValue: null,
                rendering: false,
                dirty: false,
                scheduleRender() {
                    if (inst.rendering) {
                        inst.dirty = true;
                        return;
                    }
                    inst.render();
                },
                render() {
                    inst.rendering = true;
                    try {
                        do {
                            inst.dirty = false;
                            activeInstance = inst;
                            inst.cursor = 0;
                            const element = Component({ children: null });
                            if (element && element.props && 'value' in element.props) {
                                inst.latestValue = element.props.value;
                            }
                            const effects = inst.pendingEffects.splice(0);
                            for (const run of effects) run();
                        } while (inst.dirty);
                    } finally {
                        inst.rendering = false;
                    }
                },
            };
            inst.render();
            return inst;
        }
    `);

    const jsxRuntimeStub = dataModule(`
        export const jsx = (type, props) => ({ type, props });
        export const jsxs = jsx;
    `);
    const firestoreStub = dataModule(`export class Timestamp { constructor(s, n) { this.seconds = s; this.nanoseconds = n; } }`);
    const authUser = { uid: 'uid-behavior' };
    const authStub = dataModule(`
        export const currentUser = { uid: 'uid-behavior' };
        export const useAuth = () => ({ user: currentUser });
    `);
    const userServiceStub = dataModule(`
        export const createDefaultUserSettings = () => ({ onboardingCompleted: false, dailyCalorieTarget: 0 });
        export const getUserSettings = async () => ({ onboardingCompleted: true, dailyCalorieTarget: 2100 });
        export const updateUserSettings = async () => {};
        export const saveWeightCheckIn = async () => {};
    `);
    const planServiceStub = dataModule(`
        const s = globalThis[${JSON.stringify(key)}];
        export async function getMealPlanByDate() {
            s.planDateCalls += 1;
            return s.planDateCalls === 1 ? s.startupPlan.promise : s.refreshPlanResult.promise;
        }
        export async function getMealPlan() {
            s.getMealPlanCalls += 1;
            return (s.laterWeekReads?.shift() ?? s.stalledAcknowledge).promise;
        }
        export async function toggleMealStatus() { s.toggleMealCalls += 1; await s.laterTickWrites?.shift()?.promise; }
        export async function updateMealPlan() {}
        export async function saveMealPlan() { return '2026-12-28'; }
    `);
    const shoppingServiceStub = dataModule(`
        const s = globalThis[${JSON.stringify(key)}];
        export async function getGroceryList() {
            s.groceryListCalls += 1;
            if (s.groceryListCalls === 1) {
                return [{ id: 'g1', name: 'Spinach', quantity: 1, unit: 'bag', aisle: 'Produce', isChecked: false, source: 'manual' }];
            }
            return s.slowGroceryRefresh.promise;
        }
        export async function toggleGroceryItem() { return s.queuedOfflineGroceryWrite.promise; }
        export async function addGroceryItem() { return 'g2'; }
        export async function deleteGroceryItem() {}
        export async function clearCheckedItems() {}
    `);
    const dateUtilsStub = dataModule(`
        export const getWeekStartKey = () => '2026-12-28';
        export const toLocalDateKey = () => '2026-12-29';
    `);
    const startupReadMod = dataModule(compileTs('src/services/lib/startup-user-read.ts'));
    const mealStatusMod = dataModule(compileTs('src/features/meal-planning/lib/meal-status.ts'));
    const planDraftsStub = dataModule(`
        export const readPlanDraftState = () => ({ drafts: {}, metadata: {}, warning: null });
        export const patchPlanDraftWeek = () => ({ drafts: {}, metadata: {}, warning: null });
        export const planDraftStorageKey = () => 'k';
        export const getSavedPlanVersion = () => null;
        export const sameSavedPlanVersion = () => true;
        export const samePlanStructure = () => true;
        export const matchesOwnSavedTicks = () => false;
        export const draftBaseVersion = () => null;
        export const applyDraftTicks = (p) => p;
        export const planSaveInput = (p) => p;
    `);

    const prevWindow = globalThis.window;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const waitingTimers = new Map<ReturnType<typeof setTimeout>, () => void>();
    Object.assign(globalThis, {
        window: {
            setTimeout: (fn: () => void, ms: number) => {
                const id = globalThis.setTimeout(fn, ms);
                timers.add(id);
                waitingTimers.set(id, fn);
                return id;
            },
            clearTimeout: (id: ReturnType<typeof setTimeout>) => {
                timers.delete(id);
                waitingTimers.delete(id);
                globalThis.clearTimeout(id);
            },
            addEventListener: () => {},
            removeEventListener: () => {},
        },
    });
    try {
        const storeSource = compileTs('src/app/providers/store.tsx', true)
            .replace(/(['"])react\/jsx-runtime\1/g, JSON.stringify(jsxRuntimeStub))
            .replace(/(['"])react\1/g, JSON.stringify(reactStub))
            .replace(/(['"])firebase\/firestore\1/g, JSON.stringify(firestoreStub))
            .replace(/(['"])\.\.\/\.\.\/services\/firebase\/firebase\1/g, JSON.stringify(dataModule(`export const auth = { currentUser: ${JSON.stringify(authUser)} };`)))
            .replace(/(['"])\.\/auth-context\1/g, JSON.stringify(authStub))
            .replace(/(['"])\.\.\/\.\.\/services\/userService\1/g, JSON.stringify(userServiceStub))
            .replace(/(['"])\.\.\/\.\.\/services\/lib\/startup-user-read\1/g, JSON.stringify(startupReadMod))
            .replace(/(['"])\.\.\/\.\.\/features\/meal-planning\/planService\1/g, JSON.stringify(planServiceStub))
            .replace(/(['"])\.\.\/\.\.\/features\/groceries\/shoppingService\1/g, JSON.stringify(shoppingServiceStub))
            .replace(/(['"])\.\.\/\.\.\/shared\/date-utils\1/g, JSON.stringify(dateUtilsStub))
            .replace(/(['"])\.\.\/\.\.\/shared\/pending-saves\1/g, JSON.stringify(dataModule('export const trackSave = (p) => p;')))
            .replace(/(['"])\.\.\/\.\.\/features\/meal-planning\/lib\/plan-goal\1/g, JSON.stringify(dataModule('export const withGoalStart = (_s, x) => x;')))
            .replace(/(['"])\.\.\/\.\.\/features\/meal-planning\/lib\/meal-status\1/g, JSON.stringify(mealStatusMod))
            .replace(/(['"])\.\.\/\.\.\/features\/meal-planning\/plan-drafts\1/g, JSON.stringify(planDraftsStub));

        const { AppProvider } = await import(dataModule(storeSource));
        const { mountProvider } = await import(reactStub);
        const inst = mountProvider(AppProvider);

        // Wait for initial settings + initial grocery list to settle while startup plan stays pending.
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(inst.latestValue.planReady, false);
        assert.equal(inst.latestValue.loading.plan, true);
        assert.equal(inst.latestValue.groceryReady, true);
        assert.equal(inst.latestValue.groceryLoadedOnce, true);

        // --- Finding 3 trace ---
        // Planner ticks a meal in the current week while startup plan is still pending
        // AND acknowledgeOwnTicks's getMealPlan() stalls indefinitely.
        const currentWeekPlan = {
            id: '2026-12-28',
            weekStart: '2026-12-28',
            weekEnd: '2027-01-03',
            goal: 'Maintenance',
            days: [{ date: '2026-12-29', dayName: 'Tue', totalCalories: 500, meals: [{ id: 'm1', name: 'Oats', type: 'breakfast', protein: 20, carbs: 50, fat: 10, calories: 500, isEaten: false }] }],
        };
        let tickDone = false;
        void inst.latestValue.toggleMealCompletion('2026-12-28', 'm1', true, currentWeekPlan).then(() => { tickDone = true; });
        await new Promise((r) => setTimeout(r, 20));

        // Even though acknowledgeOwnTicks is still stalled (getMealPlanCalls === 1, unresolved),
        // refreshPlan MUST have already started (planDateCalls === 2) independently!
        assert.equal(harnessState.toggleMealCalls, 1);
        assert.equal(harnessState.getMealPlanCalls, 1);
        assert.equal(harnessState.planDateCalls, 2, 'superseded startup plan read must trigger refreshPlan without waiting for acknowledgeOwnTicks');

        // Resolving refreshPlan completes Dashboard recovery even while acknowledgeOwnTicks stays hung.
        refreshPlanResult.resolve({ ...currentWeekPlan, mealStatus: { m1: true } });
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(inst.latestValue.planReady, true);
        assert.equal(inst.latestValue.loading.plan, false);
        assert.equal(inst.latestValue.activePlan?.id, '2026-12-28');

        // DU-21: Confirm Plan waits for this tick. A check read that never answers must end by itself.
        assert.equal(tickDone, false);
        for (const timeUp of [...waitingTimers.values()]) timeUp();
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(tickDone, true, 'the tick must end when its check read takes too long');
        // The read answers late, with a meal of another device: the Dashboard still gets it.
        harnessState.stalledAcknowledge.resolve({ ...currentWeekPlan, goal: 'Saved on another device', mealStatus: { m1: true } });
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(inst.latestValue.activePlan?.goal, 'Saved on another device');

        // Tick and untick: the check read of the first tap answers after the one of the second. The newer week stays.
        const [first, second] = [deferred<unknown>(), deferred<unknown>()];
        Object.assign(harnessState, { laterWeekReads: [first, second] });
        void inst.latestValue.toggleMealCompletion('2026-12-28', 'm1', false, currentWeekPlan);
        void inst.latestValue.toggleMealCompletion('2026-12-28', 'm1', true, currentWeekPlan);
        await new Promise((r) => setTimeout(r, 20));
        second.resolve({ ...currentWeekPlan, goal: 'Newer', mealStatus: { m1: true } });
        await new Promise((r) => setTimeout(r, 20));
        first.resolve({ ...currentWeekPlan, goal: 'Older', mealStatus: {} });
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(inst.latestValue.activePlan?.goal, 'Newer');

        // The second tap still waits to be saved: the answer of before that tap must not show.
        const [beforeTap, afterTap, secondWrite] = [deferred<unknown>(), deferred<unknown>(), deferred<unknown>()];
        Object.assign(harnessState, { laterWeekReads: [beforeTap, afterTap], laterTickWrites: [undefined, secondWrite] });
        void inst.latestValue.toggleMealCompletion('2026-12-28', 'm1', false, currentWeekPlan);
        void inst.latestValue.toggleMealCompletion('2026-12-28', 'm1', true, currentWeekPlan);
        await new Promise((r) => setTimeout(r, 20));
        beforeTap.resolve({ ...currentWeekPlan, goal: 'Before the second tap', mealStatus: {} });
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(inst.latestValue.activePlan?.goal, 'Newer');
        secondWrite.resolve(undefined);
        afterTap.resolve({ ...currentWeekPlan, goal: 'After the second tap', mealStatus: { m1: true } });
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(inst.latestValue.activePlan?.goal, 'After the second tap');

        // A tap in another week does not stop the answer for this week.
        const [thisWeek, otherWeek] = [deferred<unknown>(), deferred<unknown>()];
        const nextWeekPlan = { ...currentWeekPlan, id: '2027-01-04', weekStart: '2027-01-04', weekEnd: '2027-01-10' };
        Object.assign(harnessState, { laterWeekReads: [thisWeek, otherWeek] });
        void inst.latestValue.toggleMealCompletion('2026-12-28', 'm1', true, currentWeekPlan);
        void inst.latestValue.toggleMealCompletion('2027-01-04', 'm1', true, nextWeekPlan);
        await new Promise((r) => setTimeout(r, 20));
        otherWeek.resolve({ ...nextWeekPlan, mealStatus: { m1: true } });
        thisWeek.resolve({ ...currentWeekPlan, goal: 'This week, late', mealStatus: { m1: true } });
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(inst.latestValue.activePlan?.goal, 'This week, late');

        // --- Finding 4 trace ---
        // Background grocery refresh starts, then a queued offline toggle supersedes it.
        void inst.latestValue.refreshGrocery();
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(inst.latestValue.loading.grocery, true);

        void inst.latestValue.toggleGroceryCheck('g1', true);
        await new Promise((r) => setTimeout(r, 10));

        // GA3 stays blocked (groceryReady: false), loading.grocery is NOT stuck true,
        // and groceryLoadedOnce remains true so ShoppingList stays visible and recoverable!
        assert.equal(inst.latestValue.groceryReady, false);
        assert.equal(inst.latestValue.loading.grocery, false);
        assert.equal(inst.latestValue.groceryLoadedOnce, true);
        assert.equal(inst.latestValue.groceryItems[0]?.isChecked, true);
    } finally {
        for (const id of timers) globalThis.clearTimeout(id);
        timers.clear();
        if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
        else Object.assign(globalThis, { window: prevWindow });
    }
});

test('behavioral (Finding 1 R6): recovery skips redundant reads and never overwrites newer settings edits or onboarding completion', async () => {
    const key = `startupRecoverySeq_${Math.random()}`;
    const lateRecoveryRead = deferred<Record<string, unknown> | null>();
    const authState = {
        user: { uid: 'uid-rec-seq' },
        initError: 'Initial setup failed' as string | null,
        initRecoveryVersion: 0,
    };
    const harnessState = {
        authState,
        settingsCalls: 0,
        nextSettings: null as Record<string, unknown> | null | Promise<Record<string, unknown> | null>,
        lateRecoveryRead,
    };
    Object.assign(globalThis, { [key]: harnessState });

    const reactStub = dataModule(`
        let activeInstance = null;
        export function createContext(defaultValue) {
            return { _current: defaultValue, Provider({ value, children }) { this._current = value; if (activeInstance) activeInstance.latestValue = value; return children; } };
        }
        export function useContext(ctx) { return ctx._current; }
        export function useRef(initial) {
            const inst = activeInstance; const i = inst.cursor++;
            if (!(i in inst.hooks)) inst.hooks[i] = { current: initial };
            return inst.hooks[i];
        }
        export function useState(initial) {
            const inst = activeInstance; const i = inst.cursor++;
            if (!(i in inst.hooks)) inst.hooks[i] = typeof initial === 'function' ? initial() : initial;
            const setState = (next) => { inst.hooks[i] = typeof next === 'function' ? next(inst.hooks[i]) : next; inst.scheduleRender(); };
            return [inst.hooks[i], setState];
        }
        export function useReducer(reducer, initial) {
            const inst = activeInstance; const i = inst.cursor++;
            if (!(i in inst.hooks)) inst.hooks[i] = initial;
            const dispatch = (action) => { inst.hooks[i] = reducer(inst.hooks[i], action); inst.scheduleRender(); };
            return [inst.hooks[i], dispatch];
        }
        export function useCallback(fn, deps) {
            const inst = activeInstance; const i = inst.cursor++; const prev = inst.hooks[i];
            if (!prev || !deps || deps.some((d, idx) => !Object.is(d, prev.deps[idx]))) inst.hooks[i] = { fn, deps };
            return inst.hooks[i].fn;
        }
        export function useMemo(fn, deps) {
            const inst = activeInstance; const i = inst.cursor++; const prev = inst.hooks[i];
            if (!prev || !deps || deps.some((d, idx) => !Object.is(d, prev.deps[idx]))) inst.hooks[i] = { value: fn(), deps };
            return inst.hooks[i].value;
        }
        export function useEffect(fn, deps) {
            const inst = activeInstance; const i = inst.cursor++; const prev = inst.effects[i];
            const changed = !prev || !deps || deps.some((d, idx) => !Object.is(d, prev.deps[idx]));
            if (changed) {
                inst.effects[i] = { deps, cleanup: prev?.cleanup ?? null };
                inst.pendingEffects.push(() => { prev?.cleanup?.(); const c = fn(); inst.effects[i] = { deps, cleanup: typeof c === 'function' ? c : null }; });
            }
        }
        export function mountProvider(Component) {
            const inst = {
                hooks: {}, effects: {}, pendingEffects: [], cursor: 0, latestValue: null, rendering: false, dirty: false,
                scheduleRender() { if (inst.rendering) { inst.dirty = true; return; } inst.render(); },
                render() {
                    inst.rendering = true;
                    try {
                        do {
                            inst.dirty = false; activeInstance = inst; inst.cursor = 0;
                            const el = Component({ children: null });
                            if (el && el.props && 'value' in el.props) inst.latestValue = el.props.value;
                            for (const run of inst.pendingEffects.splice(0)) run();
                        } while (inst.dirty);
                    } finally { inst.rendering = false; }
                },
            };
            inst.render();
            return inst;
        }
    `);
    const jsxRuntimeStub = dataModule(`export const jsx = (type, props) => ({ type, props }); export const jsxs = jsx;`);
    const firestoreStub = dataModule(`export class Timestamp { constructor(s, n) { this.seconds = s; this.nanoseconds = n; } }`);
    const authStub = dataModule(`
        const s = globalThis[${JSON.stringify(key)}];
        export const useAuth = () => s.authState;
    `);
    const firebaseAppStub = dataModule(`
        const s = globalThis[${JSON.stringify(key)}];
        export const auth = { get currentUser() { return s.authState.user; } };
    `);
    const userServiceStub = dataModule(`
        const s = globalThis[${JSON.stringify(key)}];
        export const createDefaultUserSettings = () => ({ onboardingCompleted: false, dailyCalorieTarget: 0 });
        export async function getUserSettings() {
            s.settingsCalls += 1;
            return s.nextSettings;
        }
        export async function updateUserSettings() {}
        export async function saveWeightCheckIn() {}
    `);
    const planServiceStub = dataModule(`
        export async function getMealPlanByDate() { return null; }
        export async function getMealPlan() { return null; }
        export async function toggleMealStatus() {}
        export async function updateMealPlan() {}
        export async function saveMealPlan() { return '2026-12-28'; }
    `);
    const shoppingServiceStub = dataModule(`
        export async function getGroceryList() { return []; }
        export async function toggleGroceryItem() {}
        export async function addGroceryItem() { return 'g1'; }
        export async function deleteGroceryItem() {}
        export async function clearCheckedItems() {}
    `);
    const dateUtilsStub = dataModule(`export const getWeekStartKey = () => '2026-12-28'; export const toLocalDateKey = () => '2026-12-29';`);
    const startupReadMod = dataModule(compileTs('src/services/lib/startup-user-read.ts'));
    const mealStatusMod = dataModule(compileTs('src/features/meal-planning/lib/meal-status.ts'));
    const planDraftsStub = dataModule(`
        export const readPlanDraftState = () => ({ drafts: {}, metadata: {}, warning: null });
        export const patchPlanDraftWeek = () => ({ drafts: {}, metadata: {}, warning: null });
        export const planDraftStorageKey = () => 'k';
        export const getSavedPlanVersion = () => null;
        export const sameSavedPlanVersion = () => true;
        export const samePlanStructure = () => true;
        export const matchesOwnSavedTicks = () => false;
        export const draftBaseVersion = () => null;
        export const applyDraftTicks = (p) => p;
        export const planSaveInput = (p) => p;
    `);

    const prevWindow = globalThis.window;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const waitingTimers = new Map<ReturnType<typeof setTimeout>, () => void>();
    Object.assign(globalThis, {
        window: {
            setTimeout: (fn: () => void, ms: number) => { const id = globalThis.setTimeout(fn, ms); timers.add(id); waitingTimers.set(id, fn); return id; },
            clearTimeout: (id: ReturnType<typeof setTimeout>) => { timers.delete(id); waitingTimers.delete(id); globalThis.clearTimeout(id); },
            addEventListener: () => {},
            removeEventListener: () => {},
        },
    });
    try {
        const storeSource = compileTs('src/app/providers/store.tsx', true)
            .replace(/(['"])react\/jsx-runtime\1/g, JSON.stringify(jsxRuntimeStub))
            .replace(/(['"])react\1/g, JSON.stringify(reactStub))
            .replace(/(['"])firebase\/firestore\1/g, JSON.stringify(firestoreStub))
            .replace(/(['"])\.\.\/\.\.\/services\/firebase\/firebase\1/g, JSON.stringify(firebaseAppStub))
            .replace(/(['"])\.\/auth-context\1/g, JSON.stringify(authStub))
            .replace(/(['"])\.\.\/\.\.\/services\/userService\1/g, JSON.stringify(userServiceStub))
            .replace(/(['"])\.\.\/\.\.\/services\/lib\/startup-user-read\1/g, JSON.stringify(startupReadMod))
            .replace(/(['"])\.\.\/\.\.\/features\/meal-planning\/planService\1/g, JSON.stringify(planServiceStub))
            .replace(/(['"])\.\.\/\.\.\/features\/groceries\/shoppingService\1/g, JSON.stringify(shoppingServiceStub))
            .replace(/(['"])\.\.\/\.\.\/shared\/date-utils\1/g, JSON.stringify(dateUtilsStub))
            .replace(/(['"])\.\.\/\.\.\/shared\/pending-saves\1/g, JSON.stringify(dataModule('export const trackSave = (p) => p;')))
            .replace(/(['"])\.\.\/\.\.\/features\/meal-planning\/lib\/plan-goal\1/g, JSON.stringify(dataModule('export const withGoalStart = (_s, x) => x;')))
            .replace(/(['"])\.\.\/\.\.\/features\/meal-planning\/lib\/meal-status\1/g, JSON.stringify(mealStatusMod))
            .replace(/(['"])\.\.\/\.\.\/features\/meal-planning\/plan-drafts\1/g, JSON.stringify(planDraftsStub));

        const { AppProvider } = await import(dataModule(storeSource));
        const { mountProvider } = await import(reactStub);

        // 1. Initial load sees null while initError is active -> MUST NOT publish onboarding defaults.
        harnessState.nextSettings = null;
        const inst = mountProvider(AppProvider);
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(inst.latestValue.userSettings, null, 'failed init must not publish default onboarding settings');

        // 2. Retry Saved Data succeeds (2,250 kcal) and initRecoveryVersion bumps ->
        //    MUST NOT issue a redundant second getUserSettings call!
        authState.initError = null;
        harnessState.nextSettings = { dailyCalorieTarget: 2250, onboardingCompleted: true };
        inst.latestValue.retrySavedData();
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(inst.latestValue.userSettings?.dailyCalorieTarget, 2250);
        const callsAfterRetry = harnessState.settingsCalls;

        authState.initRecoveryVersion = 1;
        inst.render();
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(harnessState.settingsCalls, callsAfterRetry, 'initRecoveryVersion must not start a redundant read when settings already loaded');

        // 3. Delayed settings load (returning stale onboardingCompleted: false, 2,250 kcal)
        //    loses to a committed updateSettings (2,450 kcal, onboardingCompleted: true).
        harnessState.nextSettings = lateRecoveryRead.promise;
        inst.latestValue.retrySavedData();
        await new Promise((r) => setTimeout(r, 15));

        // A read that starts after the save gets what the save stored.
        harnessState.nextSettings = { dailyCalorieTarget: 2450, onboardingCompleted: true };
        await inst.latestValue.updateSettings({ dailyCalorieTarget: 2450, onboardingCompleted: true });
        assert.equal(inst.latestValue.userSettings?.dailyCalorieTarget, 2450);
        assert.equal(inst.latestValue.userSettings?.onboardingCompleted, true);

        // Releasing the stale read MUST NOT overwrite 2,450, reopen onboarding, or leave loading.initial stuck true!
        lateRecoveryRead.resolve({ dailyCalorieTarget: 2250, onboardingCompleted: false });
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(inst.latestValue.userSettings?.dailyCalorieTarget, 2450);
        assert.equal(inst.latestValue.userSettings?.onboardingCompleted, true);
        assert.equal(inst.latestValue.loading.initial, false);

        // 4. The read after a save answers after more than 10 seconds: its newer goal still shows.
        const slowRead = deferred<Record<string, unknown> | null>();
        harnessState.nextSettings = slowRead.promise;
        await inst.latestValue.updateSettings({ bottleSize: 650 });
        for (const timeUp of [...waitingTimers.values()]) timeUp();
        await new Promise((r) => setTimeout(r, 15));
        slowRead.resolve({ dailyCalorieTarget: 2000, onboardingCompleted: true, bottleSize: 650 });
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(inst.latestValue.userSettings?.dailyCalorieTarget, 2000);
    } finally {
        for (const id of timers) globalThis.clearTimeout(id);
        timers.clear();
        if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
        else Object.assign(globalThis, { window: prevWindow });
    }
});

test('behavioral (R8): same-account reauth reconciles committed pending settings writes, rejects failed ones, and isolates other accounts', async () => {
    const key = `startupPendingSettle_${Math.random()}`;
    const snap = (settings: Record<string, unknown>, pending = false) => ({
        exists: () => true,
        data: () => ({ settings }),
        metadata: { fromCache: false, hasPendingWrites: pending },
    });
    const authState = {
        user: null as { uid: string } | null,
        initError: null as string | null,
        initRecoveryVersion: 0,
    };
    const harnessState = {
        authState,
        docs: new Map<string, ReturnType<typeof snap>>(),
        committedDocs: new Map<string, ReturnType<typeof snap>>(),
        pendingSaveGate: null as ReturnType<typeof deferred<void>> | null,
        getDocReadsByUid: new Map<string, number>(),
    };
    Object.assign(globalThis, { [key]: harnessState });

    const firebaseFirestoreStub = dataModule(`
        const s = globalThis[${JSON.stringify(key)}];
        export class Timestamp { constructor(sec, ns) { this.seconds = sec; this.nanoseconds = ns; } static now() { return new Timestamp(1, 0); } }
        export async function getDoc(uid) {
            s.getDocReadsByUid.set(uid, (s.getDocReadsByUid.get(uid) ?? 0) + 1);
            return s.docs.get(uid) ?? { exists: () => false, data: () => undefined, metadata: { fromCache: false, hasPendingWrites: false } };
        }
        export async function getDocFromServer(uid) { return getDoc(uid); }
        export async function setDoc(uid, payload) {
            const base = s.committedDocs.get(uid)?.data()?.settings ?? {};
            const next = { ...base, ...(payload?.settings ?? {}) };
            s.docs.set(uid, { exists: () => true, data: () => ({ settings: next }), metadata: { fromCache: false, hasPendingWrites: true } });
            try {
                if (s.pendingSaveGate) await s.pendingSaveGate.promise;
                const committed = { exists: () => true, data: () => ({ settings: next }), metadata: { fromCache: false, hasPendingWrites: false } };
                s.committedDocs.set(uid, committed);
                s.docs.set(uid, committed);
            } catch (err) {
                const prev = s.committedDocs.get(uid);
                if (prev) s.docs.set(uid, prev);
                throw err;
            }
        }
        export async function getDocs() { return { docs: [] }; }
        export const query = (...args) => args;
        export const orderBy = (...args) => args;
        export const limit = (...args) => args;
        export const increment = (v) => v;
        export const writeBatch = () => ({ set() {}, commit: async () => {} });
        export async function runTransaction(_db, fn) {
            const tx = {
                get: async (uid) => s.committedDocs.get(uid) ?? { exists: () => false, data: () => undefined, metadata: { fromCache: false, hasPendingWrites: false } },
                set: () => {},
            };
            return fn(tx);
        }
    `);

    const reactStub = dataModule(`
        let activeInstance = null;
        export function createContext(defaultValue) {
            return { _current: defaultValue, Provider({ value, children }) { this._current = value; if (activeInstance) activeInstance.latestValue = value; return children; } };
        }
        export function useContext(ctx) { return ctx._current; }
        export function useRef(initial) {
            const inst = activeInstance; const i = inst.cursor++;
            if (!(i in inst.hooks)) inst.hooks[i] = { current: initial };
            return inst.hooks[i];
        }
        export function useState(initial) {
            const inst = activeInstance; const i = inst.cursor++;
            if (!(i in inst.hooks)) inst.hooks[i] = typeof initial === 'function' ? initial() : initial;
            const setState = (next) => { inst.hooks[i] = typeof next === 'function' ? next(inst.hooks[i]) : next; inst.scheduleRender(); };
            return [inst.hooks[i], setState];
        }
        export function useReducer(reducer, initial) {
            const inst = activeInstance; const i = inst.cursor++;
            if (!(i in inst.hooks)) inst.hooks[i] = initial;
            const dispatch = (action) => { inst.hooks[i] = reducer(inst.hooks[i], action); inst.scheduleRender(); };
            return [inst.hooks[i], dispatch];
        }
        export function useCallback(fn, deps) {
            const inst = activeInstance; const i = inst.cursor++; const prev = inst.hooks[i];
            if (!prev || !deps || deps.some((d, idx) => !Object.is(d, prev.deps[idx]))) inst.hooks[i] = { fn, deps };
            return inst.hooks[i].fn;
        }
        export function useMemo(fn, deps) {
            const inst = activeInstance; const i = inst.cursor++; const prev = inst.hooks[i];
            if (!prev || !deps || deps.some((d, idx) => !Object.is(d, prev.deps[idx]))) inst.hooks[i] = { value: fn(), deps };
            return inst.hooks[i].value;
        }
        export function useEffect(fn, deps) {
            const inst = activeInstance; const i = inst.cursor++; const prev = inst.effects[i];
            const changed = !prev || !deps || deps.some((d, idx) => !Object.is(d, prev.deps[idx]));
            if (changed) {
                inst.effects[i] = { deps, cleanup: prev?.cleanup ?? null };
                inst.pendingEffects.push(() => { prev?.cleanup?.(); const c = fn(); inst.effects[i] = { deps, cleanup: typeof c === 'function' ? c : null }; });
            }
        }
        export function mountProvider(Component) {
            const inst = {
                hooks: {}, effects: {}, pendingEffects: [], cursor: 0, latestValue: null, rendering: false, dirty: false,
                scheduleRender() { if (inst.rendering) { inst.dirty = true; return; } inst.render(); },
                render() {
                    inst.rendering = true;
                    try {
                        do {
                            inst.dirty = false; activeInstance = inst; inst.cursor = 0;
                            const el = Component({ children: null });
                            if (el && el.props && 'value' in el.props) inst.latestValue = el.props.value;
                            for (const run of inst.pendingEffects.splice(0)) run();
                        } while (inst.dirty);
                    } finally { inst.rendering = false; }
                },
            };
            inst.render();
            return inst;
        }
    `);
    const jsxRuntimeStub = dataModule(`export const jsx = (type, props) => ({ type, props }); export const jsxs = jsx;`);
    const authStub = dataModule(`const s = globalThis[${JSON.stringify(key)}]; export const useAuth = () => s.authState;`);
    const firebaseAppStub = dataModule(`const s = globalThis[${JSON.stringify(key)}]; export const db = {}; export const auth = { get currentUser() { return s.authState.user; } };`);
    const startupReadMod = dataModule(compileTs('src/services/lib/startup-user-read.ts'));
    const userServiceMod = dataModule(
        compileTs('src/services/userService.ts')
            .replace(/(['"])firebase\/firestore\1/g, JSON.stringify(firebaseFirestoreStub))
            .replace(/(['"])\.\/firebase\/firebase\1/g, JSON.stringify(firebaseAppStub))
            .replace(/(['"])\.\.\/shared\/date-utils\1/g, JSON.stringify(dataModule('export const toLocalDateKey = () => "2026-12-29";')))
            .replace(/(['"])\.\/firebase\/paths\1/g, JSON.stringify(dataModule('export const userDoc = (_db, uid) => uid; export const dailyMetricDoc = () => "m"; export const weightHistoryCollection = () => "w";')))
            .replace(/(['"])\.\/lib\/startup-user-read\1/g, JSON.stringify(startupReadMod))
            .replaceAll('import.meta.env.DEV', 'false'),
    );
    const planServiceStub = dataModule(`export const getMealPlanByDate = async () => null; export const getMealPlan = async () => null; export const toggleMealStatus = async () => {}; export const updateMealPlan = async () => {}; export const saveMealPlan = async () => '2026-12-28';`);
    const shoppingServiceStub = dataModule(`export const getGroceryList = async () => []; export const toggleGroceryItem = async () => {}; export const addGroceryItem = async () => 'g1'; export const deleteGroceryItem = async () => {}; export const clearCheckedItems = async () => {};`);
    const dateUtilsStub = dataModule(`export const getWeekStartKey = () => '2026-12-28'; export const toLocalDateKey = () => '2026-12-29';`);
    const mealStatusMod = dataModule(compileTs('src/features/meal-planning/lib/meal-status.ts'));
    const planDraftsStub = dataModule(`export const readPlanDraftState = () => ({ drafts: {}, metadata: {}, warning: null }); export const patchPlanDraftWeek = () => ({ drafts: {}, metadata: {}, warning: null }); export const planDraftStorageKey = () => 'k'; export const getSavedPlanVersion = () => null; export const sameSavedPlanVersion = () => true; export const samePlanStructure = () => true; export const matchesOwnSavedTicks = () => false; export const draftBaseVersion = () => null; export const applyDraftTicks = (p) => p; export const planSaveInput = (p) => p;`);

    const prevWindow = globalThis.window;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    Object.assign(globalThis, {
        window: {
            setTimeout: (fn: () => void, ms: number) => { const id = globalThis.setTimeout(fn, ms); timers.add(id); return id; },
            clearTimeout: (id: ReturnType<typeof setTimeout>) => { timers.delete(id); globalThis.clearTimeout(id); },
            addEventListener: () => {},
            removeEventListener: () => {},
        },
    });
    try {
        const storeSource = compileTs('src/app/providers/store.tsx', true)
            .replace(/(['"])react\/jsx-runtime\1/g, JSON.stringify(jsxRuntimeStub))
            .replace(/(['"])react\1/g, JSON.stringify(reactStub))
            .replace(/(['"])firebase\/firestore\1/g, JSON.stringify(firebaseFirestoreStub))
            .replace(/(['"])\.\.\/\.\.\/services\/firebase\/firebase\1/g, JSON.stringify(firebaseAppStub))
            .replace(/(['"])\.\/auth-context\1/g, JSON.stringify(authStub))
            .replace(/(['"])\.\.\/\.\.\/services\/userService\1/g, JSON.stringify(userServiceMod))
            .replace(/(['"])\.\.\/\.\.\/services\/lib\/startup-user-read\1/g, JSON.stringify(startupReadMod))
            .replace(/(['"])\.\.\/\.\.\/features\/meal-planning\/planService\1/g, JSON.stringify(planServiceStub))
            .replace(/(['"])\.\.\/\.\.\/features\/groceries\/shoppingService\1/g, JSON.stringify(shoppingServiceStub))
            .replace(/(['"])\.\.\/\.\.\/shared\/date-utils\1/g, JSON.stringify(dateUtilsStub))
            .replace(/(['"])\.\.\/\.\.\/shared\/pending-saves\1/g, JSON.stringify(dataModule('export const trackSave = (p) => p;')))
            .replace(/(['"])\.\.\/\.\.\/features\/meal-planning\/lib\/plan-goal\1/g, JSON.stringify(dataModule('export const withGoalStart = (_s, x) => x;')))
            .replace(/(['"])\.\.\/\.\.\/features\/meal-planning\/lib\/meal-status\1/g, JSON.stringify(mealStatusMod))
            .replace(/(['"])\.\.\/\.\.\/features\/meal-planning\/plan-drafts\1/g, JSON.stringify(planDraftsStub));

        const { AppProvider } = await import(dataModule(storeSource));
        const { initializeUser } = await import(userServiceMod);
        const { clearStartupUserRead } = await import(startupReadMod);
        const { mountProvider } = await import(reactStub);
        const drain = () => new Promise((r) => setTimeout(r, 15));

        let inst: ReturnType<typeof mountProvider> | null = null;
        const switchTo = (user: { uid: string } | null) => {
            clearStartupUserRead();
            authState.user = user;
            if (user) void initializeUser(user.uid, null);
            if (inst) inst.render();
            else inst = mountProvider(AppProvider);
        };

        // Test BOTH settlement outcomes: rejected (false) and succeeded (true).
        for (const shouldSucceed of [false, true]) {
            const uid = shouldSucceed ? 'user-settle-ok' : 'user-settle-fail';
            const initialDoc = snap({ dailyCalorieTarget: 0, onboardingCompleted: false });
            harnessState.committedDocs.set(uid, initialDoc);
            harnessState.docs.set(uid, initialDoc);

            switchTo({ uid });
            await drain();
            assert.equal(inst!.latestValue.userSettings?.dailyCalorieTarget, 0);

            const gate = deferred<void>();
            harnessState.pendingSaveGate = gate;
            const pendingWrite = inst!.latestValue.updateSettings({
                dailyCalorieTarget: 2444,
                onboardingCompleted: true,
            }).catch((err: Error) => err.message);
            await drain();

            // Sign out and sign back into the SAME account while the write is still pending.
            switchTo(null);
            await drain();
            switchTo({ uid });
            await drain();
            assert.equal(inst!.latestValue.userSettings?.dailyCalorieTarget, 0);
            assert.equal(inst!.latestValue.userSettings?.onboardingCompleted, false);

            if (shouldSucceed) gate.resolve();
            else gate.reject(new Error('refused'));
            await pendingWrite;
            await drain();

            if (shouldSucceed) {
                assert.equal(inst!.latestValue.userSettings?.dailyCalorieTarget, 2444, 'replacement same-account session must reconcile committed pending write');
                assert.equal(inst!.latestValue.userSettings?.onboardingCompleted, true);
            } else {
                assert.equal(inst!.latestValue.userSettings?.dailyCalorieTarget, 0, 'replacement session must keep committed state when pending write fails');
                assert.equal(inst!.latestValue.userSettings?.onboardingCompleted, false);
            }
        }

        // Cross-account isolation: A's pending save committing after switching to B must NEVER touch B.
        const docA = snap({ dailyCalorieTarget: 1900, onboardingCompleted: true });
        const docB = snap({ dailyCalorieTarget: 2600, onboardingCompleted: true });
        harnessState.committedDocs.set('acct-a', docA);
        harnessState.docs.set('acct-a', docA);
        harnessState.committedDocs.set('acct-b', docB);
        harnessState.docs.set('acct-b', docB);

        switchTo({ uid: 'acct-a' });
        await drain();
        const gateA = deferred<void>();
        harnessState.pendingSaveGate = gateA;
        const writeA = inst!.latestValue.updateSettings({ dailyCalorieTarget: 1555 }).catch((err: Error) => err.message);
        await drain();

        switchTo({ uid: 'acct-b' });
        await drain();
        assert.equal(inst!.latestValue.userSettings?.dailyCalorieTarget, 2600);
        const readsForBBeforeCommit = harnessState.getDocReadsByUid.get('acct-b') ?? 0;

        gateA.resolve();
        await writeA;
        await drain();
        assert.equal(inst!.latestValue.userSettings?.dailyCalorieTarget, 2600, 'Account A commit must never affect Account B');
        assert.equal(harnessState.getDocReadsByUid.get('acct-b'), readsForBBeforeCommit, 'Account A commit must not trigger reads on Account B');
    } finally {
        for (const id of timers) globalThis.clearTimeout(id);
        timers.clear();
        if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
        else Object.assign(globalThis, { window: prevWindow });
    }
});

test('behavioral (R9 P2-1 & P2-2): failed cross-session reconciliation releases SavedDataGate with recovery, and partial saves/check-ins preserve prior committed fields', async () => {
    const key = `startupR9Reconcile_${Math.random()}`;
    const snap = (settings: Record<string, unknown>, pending = false, fromCache = false) => ({
        exists: () => true,
        data: () => ({ settings }),
        metadata: { fromCache, hasPendingWrites: pending },
    });
    const authState = {
        user: null as { uid: string } | null,
        initError: null as string | null,
        initRecoveryVersion: 0,
    };
    const harnessState = {
        authState,
        docs: new Map<string, ReturnType<typeof snap>>(),
        committedDocs: new Map<string, ReturnType<typeof snap>>(),
        pendingSaveGate: null as ReturnType<typeof deferred<void>> | null,
        txGate: null as ReturnType<typeof deferred<void>> | null,
        readGate: null as ReturnType<typeof deferred<void>> | null,
        failServerRead: false,
        forceCacheRead: false,
        returnMissingSettingsOnServer: false,
    };
    Object.assign(globalThis, { [key]: harnessState });

    const firebaseFirestoreStub = dataModule(`
        const s = globalThis[${JSON.stringify(key)}];
        export class Timestamp { constructor(sec, ns) { this.seconds = sec; this.nanoseconds = ns; } static now() { return new Timestamp(1, 0); } }
        export async function getDoc(uid) {
            const cur = s.docs.get(uid);
            if (s.readGate) {
                const gate = s.readGate;
                s.readGate = null;
                await gate.promise;
            }
            if (!cur) return { exists: () => false, data: () => undefined, metadata: { fromCache: false, hasPendingWrites: false } };
            if (s.forceCacheRead) return { ...cur, metadata: { fromCache: true, hasPendingWrites: false } };
            return cur;
        }
        export async function getDocFromServer(uid) {
            if (s.failServerRead) throw new Error('offline server settings read failed');
            if (s.returnMissingSettingsOnServer) {
                return { exists: () => true, data: () => ({}), metadata: { fromCache: false, hasPendingWrites: false } };
            }
            return s.committedDocs.get(uid) ?? { exists: () => false, data: () => undefined, metadata: { fromCache: false, hasPendingWrites: false } };
        }
        export async function setDoc(uid, payload) {
            const base = s.committedDocs.get(uid)?.data()?.settings ?? {};
            const next = { ...base, ...(payload?.settings ?? {}) };
            s.docs.set(uid, { exists: () => true, data: () => ({ settings: next }), metadata: { fromCache: false, hasPendingWrites: true } });
            const gate = s.pendingSaveGate;
            s.pendingSaveGate = null;
            try {
                if (gate) await gate.promise;
                const latestBase = s.committedDocs.get(uid)?.data()?.settings ?? {};
                const merged = { ...latestBase, ...(payload?.settings ?? {}) };
                const committed = { exists: () => true, data: () => ({ settings: merged }), metadata: { fromCache: false, hasPendingWrites: false } };
                s.committedDocs.set(uid, committed);
                s.docs.set(uid, committed);
            } catch (err) {
                const prev = s.committedDocs.get(uid);
                if (prev) s.docs.set(uid, prev);
                throw err;
            }
        }
        export async function getDocs() { return { docs: [] }; }
        export const query = (...args) => args;
        export const orderBy = (...args) => args;
        export const limit = (...args) => args;
        export const increment = (v) => v;
        export const writeBatch = () => {
            let pendingSettings = null;
            return {
                set(uid, payload) { if (payload?.settings) pendingSettings = { uid, payload }; },
                async commit() {
                    if (pendingSettings) await setDoc(pendingSettings.uid, pendingSettings.payload);
                },
            };
        };
        export async function runTransaction(_db, fn) {
            if (s.txGate) await s.txGate.promise;
            const tx = {
                get: async (uid) => s.committedDocs.get(uid) ?? { exists: () => false, data: () => undefined, metadata: { fromCache: false, hasPendingWrites: false } },
                set: () => {},
            };
            return fn(tx);
        }
    `);

    const reactStub = dataModule(`
        let activeInstance = null;
        export function createContext(defaultValue) {
            return { _current: defaultValue, Provider({ value, children }) { this._current = value; if (activeInstance) activeInstance.latestValue = value; return children; } };
        }
        export function useContext(ctx) { return ctx._current; }
        export function useRef(initial) {
            const inst = activeInstance; const i = inst.cursor++;
            if (!(i in inst.hooks)) inst.hooks[i] = { current: initial };
            return inst.hooks[i];
        }
        export function useState(initial) {
            const inst = activeInstance; const i = inst.cursor++;
            if (!(i in inst.hooks)) inst.hooks[i] = typeof initial === 'function' ? initial() : initial;
            const setState = (next) => { inst.hooks[i] = typeof next === 'function' ? next(inst.hooks[i]) : next; inst.scheduleRender(); };
            return [inst.hooks[i], setState];
        }
        export function useReducer(reducer, initial) {
            const inst = activeInstance; const i = inst.cursor++;
            if (!(i in inst.hooks)) inst.hooks[i] = initial;
            const dispatch = (action) => { inst.hooks[i] = reducer(inst.hooks[i], action); inst.scheduleRender(); };
            return [inst.hooks[i], dispatch];
        }
        export function useCallback(fn, deps) {
            const inst = activeInstance; const i = inst.cursor++; const prev = inst.hooks[i];
            if (!prev || !deps || deps.some((d, idx) => !Object.is(d, prev.deps[idx]))) inst.hooks[i] = { fn, deps };
            return inst.hooks[i].fn;
        }
        export function useMemo(fn, deps) {
            const inst = activeInstance; const i = inst.cursor++; const prev = inst.hooks[i];
            if (!prev || !deps || deps.some((d, idx) => !Object.is(d, prev.deps[idx]))) inst.hooks[i] = { value: fn(), deps };
            return inst.hooks[i].value;
        }
        export function useEffect(fn, deps) {
            const inst = activeInstance; const i = inst.cursor++; const prev = inst.effects[i];
            const changed = !prev || !deps || deps.some((d, idx) => !Object.is(d, prev.deps[idx]));
            if (changed) {
                inst.effects[i] = { deps, cleanup: prev?.cleanup ?? null };
                inst.pendingEffects.push(() => { prev?.cleanup?.(); const c = fn(); inst.effects[i] = { deps, cleanup: typeof c === 'function' ? c : null }; });
            }
        }
        export function mountProvider(Component) {
            const inst = {
                hooks: {}, effects: {}, pendingEffects: [], cursor: 0, latestValue: null, rendering: false, dirty: false,
                scheduleRender() { if (inst.rendering) { inst.dirty = true; return; } inst.render(); },
                render() {
                    inst.rendering = true;
                    try {
                        do {
                            inst.dirty = false; activeInstance = inst; inst.cursor = 0;
                            const el = Component({ children: null });
                            if (el && el.props && 'value' in el.props) inst.latestValue = el.props.value;
                            for (const run of inst.pendingEffects.splice(0)) run();
                        } while (inst.dirty);
                    } finally { inst.rendering = false; }
                },
            };
            inst.render();
            return inst;
        }
    `);
    const jsxRuntimeStub = dataModule(`export const jsx = (type, props) => ({ type, props }); export const jsxs = jsx;`);
    const authStub = dataModule(`const s = globalThis[${JSON.stringify(key)}]; export const useAuth = () => s.authState;`);
    const firebaseAppStub = dataModule(`const s = globalThis[${JSON.stringify(key)}]; export const db = {}; export const auth = { get currentUser() { return s.authState.user; } };`);
    const startupReadMod = dataModule(compileTs('src/services/lib/startup-user-read.ts'));
    const userServiceMod = dataModule(
        compileTs('src/services/userService.ts')
            .replace(/(['"])firebase\/firestore\1/g, JSON.stringify(firebaseFirestoreStub))
            .replace(/(['"])\.\/firebase\/firebase\1/g, JSON.stringify(firebaseAppStub))
            .replace(/(['"])\.\.\/shared\/date-utils\1/g, JSON.stringify(dataModule('export const toLocalDateKey = () => "2026-12-29";')))
            .replace(/(['"])\.\/firebase\/paths\1/g, JSON.stringify(dataModule('export const userDoc = (_db, uid) => uid; export const dailyMetricDoc = () => "m"; export const weightHistoryCollection = () => "w";')))
            .replace(/(['"])\.\/lib\/startup-user-read\1/g, JSON.stringify(startupReadMod))
            .replaceAll('import.meta.env.DEV', 'false'),
    );
    const planServiceStub = dataModule(`export const getMealPlanByDate = async () => null; export const getMealPlan = async () => null; export const toggleMealStatus = async () => {}; export const updateMealPlan = async () => {}; export const saveMealPlan = async () => '2026-12-28';`);
    const shoppingServiceStub = dataModule(`export const getGroceryList = async () => []; export const toggleGroceryItem = async () => {}; export const addGroceryItem = async () => 'g1'; export const deleteGroceryItem = async () => {}; export const clearCheckedItems = async () => {};`);
    const dateUtilsStub = dataModule(`export const getWeekStartKey = () => '2026-12-28'; export const toLocalDateKey = () => '2026-12-29';`);
    const mealStatusMod = dataModule(compileTs('src/features/meal-planning/lib/meal-status.ts'));
    const planDraftsStub = dataModule(`export const readPlanDraftState = () => ({ drafts: {}, metadata: {}, warning: null }); export const patchPlanDraftWeek = () => ({ drafts: {}, metadata: {}, warning: null }); export const planDraftStorageKey = () => 'k'; export const getSavedPlanVersion = () => null; export const sameSavedPlanVersion = () => true; export const samePlanStructure = () => true; export const matchesOwnSavedTicks = () => false; export const draftBaseVersion = () => null; export const applyDraftTicks = (p) => p; export const planSaveInput = (p) => p;`);

    const prevWindow = globalThis.window;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    Object.assign(globalThis, {
        window: {
            setTimeout: (fn: () => void, ms: number) => { const id = globalThis.setTimeout(fn, ms); timers.add(id); return id; },
            clearTimeout: (id: ReturnType<typeof setTimeout>) => { timers.delete(id); globalThis.clearTimeout(id); },
            addEventListener: () => {},
            removeEventListener: () => {},
        },
    });
    try {
        const storeSource = compileTs('src/app/providers/store.tsx', true)
            .replace(/(['"])react\/jsx-runtime\1/g, JSON.stringify(jsxRuntimeStub))
            .replace(/(['"])react\1/g, JSON.stringify(reactStub))
            .replace(/(['"])firebase\/firestore\1/g, JSON.stringify(firebaseFirestoreStub))
            .replace(/(['"])\.\.\/\.\.\/services\/firebase\/firebase\1/g, JSON.stringify(firebaseAppStub))
            .replace(/(['"])\.\/auth-context\1/g, JSON.stringify(authStub))
            .replace(/(['"])\.\.\/\.\.\/services\/userService\1/g, JSON.stringify(userServiceMod))
            .replace(/(['"])\.\.\/\.\.\/services\/lib\/startup-user-read\1/g, JSON.stringify(startupReadMod))
            .replace(/(['"])\.\.\/\.\.\/features\/meal-planning\/planService\1/g, JSON.stringify(planServiceStub))
            .replace(/(['"])\.\.\/\.\.\/features\/groceries\/shoppingService\1/g, JSON.stringify(shoppingServiceStub))
            .replace(/(['"])\.\.\/\.\.\/shared\/date-utils\1/g, JSON.stringify(dateUtilsStub))
            .replace(/(['"])\.\.\/\.\.\/shared\/pending-saves\1/g, JSON.stringify(dataModule('export const trackSave = (p) => p;')))
            .replace(/(['"])\.\.\/\.\.\/features\/meal-planning\/lib\/plan-goal\1/g, JSON.stringify(import.meta.resolve('../../src/features/meal-planning/lib/plan-goal.ts')))
            .replace(/(['"])\.\.\/\.\.\/features\/meal-planning\/lib\/meal-status\1/g, JSON.stringify(mealStatusMod))
            .replace(/(['"])\.\.\/\.\.\/features\/meal-planning\/plan-drafts\1/g, JSON.stringify(planDraftsStub));

        const { AppProvider } = await import(dataModule(storeSource));
        const { initializeUser } = await import(userServiceMod);
        const { clearStartupUserRead } = await import(startupReadMod);
        const { mountProvider } = await import(reactStub);
        const drain = () => new Promise((r) => setTimeout(r, 15));

        let inst: ReturnType<typeof mountProvider> | null = null;
        const switchTo = (user: { uid: string } | null) => {
            clearStartupUserRead();
            authState.user = user;
            if (user) void initializeUser(user.uid, null);
            if (inst) inst.render();
            else inst = mountProvider(AppProvider);
        };

        // 1. P2-1 during initialization: failed cross-session reconciliation MUST release
        //    loading.initial and surface error so SavedDataGate renders Retry Saved Data.
        const initialDuring = snap({ dailyCalorieTarget: 2100, onboardingCompleted: true });
        harnessState.docs.set('u-during', initialDuring);
        harnessState.committedDocs.set('u-during', initialDuring);
        switchTo({ uid: 'u-during' });
        await drain();
        const gateDuring = deferred<void>();
        harnessState.pendingSaveGate = gateDuring;
        const writeDuring = inst!.latestValue.updateSettings({ dailyCalorieTarget: 2444 }).catch(() => {});
        await drain();
        switchTo(null);
        await drain();
        const txDuring = deferred<void>();
        harnessState.txGate = txDuring;
        switchTo({ uid: 'u-during' });
        await drain();
        harnessState.forceCacheRead = true;
        harnessState.failServerRead = true;
        gateDuring.resolve();
        await writeDuring;
        await drain();
        harnessState.forceCacheRead = false;
        harnessState.failServerRead = false;
        txDuring.resolve();
        harnessState.txGate = null;
        await drain();
        assert.equal(inst!.latestValue.loading.initial, false, 'failed reconciliation during init must release loading.initial');
        assert.equal(inst!.latestValue.userSettings, null);
        assert.ok(inst!.latestValue.settingsError, 'failed reconciliation during init must surface recoverable settingsError');

        // R11 P2-2: Clicking Retry Saved Data while server still lacks `settings` MUST NOT
        // publish default onboarding settings; it must remain on Retry Saved Data.
        harnessState.forceCacheRead = true;
        harnessState.returnMissingSettingsOnServer = true;
        inst!.latestValue.retrySavedData();
        await drain();
        harnessState.forceCacheRead = false;
        harnessState.returnMissingSettingsOnServer = false;
        assert.equal(inst!.latestValue.userSettings, null, 'Retry Saved Data while missing settings must not publish onboarding defaults');
        assert.ok(inst!.latestValue.settingsError);

        // Once server settings are available, Retry Saved Data recovers cleanly to 2,444 kcal.
        inst!.latestValue.retrySavedData();
        await drain();
        assert.equal(inst!.latestValue.userSettings?.dailyCalorieTarget, 2444);
        assert.equal(inst!.latestValue.settingsError, null);

        // Compile real SavedDataGate so we verify the actual visible recovery UI!
        const appLines = readFileSync(resolve('src/app/App.tsx'), 'utf8').split('\n');
        const gateStart = appLines.findIndex(l => l.startsWith('function SavedDataGate()'));
        const gateEnd = appLines.findIndex((l, idx) => idx > gateStart && l.startsWith('function AppRoutes()'));
        const gateSource = ts.transpileModule(appLines.slice(gateStart, gateEnd).join('\n'), {
            compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.React },
            fileName: 'SavedDataGate.tsx',
        }).outputText;
        const renderSavedDataGate = () => {
            const factory = new Function('useAuth', 'useAppStore', 'Outlet', 'React', `${gateSource}; return SavedDataGate();`);
            const Outlet = () => createElement('div', null, 'app-outlet');
            return renderToStaticMarkup(factory(() => authState, () => inst!.latestValue, Outlet, { createElement, Fragment: ({ children }: { children?: unknown }) => children }));
        };

        // 2. R10 P2-1 after initialization: failed reconciliation sets dedicated settingsError,
        //    renders visible Retry Settings Sync banner in SavedDataGate, is NOT cleared by an
        //    unrelated plan refresh, and recovers cleanly to 2,444 kcal when retried.
        const initialAfter = snap({ dailyCalorieTarget: 2100, onboardingCompleted: true });
        harnessState.docs.set('u-after', initialAfter);
        harnessState.committedDocs.set('u-after', initialAfter);
        switchTo({ uid: 'u-after' });
        await drain();
        const gateAfter = deferred<void>();
        harnessState.pendingSaveGate = gateAfter;
        const writeAfter = inst!.latestValue.updateSettings({ dailyCalorieTarget: 2444 }).catch(() => {});
        await drain();
        switchTo(null);
        await drain();
        switchTo({ uid: 'u-after' });
        await drain();
        harnessState.forceCacheRead = true;
        harnessState.failServerRead = true;
        gateAfter.resolve();
        await writeAfter;
        await drain();
        harnessState.forceCacheRead = false;
        harnessState.failServerRead = false;
        assert.equal(inst!.latestValue.loading.initial, false);
        assert.ok(inst!.latestValue.settingsError, 'failed reconciliation after init must set dedicated settingsError');
        assert.match(renderSavedDataGate(), /Retry Settings Sync/);

        // Unrelated successful plan refresh MUST NOT clear settingsError!
        await inst!.latestValue.refreshPlan();
        await drain();
        assert.ok(inst!.latestValue.settingsError, 'unrelated plan refresh must not clear settingsError');
        assert.match(renderSavedDataGate(), /Retry Settings Sync/);

        // Clicking Retry Settings Sync recovers authoritative 2,444 kcal and clears the banner.
        inst!.latestValue.retrySettingsReconcile();
        await drain();
        assert.equal(inst!.latestValue.userSettings?.dailyCalorieTarget, 2444);
        assert.equal(inst!.latestValue.settingsError, null);
        assert.doesNotMatch(renderSavedDataGate(), /Retry Settings Sync/);

        // 2b. R10 P2-2: Missing settings record during cross-session reconciliation MUST NOT
        //     publish onboarding defaults (0 kcal / onboardingCompleted: false); it preserves
        //     the returning account's settings and exposes visible Retry Settings Sync.
        const initialMissing = snap({ dailyCalorieTarget: 2100, onboardingCompleted: true });
        harnessState.docs.set('u-missing', initialMissing);
        harnessState.committedDocs.set('u-missing', initialMissing);
        switchTo({ uid: 'u-missing' });
        await drain();
        const gateMissing = deferred<void>();
        harnessState.pendingSaveGate = gateMissing;
        const writeMissing = inst!.latestValue.updateSettings({ dailyCalorieTarget: 2444 }).catch(() => {});
        await drain();
        switchTo(null);
        await drain();
        switchTo({ uid: 'u-missing' });
        await drain();
        harnessState.forceCacheRead = true;
        harnessState.returnMissingSettingsOnServer = true;
        gateMissing.resolve();
        await writeMissing;
        await drain();
        harnessState.forceCacheRead = false;
        harnessState.returnMissingSettingsOnServer = false;
        assert.equal(inst!.latestValue.userSettings?.dailyCalorieTarget, 2100, 'missing settings on reconciliation must preserve existing settings');
        assert.equal(inst!.latestValue.userSettings?.onboardingCompleted, true, 'missing settings on reconciliation must never reopen onboarding');
        assert.ok(inst!.latestValue.settingsError);
        assert.match(renderSavedDataGate(), /Retry Settings Sync/);

        // R11 P2-3: Partial saves (both bottleSize and saveCheckIn) against a genuinely
        // missing settings map must NOT let the resulting partial document replace the
        // previously verified profile or clear the recovery warning.
        const missingServerDoc = {
            exists: () => true,
            data: () => ({}),
            metadata: { fromCache: false, hasPendingWrites: false },
        };
        harnessState.committedDocs.set('u-missing', missingServerDoc);
        harnessState.docs.set('u-missing', missingServerDoc);
        await inst!.latestValue.updateSettings({ bottleSize: 600 });
        await drain();
        assert.equal(inst!.latestValue.userSettings?.dailyCalorieTarget, 2100, 'bottleSize merge onto missing doc must preserve verified calorie target');
        assert.equal(inst!.latestValue.userSettings?.onboardingCompleted, true, 'bottleSize merge onto missing doc must preserve onboardingCompleted');
        assert.equal(inst!.latestValue.userSettings?.bottleSize, 600);
        assert.ok(inst!.latestValue.settingsError, 'recovery banner must stay visible while server profile is incomplete');

        harnessState.committedDocs.set('u-missing', missingServerDoc);
        harnessState.docs.set('u-missing', missingServerDoc);
        await inst!.latestValue.saveCheckIn({ weight: 74, date: '2026-12-29' });
        await drain();
        assert.equal(inst!.latestValue.userSettings?.dailyCalorieTarget, 2100, 'weight check-in onto missing doc must preserve verified calorie target');
        assert.equal(inst!.latestValue.userSettings?.onboardingCompleted, true, 'weight check-in onto missing doc must preserve onboardingCompleted');
        assert.equal(inst!.latestValue.userSettings?.currentWeight, 74);
        assert.ok(inst!.latestValue.settingsError, 'recovery banner must stay visible after check-in onto missing doc');

        // Restore complete server profile -> Retry Settings Sync clears the warning and syncs 2,444 kcal.
        const restoredComplete = snap({ dailyCalorieTarget: 2444, onboardingCompleted: true, bottleSize: 600, currentWeight: 74 });
        harnessState.committedDocs.set('u-missing', restoredComplete);
        harnessState.docs.set('u-missing', restoredComplete);
        inst!.latestValue.retrySettingsReconcile();
        await drain();
        assert.equal(inst!.latestValue.userSettings?.dailyCalorieTarget, 2444);
        assert.equal(inst!.latestValue.settingsError, null);

        // 3. P2-2 partial bottle-size save during pending cross-session reconciliation preserves
        //    BOTH the earlier committed 2,444-kcal target (+ goalHistory) AND bottleSize: 600.
        const initialPartial = snap({ dailyCalorieTarget: 2100, onboardingCompleted: true });
        harnessState.docs.set('u-partial', initialPartial);
        harnessState.committedDocs.set('u-partial', initialPartial);
        switchTo({ uid: 'u-partial' });
        await drain();
        const gatePartial = deferred<void>();
        harnessState.pendingSaveGate = gatePartial;
        const writePartial = inst!.latestValue.updateSettings({ dailyCalorieTarget: 2444 }).catch(() => {});
        await drain();
        switchTo(null);
        await drain();
        switchTo({ uid: 'u-partial' });
        await drain();
        const heldRead = deferred<void>();
        harnessState.readGate = heldRead;
        gatePartial.resolve();
        await writePartial;
        await drain();

        await inst!.latestValue.updateSettings({ bottleSize: 600 });
        heldRead.resolve();
        await drain();
        assert.equal(inst!.latestValue.userSettings?.dailyCalorieTarget, 2444, 'bottle-size save must not discard prior committed calorie target');
        assert.equal(inst!.latestValue.userSettings?.bottleSize, 600);
        assert.ok(inst!.latestValue.userSettings?.goalHistory, 'prior committed goalHistory must reach the store');

        // 4. P2-2 weight check-in during pending cross-session reconciliation preserves BOTH
        //    the prior committed calorie target AND the new weight check-in.
        const initialCheckIn = snap({ dailyCalorieTarget: 2100, currentWeight: 72, onboardingCompleted: true });
        harnessState.docs.set('u-checkin', initialCheckIn);
        harnessState.committedDocs.set('u-checkin', initialCheckIn);
        switchTo({ uid: 'u-checkin' });
        await drain();
        const gateCheckIn = deferred<void>();
        harnessState.pendingSaveGate = gateCheckIn;
        const writeCheckIn = inst!.latestValue.updateSettings({ dailyCalorieTarget: 2444 }).catch(() => {});
        await drain();
        switchTo(null);
        await drain();
        switchTo({ uid: 'u-checkin' });
        await drain();
        const heldCheckInRead = deferred<void>();
        harnessState.readGate = heldCheckInRead;
        gateCheckIn.resolve();
        await writeCheckIn;
        await drain();

        await inst!.latestValue.saveCheckIn({ weight: 74, date: '2026-12-29' });
        heldCheckInRead.resolve();
        await drain();
        assert.equal(inst!.latestValue.userSettings?.dailyCalorieTarget, 2444, 'weight check-in must not discard prior committed calorie target');
        assert.equal(inst!.latestValue.userSettings?.currentWeight, 74);

        // 5. P2-2 overlapping edit of the SAME field (2,600 kcal) still wins over older 2,444 kcal.
        const initialSame = snap({ dailyCalorieTarget: 2100, onboardingCompleted: true });
        harnessState.docs.set('u-samefield', initialSame);
        harnessState.committedDocs.set('u-samefield', initialSame);
        switchTo({ uid: 'u-samefield' });
        await drain();
        const gateSame = deferred<void>();
        harnessState.pendingSaveGate = gateSame;
        const writeSame = inst!.latestValue.updateSettings({ dailyCalorieTarget: 2444 }).catch(() => {});
        await drain();
        switchTo(null);
        await drain();
        switchTo({ uid: 'u-samefield' });
        await drain();
        const heldSameRead = deferred<void>();
        harnessState.readGate = heldSameRead;
        gateSame.resolve();
        await writeSame;
        await drain();

        await inst!.latestValue.updateSettings({ dailyCalorieTarget: 2600 });
        heldSameRead.resolve();
        await drain();
        assert.equal(inst!.latestValue.userSettings?.dailyCalorieTarget, 2600, 'newer same-field edit must win over older cross-session reconciliation');
    } finally {
        for (const id of timers) globalThis.clearTimeout(id);
        timers.clear();
        if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
        else Object.assign(globalThis, { window: prevWindow });
    }
});

test('behavioral (Finding 4 & Grocery header): ShoppingList stays usable on unverified refresh and hides 0 meals planned when plan is unavailable', async () => {
    const key = `shoppingListUi_${Math.random()}`;
    const storeState = {
        activePlan: null as Record<string, unknown> | null,
        userSettings: { dailyCalorieTarget: 2000 },
        groceryItems: [] as Array<Record<string, unknown>>,
        loading: { initial: false, plan: false, grocery: false },
        planReady: true,
        planError: null as string | null,
        groceryReady: false,
        groceryLoadedOnce: false,
        groceryError: null as string | null,
        refreshGrocery: async () => null,
        addGroceryItem: async () => true,
        toggleGroceryCheck: async () => true,
        deleteGroceryItem: async () => true,
        clearCheckedGroceryItems: async () => true,
    };
    Object.assign(globalThis, { [key]: storeState });

    const shoppingListSource = compileTs('src/features/groceries/ShoppingList.tsx', true)
        .replace(/(['"])react\/jsx-runtime\1/g, JSON.stringify(import.meta.resolve('react/jsx-runtime')))
        .replace(/(['"])react\1/g, JSON.stringify(import.meta.resolve('react')))
        .replace(/(['"])react-router-dom\1/g, JSON.stringify(import.meta.resolve('react-router-dom')))
        .replace(/(['"])\.\.\/\.\.\/app\/providers\/auth-context\1/g, JSON.stringify(dataModule('export const useAuth = () => ({ user: { uid: "u1" } });')))
        .replace(/(['"])\.\.\/\.\.\/app\/providers\/store\1/g, JSON.stringify(dataModule(`export const useAppStore = () => globalThis[${JSON.stringify(key)}];`)))
        .replace(/(['"])\.\/shoppingService\1/g, JSON.stringify(dataModule('export {};')))
        .replace(/(['"])\.\.\/meal-planning\/lib\/plan-goal\1/g, JSON.stringify(dataModule('export const goalOn = () => ({ calories: 2000 });')))
        .replace(/(['"])\.\.\/\.\.\/shared\/ingredients\1/g, JSON.stringify(dataModule(compileTs('src/shared/ingredients.ts'))))
        .replace(/(['"])\.\.\/\.\.\/shared\/date-utils\1/g, JSON.stringify(dataModule(compileTs('src/shared/date-utils.ts'))));

    const { default: ShoppingList } = await import(dataModule(shoppingListSource));
    const render = () => renderToStaticMarkup(createElement(MemoryRouter, null, createElement(ShoppingList)));

    // 1. Cold startup before first grocery load: shows Loading list..., never empty-list flash.
    const coldHtml = render();
    assert.match(coldHtml, /Loading list\.\.\./);
    assert.doesNotMatch(coldHtml, /Your grocery list is empty/);

    // 2. Previously loaded grocery list with unverified offline toggle: list remains visible
    //    AND exposes Retry Grocery List instead of blanking to Loading list...
    storeState.groceryLoadedOnce = true;
    storeState.groceryReady = false;
    storeState.groceryItems = [{ id: 'g1', name: 'Avocado', quantity: 2, unit: 'pcs', aisle: 'Produce', isChecked: true, source: 'manual' }];
    const unverifiedHtml = render();
    assert.match(unverifiedHtml, /Avocado/);
    assert.match(unverifiedHtml, /Retry Grocery List/);
    assert.doesNotMatch(unverifiedHtml, /Loading list\.\.\./);

    // 3. Finding 5 (R4): Previously loaded empty list followed by a failed refresh after a write
    //    must show the error + Retry button and NEVER render the definitive empty-list message.
    storeState.groceryLoadedOnce = true;
    storeState.groceryReady = false;
    storeState.groceryError = 'Could not load your grocery list. Please try again.';
    storeState.groceryItems = [];
    const failedRefreshEmptyHtml = render();
    assert.match(failedRefreshEmptyHtml, /Could not load your grocery list/);
    assert.match(failedRefreshEmptyHtml, /Retry Grocery List/);
    assert.doesNotMatch(failedRefreshEmptyHtml, /Your grocery list is empty/);

    // 3b. Finding 4 (R5): Pending post-write refresh on an empty list MUST suppress
    //     the definitive empty-list message while refreshing.
    storeState.groceryLoadedOnce = true;
    storeState.groceryReady = true;
    storeState.groceryError = null;
    storeState.loading = { initial: false, plan: false, grocery: true };
    storeState.groceryItems = [];
    const pendingRefreshEmptyHtml = render();
    assert.match(pendingRefreshEmptyHtml, /Refreshing your grocery list/);
    assert.doesNotMatch(pendingRefreshEmptyHtml, /Your grocery list is empty/);
    storeState.loading = { initial: false, plan: false, grocery: false };

    // 4. Failed plan refresh while an older activePlan exists: shows Weekly plan unavailable
    //    and NEVER renders "0 meals planned".
    storeState.groceryReady = true;
    storeState.groceryError = null;
    storeState.planReady = false;
    storeState.planError = 'Could not load your weekly plan. Please try again.';
    storeState.activePlan = {
        id: '2026-12-28',
        weekStart: '2026-12-28',
        goal: 'Fat Loss',
        days: [{ date: '2026-12-29', meals: [{ id: 'm1', name: 'Eggs' }] }],
    };
    const unavailablePlanHtml = render();
    assert.match(unavailablePlanHtml, /Weekly plan unavailable/);
    assert.doesNotMatch(unavailablePlanHtml, /0 meals planned/);

    // R11 P2-1: Mounted SavedDataGate + ShoppingList must keep <Outlet /> at a stable
    // React tree position so showing and clearing settingsError NEVER unmounts the route
    // or discards unsaved input drafts.
    const appLines = readFileSync(resolve('src/app/App.tsx'), 'utf8').split('\n');
    const gateStart = appLines.findIndex(l => l.startsWith('function SavedDataGate()'));
    const gateEnd = appLines.findIndex((l, idx) => idx > gateStart && l.startsWith('function AppRoutes()'));
    const gateCompiled = ts.transpileModule(appLines.slice(gateStart, gateEnd).join('\n'), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.React },
        fileName: 'SavedDataGate.tsx',
    }).outputText;

    let gateSettingsError: string | null = null;
    const SavedDataGate = new Function(
        'React', 'Outlet', 'useAuth', 'useAppStore',
        `${gateCompiled}; return SavedDataGate;`,
    )(
        { createElement, Fragment },
        Outlet,
        () => ({ initializing: false, initError: null, retryInitialize: async () => {} }),
        () => ({
            userSettings: { onboardingCompleted: true, dailyCalorieTarget: 2100 },
            settingsError: gateSettingsError,
            loading: { initial: false, plan: false, grocery: false },
            retrySavedData: () => {},
            retrySettingsReconcile: () => {},
        }),
    );

    class FakeEl {
        tagName: string;
        nodeName: string;
        nodeType = 1;
        ownerDocument: unknown;
        style: Record<string, unknown> = {};
        childNodes: FakeEl[] = [];
        parentNode: FakeEl | null = null;
        namespaceURI = 'http://www.w3.org/1999/xhtml';
        value = '';
        [prop: string]: unknown;
        constructor(tag: string, ownerDoc: unknown) {
            this.tagName = tag.toUpperCase();
            this.nodeName = tag.toUpperCase();
            this.ownerDocument = ownerDoc;
        }
        addEventListener() {}
        removeEventListener() {}
        setAttribute(k: string, v: unknown) { this[k] = v; }
        removeAttribute(k: string) { delete this[k]; }
        appendChild(c: FakeEl) { this.childNodes.push(c); c.parentNode = this; return c; }
        insertBefore(c: FakeEl, b: FakeEl | null) {
            const idx = b ? this.childNodes.indexOf(b) : -1;
            if (idx >= 0) this.childNodes.splice(idx, 0, c);
            else this.childNodes.push(c);
            c.parentNode = this;
            return c;
        }
        removeChild(c: FakeEl) {
            const idx = this.childNodes.indexOf(c);
            if (idx >= 0) this.childNodes.splice(idx, 1);
            c.parentNode = null;
            return c;
        }
    }

    const fakeDoc: Record<string, unknown> = {
        nodeType: 9,
        createElement: (tag: string) => new FakeEl(tag, fakeDoc),
        createTextNode: (text: string) => ({ nodeType: 3, nodeValue: text, parentNode: null }),
        addEventListener() {},
        removeEventListener() {},
    };
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const fakeWindow = {
        document: fakeDoc,
        HTMLIFrameElement: class {},
        addEventListener() {},
        removeEventListener() {},
        location: { protocol: 'http:' },
    };
    fakeDoc.defaultView = fakeWindow;
    Object.assign(globalThis, { window: fakeWindow, document: fakeDoc });

    try {
        storeState.groceryReady = true;
        storeState.groceryLoadedOnce = true;
        storeState.groceryError = null;
        storeState.planReady = true;
        storeState.planError = null;
        const container = new FakeEl('div', fakeDoc);
        const root = createRoot(container as unknown as Element);
        const renderTree = () => flushSync(() => {
            root.render(
                createElement(MemoryRouter, null,
                    createElement(Routes, null,
                        createElement(Route, { element: createElement(SavedDataGate) },
                            createElement(Route, { path: '/', element: createElement(ShoppingList) }),
                        ),
                    ),
                ),
            );
        });
        const walk = (n: FakeEl): FakeEl[] => [n, ...(n.childNodes ?? []).flatMap(walk)];
        const findInput = () => walk(container).find((n) => n.tagName === 'INPUT')!;
        const typeDraft = (text: string) => flushSync(() => {
            const el = findInput();
            const propsKey = Object.keys(el).find((k) => k.startsWith('__reactProps'))!;
            (el[propsKey] as { onChange: (ev: { target: { value: string } }) => void }).onChange({ target: { value: text } });
        });

        renderTree();
        typeDraft('2 avocados');
        const inputBeforeError = findInput();
        assert.equal(inputBeforeError.value, '2 avocados');

        // Normal -> settingsError banner shown: input instance AND unsaved draft MUST survive!
        gateSettingsError = 'We could not refresh your latest saved settings.';
        renderTree();
        const inputDuringError = findInput();
        assert.equal(inputDuringError, inputBeforeError, 'showing settingsError banner must not remount Outlet');
        assert.equal(inputDuringError.value, '2 avocados', 'unsaved Quick Add draft must survive settingsError banner appearing');

        // settingsError banner cleared -> recovered: input instance AND unsaved draft MUST survive!
        gateSettingsError = null;
        renderTree();
        const inputAfterRecovery = findInput();
        assert.equal(inputAfterRecovery, inputBeforeError, 'clearing settingsError banner must not remount Outlet');
        assert.equal(inputAfterRecovery.value, '2 avocados', 'unsaved Quick Add draft must survive settingsError banner clearing');

        flushSync(() => root.unmount());
        // Allow React 19's post-unmount scheduler tick to settle before removing fake window/document.
        await new Promise((r) => setTimeout(r, 20));
    } finally {
        if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
        else Object.assign(globalThis, { window: prevWindow });
        if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document;
        else Object.assign(globalThis, { document: prevDocument });
    }
});

test('PR 5 wires decoupled startup readiness across auth, store, Dashboard, ShoppingList, and MealPlanner GA3', () => {
    const authSrc = readFileSync(resolve('src/app/providers/auth-context.tsx'), 'utf8');
    const appSrc = readFileSync(resolve('src/app/App.tsx'), 'utf8');
    const userSrc = readFileSync(resolve('src/services/userService.ts'), 'utf8');
    const storeSrc = readFileSync(resolve('src/app/providers/store.tsx'), 'utf8');
    const dashSrc = readFileSync(resolve('src/features/dashboard/Dashboard.tsx'), 'utf8');
    const shopSrc = readFileSync(resolve('src/features/groceries/ShoppingList.tsx'), 'utf8');
    const shopServiceSrc = readFileSync(resolve('src/features/groceries/shoppingService.ts'), 'utf8');
    const plannerSrc = readFileSync(resolve('src/features/meal-planning/MealPlanner.tsx'), 'utf8');

    assert.match(authSrc, /clearStartupUserRead\(\)/, 'auth switch must clear startup user-doc handoff');
    assert.match(authSrc, /authSeqRef\.current/, 'auth init and retry callbacks must share monotonic session sequence');
    assert.match(authSrc, /blockOutlet/, 'retryInitialize must support re-gating SavedDataGate Outlet during recovery');
    assert.match(appSrc, /if \(initializing \|\| loading\.initial\)/, 'SavedDataGate must gate Outlet on both initializing and loading.initial');
    assert.match(appSrc, /retryInitialize\(\{\s*blockOutlet:\s*true\s*\}\)/, 'SavedDataGate Retry Saved Data must re-gate Outlet while re-initializing');
    assert.match(userSrc, /startupUserDocHandoff\.beginInitRead\(/, 'initializeUser must start shared user-doc read');
    assert.match(userSrc, /startupUserDocHandoff\.consumeOrReadForSettings\(/, 'getUserSettings must consume shared user-doc read');
    assert.match(userSrc, /startupUserDocHandoff\.invalidate\(userId\)/, 'writes must invalidate handoff');
    assert.doesNotMatch(storeSrc, /Promise\.allSettled\(\[\s*withTimeout\(userService\.getUserSettings/, 'store must not block settings on plan and grocery reads');
    assert.match(storeSrc, /START_INITIAL_DATA_LOAD/, 'store must reset readiness flags on initial/retry loads');
    assert.match(storeSrc, /groceryLoadedOnce/, 'store must track whether grocery list has loaded once');
    assert.match(shopServiceSrc, /getGeneratedGroceryPlanIds/, 'shoppingService must expose unbounded generated-item scope check for GA3');
    assert.match(plannerSrc, /getGeneratedGroceryPlanIds/, 'GA3 Add to List must verify generated items beyond 500-item display limit');
    assert.match(dashSrc, /Retry Weekly Plan/, 'Dashboard must expose Retry Weekly Plan on unresolved/failed plan');
    assert.match(shopSrc, /listIsActivePlans && verifiedActivePlan/, 'ShoppingList meal count must use verifiedActivePlan');
});
