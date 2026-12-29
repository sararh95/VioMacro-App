import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
    applyGroceryErrorReadiness,
    applyPlanErrorReadiness,
    createStartupUserDocHandoff,
    DEFAULT_STARTUP_HANDOFF_TTL_MS,
    isCurrentReadSequence,
    isSettingsRecord,
    startStartupLoadReadiness,
    type StartupDocSnapshotLike,
} from '../../src/services/lib/startup-user-read.ts';

function makeSnapshot(settings?: Record<string, unknown> | null): StartupDocSnapshotLike {
    if (settings === undefined) {
        return { exists: () => false, data: () => undefined };
    }
    return {
        exists: () => true,
        data: () => (settings === null ? {} : { settings }),
    };
}

test('startup user-doc handoff shares one read between initializeUser and getUserSettings (in-flight and fast settle)', async () => {
    let now = 1_000;
    let reads = 0;
    const handoff = createStartupUserDocHandoff({ now: () => now, ttlMs: 5_000 });

    // 1. In-flight sharing: initializeUser and getUserSettings run concurrently -> 1 Firestore read.
    let resolveFirst!: (snap: StartupDocSnapshotLike) => void;
    const initPromise = handoff.beginInitRead('user-a', () => {
        reads += 1;
        return new Promise((resolve) => { resolveFirst = resolve; });
    });
    const settingsPromise = handoff.consumeOrReadForSettings('user-a', async () => {
        reads += 1;
        return makeSnapshot({ dailyCalorieTarget: 9999 });
    });
    assert.equal(reads, 1, 'concurrent startup reads must coalesce to 1 getDoc');
    resolveFirst(makeSnapshot({ dailyCalorieTarget: 2100, onboardingCompleted: true }));
    const [initSnap, settingsSnap] = await Promise.all([initPromise, settingsPromise]);
    assert.equal(initSnap.data()?.settings && (initSnap.data()!.settings as Record<string, unknown>).dailyCalorieTarget, 2100);
    assert.equal(settingsSnap, initSnap);

    // 2. One-shot consumption: a second getUserSettings call (e.g. Retry Saved Data) reads fresh!
    const retrySnap = await handoff.consumeOrReadForSettings('user-a', async () => {
        reads += 1;
        return makeSnapshot({ dailyCalorieTarget: 2250, onboardingCompleted: true });
    });
    assert.equal(reads, 2, 'retry after consumption must issue a fresh read');
    assert.equal((retrySnap.data()!.settings as Record<string, unknown>).dailyCalorieTarget, 2250);

    // 3. Fast-settle handoff: initializeUser finishes 2ms before AppProvider effect mounts -> still 1 read!
    await handoff.beginInitRead('user-a', async () => {
        reads += 1;
        return makeSnapshot({ dailyCalorieTarget: 2300, onboardingCompleted: true });
    });
    now += 2;
    const consumedFast = await handoff.consumeOrReadForSettings('user-a', async () => {
        reads += 1;
        return makeSnapshot({ dailyCalorieTarget: 9999 });
    });
    assert.equal(reads, 3, 'fast-settled init read must be consumed once by getUserSettings');
    assert.equal((consumedFast.data()!.settings as Record<string, unknown>).dailyCalorieTarget, 2300);

    // 4. Expired handoff (past TTL) is ignored and reads fresh.
    await handoff.beginInitRead('user-a', async () => {
        reads += 1;
        return makeSnapshot({ dailyCalorieTarget: 1800 });
    });
    now += 6_000;
    const expiredSnap = await handoff.consumeOrReadForSettings('user-a', async () => {
        reads += 1;
        return makeSnapshot({ dailyCalorieTarget: 1950 });
    });
    assert.equal(reads, 5, 'expired handoff must not be reused');
    assert.equal((expiredSnap.data()!.settings as Record<string, unknown>).dailyCalorieTarget, 1950);
    assert.equal(DEFAULT_STARTUP_HANDOFF_TTL_MS, 5_000);
});

test('startup user-doc handoff isolates accounts, clears rejections, and drops on write invalidation', async () => {
    let reads = 0;
    const handoff = createStartupUserDocHandoff();

    // 1. Account switch clears Account A handoff so Account B never reads A's snapshot (AUD-015).
    await handoff.beginInitRead('user-a', async () => {
        reads += 1;
        return makeSnapshot({ dailyCalorieTarget: 1111 });
    });
    handoff.clear();
    const bSnap = await handoff.consumeOrReadForSettings('user-b', async () => {
        reads += 1;
        return makeSnapshot({ dailyCalorieTarget: 2222 });
    });
    assert.equal(reads, 2);
    assert.equal((bSnap.data()!.settings as Record<string, unknown>).dailyCalorieTarget, 2222);

    // 2. Same-account sign-out -> sign-in (clear) also drops prior session handoff.
    await handoff.beginInitRead('user-a', async () => {
        reads += 1;
        return makeSnapshot({ dailyCalorieTarget: 1111 });
    });
    handoff.clear();
    const freshA = await handoff.consumeOrReadForSettings('user-a', async () => {
        reads += 1;
        return makeSnapshot({ dailyCalorieTarget: 1500 });
    });
    assert.equal(reads, 4);
    assert.equal((freshA.data()!.settings as Record<string, unknown>).dailyCalorieTarget, 1500);

    // 3. Failed init read clears immediately so Retry Saved Data reads fresh (and late A rejection never clears B).
    let rejectA!: (err: Error) => void;
    const failingA = handoff.beginInitRead('user-a', () => new Promise((_resolve, reject) => { rejectA = reject; }));
    handoff.clear();
    await handoff.beginInitRead('user-b', async () => {
        reads += 1;
        return makeSnapshot({ dailyCalorieTarget: 2400 });
    });
    rejectA(new Error('offline A'));
    await assert.rejects(failingA, /offline A/);
    const bAfterAReject = await handoff.consumeOrReadForSettings('user-b', async () => {
        reads += 1;
        return makeSnapshot({ dailyCalorieTarget: 9999 });
    });
    assert.equal(reads, 5, 'late A rejection must not clear B handoff');
    assert.equal((bAfterAReject.data()!.settings as Record<string, unknown>).dailyCalorieTarget, 2400);

    // 4. Write invalidation drops unconsumed handoff so post-write read is fresh.
    await handoff.beginInitRead('user-a', async () => {
        reads += 1;
        return makeSnapshot({ dailyCalorieTarget: 1700 });
    });
    handoff.invalidate('user-a');
    const afterWrite = await handoff.consumeOrReadForSettings('user-a', async () => {
        reads += 1;
        return makeSnapshot({ dailyCalorieTarget: 2000 });
    });
    assert.equal(reads, 7);
    assert.equal((afterWrite.data()!.settings as Record<string, unknown>).dailyCalorieTarget, 2000);

    // 5. Settings-object check rejects null, undefined, primitives, and arrays.
    assert.equal(isSettingsRecord({ onboardingCompleted: true }), true);
    assert.equal(isSettingsRecord(null), false);
    assert.equal(isSettingsRecord(undefined), false);
    assert.equal(isSettingsRecord([]), false);
    assert.equal(isSettingsRecord('invalid'), false);
});

test('readiness and sequence helpers reset stale readiness on retry/error and drop delayed startup reads', () => {
    // 1. Finding 1: Retry Saved Data starts a replacement load -> MUST clear prior groceryReady/planReady.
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

    // 2. Failed grocery/plan refresh MUST clear readiness so GA3 and empty states never trust stale data.
    const afterGroceryFailure = applyGroceryErrorReadiness(afterFirstGrocery, 'Could not load your grocery list.');
    assert.equal(afterGroceryFailure.groceryReady, false);
    assert.equal(afterGroceryFailure.loading.grocery, false);
    assert.equal(afterGroceryFailure.groceryError, 'Could not load your grocery list.');

    const afterPlanFailure = applyPlanErrorReadiness(afterFirstGrocery, 'Could not load your weekly plan.');
    assert.equal(afterPlanFailure.planReady, false);
    assert.equal(afterPlanFailure.loading.plan, false);
    assert.equal(afterPlanFailure.planError, 'Could not load your weekly plan.');

    // 3. Finding 2: Delayed startup plan read (seq=1) after confirmPlan bumps seq=2 MUST be rejected.
    assert.equal(isCurrentReadSequence(1, 1, 1, 1), true);
    assert.equal(isCurrentReadSequence(1, 1, 2, 1), false, 'delayed startup plan read must not overwrite confirmed plan');
    assert.equal(isCurrentReadSequence(2, 1, 1, 1), false, 'prior account session read must be dropped');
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
    assert.match(appSrc, /if \(initializing \|\| loading\.initial\)/, 'SavedDataGate must gate Outlet on both initializing and loading.initial');
    assert.match(userSrc, /startupUserDocHandoff\.beginInitRead\(/, 'initializeUser must start shared user-doc read');
    assert.match(userSrc, /startupUserDocHandoff\.consumeOrReadForSettings\(/, 'getUserSettings must consume shared user-doc read');
    assert.match(userSrc, /startupUserDocHandoff\.invalidate\(userId\)/, 'writes and missing-account transactions must invalidate handoff');
    assert.doesNotMatch(storeSrc, /Promise\.allSettled\(\[\s*withTimeout\(userService\.getUserSettings/, 'store must not block settings on plan and grocery reads');
    assert.match(storeSrc, /START_INITIAL_DATA_LOAD/, 'store must reset readiness flags on initial/retry loads');
    assert.match(storeSrc, /planReadSeqRef/, 'store must guard plan reads against delayed overwrites');
    assert.match(storeSrc, /groceryReadSeqRef/, 'store must guard grocery reads against delayed overwrites');
    assert.match(shopServiceSrc, /if \(snapshot\.metadata\.fromCache\)/, 'getGroceryList must verify cache-only snapshots against server');
    assert.match(userSrc, /withInitReadTimeout/, 'initializeUser must bound its shared user-doc read timeout');
    assert.match(storeSrc, /if \(!user \|\| sessionRef\.current !== user\) return/, 'refreshPlan/refreshGrocery must reject obsolete account closures');
    assert.match(storeSrc, /SET_GROCERY_UNVERIFIED/, 'grocery mutations superseding an in-flight refresh must mark readiness unverified and reconcile');
    assert.match(storeSrc, /supersededPlanRead/, 'current-week meal ticks must supersede and reconcile delayed startup plan reads');
    assert.match(dashSrc, /!isPlanReady\s*\?/, 'Dashboard must gate empty-week card on planReady');
    assert.match(dashSrc, /const planUnresolved = !activePlan && !isPlanReady/, 'Dashboard macro cards must guard unresolved plan state');
    assert.match(shopSrc, /if \(!isGroceryReady\)/, 'ShoppingList must gate empty list on groceryReady');
    assert.match(shopSrc, /planSubtitle/, 'ShoppingList header must guard unresolved plan label');
    assert.match(plannerSrc, /if \(!\(groceryReady \?\? true\) \|\| storeLoading\?\.grocery\)[\s\S]*?refreshGrocery\(\{\s*reuseInFlight:\s*true\s*\}\)/, 'GA3 Add to List must ensure grocery list is loaded before deciding whether to confirm');
});
