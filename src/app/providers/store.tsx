import { createContext, useContext, useEffect, useReducer, useCallback, useMemo, useRef, useState, type ReactNode } from 'react';
import { Timestamp } from 'firebase/firestore';
import { auth } from '../../services/firebase/firebase';
import { useAuth } from './auth-context';
import * as userService from '../../services/userService';
import {
    applyGroceryErrorReadiness,
    applyPlanErrorReadiness,
    isCurrentReadSequence,
    startStartupLoadReadiness,
    subscribeUserSettingsCommitted,
    withSettingsWriteOrigin,
} from '../../services/lib/startup-user-read';
import * as planService from '../../features/meal-planning/planService';
import * as shoppingService from '../../features/groceries/shoppingService';
import type { UserSettings } from '../../services/userService';
import type { MealPlan } from '../../features/meal-planning/planService';
import type { GroceryItem } from '../../features/groceries/shoppingService';
import { getWeekStartKey, toLocalDateKey } from '../../shared/date-utils';
import { trackSave } from '../../shared/pending-saves';
import { withGoalStart } from '../../features/meal-planning/lib/plan-goal';
import { settleMealTick, startMealTick, withMealEaten, extractMealStatus, type PendingMealTicks } from '../../features/meal-planning/lib/meal-status';
import {
    readPlanDraftState, patchPlanDraftWeek, planDraftStorageKey, getSavedPlanVersion, sameSavedPlanVersion,
    samePlanStructure, matchesOwnSavedTicks, draftBaseVersion, type VerifiedPlan, applyDraftTicks, planSaveInput,
    type PlanDrafts, type PlanDraftOptions, type PlanDraftMetadata, type PlanDraftState,
    type LocalPlanDraft, type SavedPlanVersion, type CommittedPlanVersion,
} from '../../features/meal-planning/plan-drafts';

// --- State Definition ---
interface AppState {
    userSettings: UserSettings | null;
    activePlan: MealPlan | null;
    groceryItems: GroceryItem[];
    loading: {
        initial: boolean;
        plan: boolean;
        grocery: boolean;
    };
    planReady: boolean;
    groceryReady: boolean;
    groceryLoadedOnce: boolean;
    settingsError: string | null;
    planError: string | null;
    groceryError: string | null;
    error: string | null;
    selectedDay: string | null; // ISO Date YYYY-MM-DD
    draftPlan: MealPlan | null; // For persisting unsaved work
    planDrafts: PlanDrafts;
    draftMetadata: Record<string, PlanDraftMetadata>;
    draftStorageError: string | null;
    unkeptDrafts: boolean;
    confirmingPlanWeeks: Record<string, boolean>;
    planSaveRevision: number;
}

const initialState: AppState = {
    userSettings: null,
    activePlan: null,
    groceryItems: [],
    loading: {
        initial: true,
        plan: false,
        grocery: false,
    },
    planReady: false,
    groceryReady: false,
    groceryLoadedOnce: false,
    settingsError: null,
    planError: null,
    groceryError: null,
    error: null,
    selectedDay: toLocalDateKey(new Date()),
    draftPlan: null,
    planDrafts: {},
    draftMetadata: {},
    draftStorageError: null,
    unkeptDrafts: false,
    confirmingPlanWeeks: {},
    planSaveRevision: 0,
};

function isIncompleteReplacementSettings(previous: UserSettings | null, next: UserSettings): boolean {
    if (!previous) return false;
    if (previous.onboardingCompleted === true && typeof next.onboardingCompleted !== 'boolean') {
        return true;
    }
    if (
        typeof previous.dailyCalorieTarget === 'number' &&
        previous.dailyCalorieTarget > 0 &&
        typeof next.dailyCalorieTarget !== 'number'
    ) {
        return true;
    }
    return false;
}

const INITIAL_DATA_TIMEOUT_MS = 10000;

function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
    return new Promise((resolve, reject) => {
        const timer = window.setTimeout(() => {
            reject(new Error(`${label} timed out. Please check the local services and try again.`));
        }, INITIAL_DATA_TIMEOUT_MS);

        promise
            .then((value) => {
                window.clearTimeout(timer);
                resolve(value);
            })
            .catch((error) => {
                window.clearTimeout(timer);
                reject(error);
            });
    });
}

// --- Actions ---
type Action =
    | { type: 'START_INITIAL_DATA_LOAD' }
    | { type: 'SET_INITIAL_LOADING'; payload: boolean }
    | { type: 'SET_USER_SETTINGS'; payload: UserSettings }
    | { type: 'SET_SETTINGS_ERROR'; payload: string | null }
    | { type: 'MERGE_USER_SETTINGS'; payload: Partial<UserSettings> }
    | { type: 'SET_ACTIVE_PLAN'; payload: MealPlan | null }
    | { type: 'SET_PLAN_ERROR'; payload: string | null }
    | { type: 'SET_GROCERY_ITEMS'; payload: GroceryItem[] }
    | { type: 'SET_GROCERY_ERROR'; payload: string | null }
    | { type: 'SET_GROCERY_UNVERIFIED' }
    | { type: 'SET_SELECTED_DAY'; payload: string }
    | { type: 'SET_ERROR'; payload: string | null }
    | { type: 'UPDATE_PLAN_OPTIMISTIC'; payload: MealPlan }
    // G-B: one meal, in both the saved plan and the planner's draft. The tick
    // and its undo both go through here, so an undo cannot erase a newer tick.
    | { type: 'SET_MEAL_EATEN'; payload: { planId: string; mealId: string; isEaten: boolean } }
    | { type: 'UPDATE_GROCERY_OPTIMISTIC'; payload: GroceryItem[] }
    // AUD-018: the caller used to compute the next list from a closed-over
    // snapshot. Two quick taps both read the same stale array and the second
    // overwrote the first. The reducer always sees current state.
    | { type: 'TOGGLE_GROCERY_OPTIMISTIC'; payload: { itemId: string; isChecked: boolean } }
    | { type: 'REMOVE_GROCERY_OPTIMISTIC'; payload: { itemId: string } }
    | { type: 'SET_LOADING_PLAN'; payload: boolean }
    | { type: 'SET_LOADING_GROCERY'; payload: boolean }
    | { type: 'SET_DRAFT_PLAN'; payload: MealPlan | null }
    | { type: 'SET_PLAN_DRAFTS'; payload: { drafts: PlanDrafts; metadata: Record<string, PlanDraftMetadata>; error: string | null; unkept: boolean } }
    | { type: 'SET_CONFIRMING_PLAN'; payload: { week: string; saving: boolean } }
    | { type: 'SET_PLAN_SAVED'; payload: MealPlan }
    | { type: 'READ_PLAN_AGAIN' }
    // AUD-015: signing out must empty the store, not merely stop loading.
    | { type: 'RESET_FOR_NEW_USER' };

// --- Reducer ---
function appReducer(state: AppState, action: Action): AppState {
    switch (action.type) {
        case 'RESET_FOR_NEW_USER':
            // Everything except selectedDay, which is a calendar position rather
            // than account data.
            return { ...initialState, selectedDay: state.selectedDay };
        case 'START_INITIAL_DATA_LOAD': {
            const next = startStartupLoadReadiness(state);
            return {
                ...state,
                ...next,
                groceryLoadedOnce: false,
                settingsError: null,
                activePlan: null,
                groceryItems: [],
                error: null,
            };
        }
        case 'SET_INITIAL_LOADING':
            return { ...state, loading: { ...state.loading, initial: action.payload } };
        case 'SET_USER_SETTINGS':
            return {
                ...state,
                userSettings: action.payload,
                settingsError: null,
                error: !state.planError && !state.groceryError ? null : state.error,
            };
        case 'SET_SETTINGS_ERROR':
            return {
                ...state,
                settingsError: action.payload,
                loading: { ...state.loading, initial: false },
            };
        case 'MERGE_USER_SETTINGS':
            return {
                ...state,
                userSettings: {
                    ...state.userSettings,
                    ...action.payload,
                    goalHistory: { ...state.userSettings?.goalHistory, ...action.payload.goalHistory },
                },
                loading: { ...state.loading, initial: false },
            };
        case 'SET_ACTIVE_PLAN':
            return {
                ...state,
                activePlan: action.payload,
                planReady: true,
                planError: null,
                error: state.userSettings && !state.settingsError && !state.groceryError ? null : state.error,
                loading: { ...state.loading, plan: false },
            };
        case 'SET_PLAN_ERROR': {
            const next = applyPlanErrorReadiness(state, action.payload);
            return {
                ...state,
                ...next,
            };
        }
        case 'SET_GROCERY_ITEMS':
            return {
                ...state,
                groceryItems: action.payload,
                groceryReady: true,
                groceryLoadedOnce: true,
                groceryError: null,
                error: state.userSettings && !state.settingsError && !state.planError ? null : state.error,
                loading: { ...state.loading, grocery: false },
            };
        case 'SET_GROCERY_ERROR': {
            const next = applyGroceryErrorReadiness(state, action.payload);
            return {
                ...state,
                ...next,
            };
        }
        case 'SET_GROCERY_UNVERIFIED':
            return {
                ...state,
                groceryReady: false,
                loading: { ...state.loading, grocery: false },
            };
        case 'SET_SELECTED_DAY':
            return { ...state, selectedDay: action.payload };
        case 'SET_ERROR':
            return { ...state, error: action.payload };
        case 'UPDATE_PLAN_OPTIMISTIC':
            return { ...state, activePlan: action.payload };
        case 'SET_MEAL_EATEN': {
            const { planId, mealId, isEaten } = action.payload;
            const update = (plan: MealPlan | null) =>
                plan?.id === planId ? withMealEaten(plan, mealId, isEaten) : plan;
            return { ...state, activePlan: update(state.activePlan), draftPlan: update(state.draftPlan) };
        }
        case 'TOGGLE_GROCERY_OPTIMISTIC':
            return {
                ...state,
                groceryItems: state.groceryItems.map((item) =>
                    item.id === action.payload.itemId
                        ? { ...item, isChecked: action.payload.isChecked }
                        : item
                ),
            };
        case 'REMOVE_GROCERY_OPTIMISTIC':
            return {
                ...state,
                groceryItems: state.groceryItems.filter((item) => item.id !== action.payload.itemId),
            };
        case 'UPDATE_GROCERY_OPTIMISTIC':
            return { ...state, groceryItems: action.payload };
        case 'SET_LOADING_PLAN':
            return { ...state, loading: { ...state.loading, plan: action.payload } };
        case 'SET_LOADING_GROCERY':
            return { ...state, loading: { ...state.loading, grocery: action.payload } };
        case 'SET_DRAFT_PLAN':
            return { ...state, draftPlan: action.payload };
        case 'SET_PLAN_DRAFTS': {
            const week = state.draftPlan?.weekStart;
            return {
                ...state, planDrafts: action.payload.drafts, draftMetadata: action.payload.metadata,
                draftStorageError: action.payload.error, unkeptDrafts: action.payload.unkept,
                draftPlan: week && state.planDrafts[week] ? action.payload.drafts[week] ?? null : state.draftPlan,
            };
        }
        case 'SET_CONFIRMING_PLAN':
            return { ...state, confirmingPlanWeeks: { ...state.confirmingPlanWeeks, [action.payload.week]: action.payload.saving } };
        case 'SET_PLAN_SAVED': {
            const isCurrentWeek = action.payload.weekStart === getWeekStartKey();
            return {
                ...state,
                planSaveRevision: state.planSaveRevision + 1,
                activePlan: isCurrentWeek ? action.payload : state.activePlan,
                planReady: isCurrentWeek ? true : state.planReady,
                planError: isCurrentWeek ? null : state.planError,
                loading: isCurrentWeek ? { ...state.loading, plan: false } : state.loading,
            };
        }
        case 'READ_PLAN_AGAIN':
            return { ...state, planSaveRevision: state.planSaveRevision + 1 };
        default:
            return state;
    }
}

// --- Context ---
interface AppContextType extends AppState {
    refreshPlan: () => Promise<void>;
    refreshGrocery: (options?: { reuseInFlight?: boolean }) => Promise<GroceryItem[] | null>;
    updatePlan: (updates: Partial<MealPlan>) => Promise<void>;
    /** Resolves false when the server refused the tick and it has been undone. */
    toggleMealCompletion: (planId: string, mealId: string, isEaten: boolean, before?: MealPlan) => Promise<boolean>;
    toggleGroceryCheck: (itemId: string, isChecked: boolean) => Promise<boolean>;
    addGroceryItem: (item: Omit<GroceryItem, 'id'>) => Promise<boolean>;
    deleteGroceryItem: (itemId: string) => Promise<boolean>;
    clearCheckedGroceryItems: () => Promise<boolean>;
    setSelectedDay: (date: string) => void;
    updateSettings: (settings: Partial<UserSettings>) => Promise<void>;
    saveCheckIn: (data: userService.WeightCheckIn) => Promise<void>;
    retrySavedData: () => void;
    retrySettingsReconcile: () => void;
    setDraftPlan: (plan: MealPlan | null, options?: PlanDraftOptions) => void;
    confirmPlan: (plan: MealPlan, replacement?: SavedPlanVersion | null) => Promise<MealPlan | null>;
}

const AppContext = createContext<AppContextType | undefined>(undefined);

type OwnPlanVersion = VerifiedPlan & {
    ticks: ReadonlyMap<string, boolean>;
    serial: number;
    kind: 'tick' | 'confirm';
};

// --- Provider ---
export function AppProvider({ children }: { children: ReactNode }) {
    const { user, initError, initRecoveryVersion } = useAuth();
    const [state, dispatch] = useReducer(appReducer, initialState);
    const [loadAttempt, setLoadAttempt] = useState(0);
    const sessionRef = useRef(user);
    sessionRef.current = user;
    const initErrorRef = useRef(initError);
    initErrorRef.current = initError;
    const prevRecoveryVersionRef = useRef(initRecoveryVersion ?? 0);
    const storeSessionRef = useRef(0);
    const settingsReadSeqRef = useRef(0);
    const planReadSeqRef = useRef(0);
    // Only the check read of the last tap in this week may show the week: an earlier one can answer later.
    const weekTapRef = useRef(0);
    const groceryReadSeqRef = useRef(0);
    const inFlightSettingsRef = useRef<{ uid: string; session: number; seq: number } | null>(null);
    const needsCrossSessionSettingsReconcileRef = useRef(false);
    const inFlightPlanRef = useRef<{ uid: string; session: number; seq: number } | null>(null);
    const inFlightGroceryRef = useRef<{
        uid: string;
        session: number;
        seq: number;
        promise: Promise<GroceryItem[] | null>;
    } | null>(null);
    const retrySavedData = useCallback(() => setLoadAttempt(attempt => attempt + 1), []);
    const planDraftsRef = useRef<PlanDrafts>({});
    const draftMetadataRef = useRef<Record<string, PlanDraftMetadata>>({});
    const unkeptDraftsRef = useRef<Record<string, LocalPlanDraft>>({});
    const unkeptStoredRevisionsRef = useRef<Record<string, string | null>>({});
    const draftWriteErrorRef = useRef<string | null>(null);
    const storageWarningRef = useRef<string | null>(null);
    const pendingPlanConfirmsRef = useRef(new Map<string, { revisions: Set<string> }>());
    const planTickTasksRef = useRef(new Map<string, Set<Promise<boolean>>>());
    const planTickBasesRef = useRef(new Map<string, MealPlan>());
    const ownTicksRef = useRef(new Map<string, Map<string, boolean>>());
    const ownVersionsRef = useRef(new Map<string, OwnPlanVersion>());
    const ownVersionSerialRef = useRef(0);

    const publishDraftState = useCallback((stored: PlanDraftState, error: string | null = null) => {
        const drafts = { ...stored.drafts };
        const metadata = { ...stored.metadata };
        for (const [week, local] of Object.entries(unkeptDraftsRef.current)) {
            drafts[week] = local.plan;
            metadata[week] = local.metadata;
        }
        planDraftsRef.current = drafts;
        draftMetadataRef.current = metadata;
        storageWarningRef.current = stored.warning;
        dispatch({ type: 'SET_PLAN_DRAFTS', payload: {
            drafts, metadata, error: draftWriteErrorRef.current || error || stored.warning,
            unkept: Object.keys(unkeptDraftsRef.current).length > 0,
        } });
    }, []);

    useEffect(() => {
        storeSessionRef.current += 1;
        settingsReadSeqRef.current += 1;
        planReadSeqRef.current += 1;
        groceryReadSeqRef.current += 1;
        inFlightSettingsRef.current = null;
        needsCrossSessionSettingsReconcileRef.current = false;
        inFlightPlanRef.current = null;
        inFlightGroceryRef.current = null;
        dispatch({ type: 'RESET_FOR_NEW_USER' });
        unkeptDraftsRef.current = {};
        unkeptStoredRevisionsRef.current = {};
        draftWriteErrorRef.current = null;
        pendingPlanConfirmsRef.current.clear();
        planTickTasksRef.current.clear();
        planTickBasesRef.current.clear();
        ownTicksRef.current.clear();
        ownVersionsRef.current.clear();
        let stored: PlanDraftState = { drafts: {}, metadata: {}, warning: null };
        let error: string | null = null;
        if (user) {
            try { stored = readPlanDraftState(user.uid); }
            catch { error = 'Could not restore local plan drafts. Check your browser storage.'; }
        }
        publishDraftState(stored, error);
    }, [user, publishDraftState]);

    useEffect(() => {
        if (!user) return;
        const sync = (event: StorageEvent) => {
            if (event.key !== null && event.key !== planDraftStorageKey(user.uid)) return;
            try { publishDraftState(readPlanDraftState(user.uid)); }
            catch {
                publishDraftState({ drafts: planDraftsRef.current, metadata: draftMetadataRef.current, warning: storageWarningRef.current },
                    'Could not restore local plan drafts. Check your browser storage.');
            }
        };
        window.addEventListener('storage', sync);
        return () => window.removeEventListener('storage', sync);
    }, [user, publishDraftState]);

    useEffect(() => {
        if (!state.unkeptDrafts) return;
        const warn = (event: BeforeUnloadEvent) => {
            event.preventDefault();
            event.returnValue = '';
        };
        window.addEventListener('beforeunload', warn);
        return () => window.removeEventListener('beforeunload', warn);
    }, [state.unkeptDrafts]);

    /**
     * AUD-014: the single biggest performance defect in the audit.
     *
     * Every action below used to list a slice of `state` in its dependency
     * array, so their identities changed whenever that slice changed. The
     * context value was an inline object literal rebuilt on every render, and
     * `updateSettings` was declared inside it and never memoised at all.
     *
     * The result: ticking one meal checkbox re-rendered EVERY component
     * subscribed to useAppStore(), including MealPlanner at ~1,690 lines, and --
     * because of AUD-111 -- tore down and rebuilt the whole sidebar with it.
     *
     * The callbacks below only ever READ state; they never need a fresh closure
     * over it. Reading through a ref lets every one of them depend on `user`
     * alone, so their identities are stable for the life of the session and the
     * memoised value below actually holds.
     *
     * The ref is assigned during render on purpose. An effect would update it a
     * tick late, and a callback fired in that window would read stale state --
     * which is the bug this is meant to remove, not add.
     */
    const stateRef = useRef(state);
    stateRef.current = state;
    const persistDraftWeek = useCallback((
        week: string,
        update: (current: LocalPlanDraft | null, stored: LocalPlanDraft | null) => LocalPlanDraft | null | undefined,
    ): boolean => {
        if (!user || sessionRef.current !== user) return false;
        let chosen: LocalPlanDraft | null | undefined;
        let inspected = false;
        let storedRevision: string | null = null;
        let skipped = false;
        try {
            const stored = patchPlanDraftWeek(user.uid, week, current => {
                inspected = true;
                storedRevision = current?.metadata.revision ?? null;
                chosen = update(unkeptDraftsRef.current[week] ?? current, current);
                skipped = chosen === undefined;
                return skipped ? current : chosen ?? null;
            });
            if (!skipped) {
                delete unkeptDraftsRef.current[week];
                delete unkeptStoredRevisionsRef.current[week];
                if (Object.keys(unkeptDraftsRef.current).length === 0) draftWriteErrorRef.current = null;
            }
            publishDraftState(stored);
            return true;
        } catch {
            if (!inspected) {
                const memory = planDraftsRef.current[week]
                    ? { plan: planDraftsRef.current[week], metadata: draftMetadataRef.current[week] } : null;
                chosen = update(unkeptDraftsRef.current[week] ?? memory, null);
            }
            if (chosen) {
                if (inspected || !Object.hasOwn(unkeptStoredRevisionsRef.current, week)) {
                    unkeptStoredRevisionsRef.current[week] = inspected ? storedRevision : draftMetadataRef.current[week]?.revision ?? null;
                }
                unkeptDraftsRef.current[week] = chosen;
                draftWriteErrorRef.current = 'Could not keep a local copy. Keep this page open until you confirm your plan.';
            } else {
                draftWriteErrorRef.current = chosen === null
                    ? 'Could not discard the local copy. Your draft is still here. Please try again.'
                    : 'Could not update local drafts. Check your browser storage.';
            }
            publishDraftState({ drafts: planDraftsRef.current, metadata: draftMetadataRef.current, warning: storageWarningRef.current });
            return false;
        }
    }, [user, publishDraftState]);

    const resolveSavedVersion = useCallback((plan: MealPlan | null): SavedPlanVersion | null => {
        // A new draft starts from the saved version before our waiting ticks, then advances
        // only when acknowledgeOwnTicks verifies what the server actually kept.
        const id = plan?.id ?? '';
        return draftBaseVersion(plan, planTickBasesRef.current.get(id), ownVersionsRef.current.get(id), ownTicksRef.current.get(id));
    }, []);

    const acknowledgeOwnTicks = useCallback(async (planId: string, weekTap: number, before?: MealPlan) => {
        if (!user || !before || sessionRef.current !== user) return;
        try {
            const readSeq = planReadSeqRef.current;
            const read = planService.getMealPlan(user.uid, planId).then((week) => {
                // The Dashboard shows the week as it is saved, also when another device changed it.
                if (week && sessionRef.current === user && planReadSeqRef.current === readSeq
                    && weekTapRef.current === weekTap && stateRef.current.activePlan?.id === planId) {
                    dispatch({ type: 'SET_ACTIVE_PLAN', payload: week });
                }
                return week;
            });
            // Confirm Plan waits for this, so it must end. A late answer still reaches the Dashboard.
            const saved = await withTimeout(read, 'Meal plan load');
            if (!saved || sessionRef.current !== user) return;
            const ticks = new Map(ownTicksRef.current.get(planId));
            if (!matchesOwnSavedTicks(before, saved, ticks)) return;
            const version = getSavedPlanVersion(saved);
            // G35: no time stamp = another own tick still waits. That tick checks the week.
            if (!version || version.seconds === null) return;
            const startingVersion = resolveSavedVersion(before);
            const prior = ownVersionsRef.current.get(planId);
            const ancestors = prior?.kind === 'tick' && samePlanStructure(before, prior.plan)
                && (sameSavedPlanVersion(startingVersion, prior.version) || prior.ancestors.some(old => sameSavedPlanVersion(old, startingVersion)))
                ? [...prior.ancestors, prior.version, startingVersion] : [startingVersion];
            const own: OwnPlanVersion = { version, ancestors, plan: saved, ticks,
                serial: ++ownVersionSerialRef.current, kind: 'tick' };
            ownVersionsRef.current.set(planId, own);
            for (const week of Object.keys(planDraftsRef.current)) {
                persistDraftWeek(week, current => {
                    if (!current || !own.ancestors.some(old => sameSavedPlanVersion(old, current.metadata.baseVersion))) return undefined;
                    return { plan: applyDraftTicks(current.plan, ticks, current.metadata.tickIntents),
                        metadata: { ...current.metadata, baseVersion: version } };
                });
            }
        } catch {
            // An unverified version stays unchanged; a later Confirm asks before replacing it.
        }
    }, [user, persistDraftWeek, resolveSavedVersion]);
    // G-B: meal taps the server has not answered yet. See toggleMealCompletion.
    const mealTapRef = useRef(0);
    const pendingMealTicksRef = useRef<PendingMealTicks>(new Map());

    // Initial Data Load
    /**
     * AUD-015: this effect had no cleanup and no cancellation.
     *
     * The three reads are fired with Promise.allSettled and then dispatched. If
     * `user` changed while they were in flight -- sign out, sign in as someone
     * else -- the stale replies still landed, writing the previous account's
     * settings, plan and grocery list into the new account's state.
     *
     * Reproduced 3/3 with a 5s delay on the settings read: user B's dashboard
     * showed user A's calorie target. It is not merely theoretical, and it is a
     * cross-account leak rather than a cosmetic glitch.
     *
     * Two things are needed, and neither is sufficient alone:
     *   1. a cancellation flag checked before EVERY dispatch, so a late reply
     *      from the previous user is dropped;
     *   2. a state reset when the user changes, so the new user does not see the
     *      previous one's data during the gap before their own arrives.
     */
    useEffect(() => {
        let cancelled = false;

        if (!user) {
            dispatch({ type: 'SET_INITIAL_LOADING', payload: false });
            dispatch({ type: 'SET_LOADING_PLAN', payload: false });
            dispatch({ type: 'SET_LOADING_GROCERY', payload: false });
            return;
        }

        const uid = user.uid;
        const startSession = storeSessionRef.current;
        const weekStart = getWeekStartKey();
        const mySettingsSeq = ++settingsReadSeqRef.current;
        const myPlanSeq = ++planReadSeqRef.current;
        const myGrocerySeq = ++groceryReadSeqRef.current;

        // Reset planReady and groceryReady synchronously on initial/retry loads so
        // a replacement load (e.g. Retry Saved Data) never leaves stale readiness
        // active while the new reads are in flight.
        dispatch({ type: 'START_INITIAL_DATA_LOAD' });

        const reportPartialLoadError = () => {
            if (cancelled || storeSessionRef.current !== startSession) return;
            dispatch({
                type: 'SET_ERROR',
                payload: "Some saved data did not load. You can keep using the app and retry from the affected page."
            });
        };

        // 1. User Settings unlocks SavedDataGate as soon as it resolves without
        //    waiting for activePlan or groceryItems. Every dispatch checks `cancelled`
        //    and `settingsReadSeqRef` independently (AUD-015) so stale reads can never
        //    overwrite newer saves, and failed/missing reads during init failure never
        //    synthesize onboarding defaults.
        const trackedSettings = { uid, session: startSession, seq: mySettingsSeq };
        inFlightSettingsRef.current = trackedSettings;
        void withTimeout(userService.getUserSettings(uid), 'Settings load')
            .then((settings) => {
                if (inFlightSettingsRef.current === trackedSettings) inFlightSettingsRef.current = null;
                if (cancelled || !isCurrentReadSequence(storeSessionRef.current, startSession, settingsReadSeqRef.current, mySettingsSeq)) return;
                if (!settings && (initErrorRef.current || needsCrossSessionSettingsReconcileRef.current)) {
                    dispatch({
                        type: 'SET_SETTINGS_ERROR',
                        payload: 'We could not verify your latest saved settings. Retry to sync your account.',
                    });
                    reportPartialLoadError();
                    return;
                }
                needsCrossSessionSettingsReconcileRef.current = false;
                dispatch({
                    type: 'SET_USER_SETTINGS',
                    payload: settings ?? userService.createDefaultUserSettings(),
                });
                dispatch({ type: 'SET_INITIAL_LOADING', payload: false });
            })
            .catch((error) => {
                if (inFlightSettingsRef.current === trackedSettings) inFlightSettingsRef.current = null;
                if (cancelled || !isCurrentReadSequence(storeSessionRef.current, startSession, settingsReadSeqRef.current, mySettingsSeq)) return;
                console.error("Failed to load settings", error);
                reportPartialLoadError();
                dispatch({ type: 'SET_INITIAL_LOADING', payload: false });
            });

        // 2. Active Plan loads in parallel with its own readiness/error state and
        //    sequence guard so a delayed startup read can never overwrite a newer
        //    confirmed plan, meal tick, or refresh.
        const trackedPlan = { uid, session: startSession, seq: myPlanSeq };
        inFlightPlanRef.current = trackedPlan;
        void withTimeout(planService.getMealPlanByDate(uid, weekStart), 'Meal plan load')
            .then((plan) => {
                if (inFlightPlanRef.current === trackedPlan) inFlightPlanRef.current = null;
                if (cancelled || !isCurrentReadSequence(storeSessionRef.current, startSession, planReadSeqRef.current, myPlanSeq)) return;
                dispatch({ type: 'SET_ACTIVE_PLAN', payload: plan });
            })
            .catch((error) => {
                if (inFlightPlanRef.current === trackedPlan) inFlightPlanRef.current = null;
                if (cancelled || !isCurrentReadSequence(storeSessionRef.current, startSession, planReadSeqRef.current, myPlanSeq)) return;
                console.error("Failed to load plan", error);
                dispatch({ type: 'SET_PLAN_ERROR', payload: "Could not load your weekly plan. Please try again." });
                reportPartialLoadError();
            });

        // 3. Grocery List loads in parallel with sequence ordering and exposes its
        //    in-flight promise so GA3 ("Add to List") can await it without issuing
        //    a duplicate read.
        const groceryRequest: Promise<GroceryItem[] | null> = withTimeout(
            shoppingService.getGroceryList(uid),
            'Grocery list load',
        )
            .then((items) => {
                if (cancelled || !isCurrentReadSequence(storeSessionRef.current, startSession, groceryReadSeqRef.current, myGrocerySeq)) return null;
                dispatch({ type: 'SET_GROCERY_ITEMS', payload: items });
                return items;
            })
            .catch((error) => {
                if (cancelled || !isCurrentReadSequence(storeSessionRef.current, startSession, groceryReadSeqRef.current, myGrocerySeq)) return null;
                console.error("Failed to load grocery list", error);
                dispatch({ type: 'SET_GROCERY_ERROR', payload: "Could not load your grocery list. Please try again." });
                reportPartialLoadError();
                return null;
            });

        const trackedGrocery = { uid, session: startSession, seq: myGrocerySeq, promise: groceryRequest };
        inFlightGroceryRef.current = trackedGrocery;
        void groceryRequest.finally(() => {
            if (inFlightGroceryRef.current === trackedGrocery) {
                inFlightGroceryRef.current = null;
            }
        });

        return () => {
            cancelled = true;
            if (inFlightSettingsRef.current === trackedSettings) {
                inFlightSettingsRef.current = null;
            }
            if (inFlightPlanRef.current === trackedPlan) {
                inFlightPlanRef.current = null;
            }
            if (inFlightGroceryRef.current === trackedGrocery) {
                inFlightGroceryRef.current = null;
            }
        };
    }, [user, loadAttempt]);

    // When `Retry setup` recovers after an initialization error while the store
    // has no settings (and no initial/retry settings read is already in flight),
    // reconcile userSettings from the authoritative initialization result.
    // Guarded by `settingsReadSeqRef` so a delayed recovery response can never
    // overwrite a newer committed settings edit, onboarding completion, or check-in.
    useEffect(() => {
        const nextVersion = initRecoveryVersion ?? 0;
        if (nextVersion === prevRecoveryVersionRef.current) return;
        prevRecoveryVersionRef.current = nextVersion;
        if (!user) return;
        if (stateRef.current.userSettings !== null) return;
        if (inFlightSettingsRef.current?.uid === user.uid && inFlightSettingsRef.current.session === storeSessionRef.current) {
            return;
        }

        let cancelled = false;
        const uid = user.uid;
        const startSession = storeSessionRef.current;
        const mySettingsSeq = ++settingsReadSeqRef.current;
        const trackedSettings = { uid, session: startSession, seq: mySettingsSeq };
        inFlightSettingsRef.current = trackedSettings;
        void withTimeout(userService.getUserSettings(uid), 'Settings load')
            .then((settings) => {
                if (inFlightSettingsRef.current === trackedSettings) inFlightSettingsRef.current = null;
                if (cancelled || !isCurrentReadSequence(storeSessionRef.current, startSession, settingsReadSeqRef.current, mySettingsSeq)) return;
                if (settings) {
                    dispatch({ type: 'SET_USER_SETTINGS', payload: settings });
                }
                dispatch({ type: 'SET_INITIAL_LOADING', payload: false });
            })
            .catch((error) => {
                if (inFlightSettingsRef.current === trackedSettings) inFlightSettingsRef.current = null;
                if (cancelled || !isCurrentReadSequence(storeSessionRef.current, startSession, settingsReadSeqRef.current, mySettingsSeq)) return;
                console.error('Failed to reconcile settings after setup recovery', error);
            });

        return () => {
            cancelled = true;
            if (inFlightSettingsRef.current === trackedSettings) {
                inFlightSettingsRef.current = null;
            }
        };
    }, [initRecoveryVersion, user]);

    const startCrossSessionSettingsReconcile = useCallback((uid: string, startSession: number) => {
        if (storeSessionRef.current !== startSession) return;
        needsCrossSessionSettingsReconcileRef.current = true;
        const mySettingsSeq = ++settingsReadSeqRef.current;
        const trackedSettings = { uid, session: startSession, seq: mySettingsSeq };
        inFlightSettingsRef.current = trackedSettings;
        void withTimeout(userService.getUserSettings(uid), 'Settings load')
            .then((settings) => {
                if (inFlightSettingsRef.current === trackedSettings) inFlightSettingsRef.current = null;
                if (!isCurrentReadSequence(storeSessionRef.current, startSession, settingsReadSeqRef.current, mySettingsSeq)) return;
                if (settings && !isIncompleteReplacementSettings(stateRef.current.userSettings, settings)) {
                    needsCrossSessionSettingsReconcileRef.current = false;
                    dispatch({ type: 'SET_USER_SETTINGS', payload: settings });
                    dispatch({ type: 'SET_INITIAL_LOADING', payload: false });
                    return;
                }
                // Never synthesize onboarding defaults from a missing settings record
                // or replace a previously verified profile with a partial map recreated
                // by an unrelated merge; preserve existing settings and keep recovery
                // visible until authoritative verification succeeds.
                dispatch({
                    type: 'SET_SETTINGS_ERROR',
                    payload: 'We could not verify your latest saved settings. Retry to sync your account.',
                });
            })
            .catch((error) => {
                if (inFlightSettingsRef.current === trackedSettings) inFlightSettingsRef.current = null;
                if (!isCurrentReadSequence(storeSessionRef.current, startSession, settingsReadSeqRef.current, mySettingsSeq)) return;
                console.error('Failed to reconcile committed settings from prior session', error);
                dispatch({
                    type: 'SET_SETTINGS_ERROR',
                    payload: 'We could not refresh your latest saved settings. Retry to sync your account.',
                });
            });
    }, []);

    const retrySettingsReconcile = useCallback(() => {
        if (!user || sessionRef.current !== user) return;
        startCrossSessionSettingsReconcile(user.uid, storeSessionRef.current);
    }, [user, startCrossSessionSettingsReconcile]);

    // Reconcile when a settings or weight check-in write started in a prior
    // session (e.g. `A -> pending save -> sign out -> A`) finishes committing
    // after the replacement session loaded the earlier committed document.
    // Same-session saves already merge directly, and other-account commits are ignored.
    useEffect(() => {
        if (!user) return;
        const uid = user.uid;
        const startSession = storeSessionRef.current;
        let cancelled = false;
        const unsubscribe = subscribeUserSettingsCommitted((committedUid, originSession) => {
            if (cancelled || committedUid !== uid) return;
            if (originSession === startSession) return;
            startCrossSessionSettingsReconcile(uid, startSession);
        });
        return () => {
            cancelled = true;
            unsubscribe();
        };
    }, [user, startCrossSessionSettingsReconcile]);

    // Actions
    // AUD-017: this refused to run without an existing plan and refetched by
    // activePlan.id, so it could only ever refresh a plan it already had. Every
    // rollback path in this store calls refreshPlan() on failure -- so when
    // there was no activePlan, every one of those rollbacks was a no-op.
    const refreshPlan = useCallback(async () => {
        if (!user || sessionRef.current !== user) return;
        const startSession = storeSessionRef.current;
        const myPlanSeq = ++planReadSeqRef.current;
        const trackedPlan = { uid: user.uid, session: startSession, seq: myPlanSeq };
        inFlightPlanRef.current = trackedPlan;
        dispatch({ type: 'SET_LOADING_PLAN', payload: true });
        try {
            const activePlan = stateRef.current.activePlan;
            const plan = await withTimeout(
                activePlan?.id
                    ? planService.getMealPlan(user.uid, activePlan.id)
                    : planService.getMealPlanByDate(user.uid, getWeekStartKey()),
                'Meal plan load',
            );
            if (inFlightPlanRef.current === trackedPlan) inFlightPlanRef.current = null;
            if (sessionRef.current !== user || !isCurrentReadSequence(storeSessionRef.current, startSession, planReadSeqRef.current, myPlanSeq)) return;
            dispatch({ type: 'SET_ACTIVE_PLAN', payload: plan });
        } catch (err) {
            if (inFlightPlanRef.current === trackedPlan) inFlightPlanRef.current = null;
            if (sessionRef.current !== user || !isCurrentReadSequence(storeSessionRef.current, startSession, planReadSeqRef.current, myPlanSeq)) return;
            console.error(err);
            dispatch({ type: 'SET_PLAN_ERROR', payload: "Could not load your weekly plan. Please try again." });
        }
    }, [user]);

    const refreshGrocery = useCallback(async (options?: { reuseInFlight?: boolean }): Promise<GroceryItem[] | null> => {
        if (!user || sessionRef.current !== user) return null;
        const startSession = storeSessionRef.current;
        if (
            options?.reuseInFlight &&
            inFlightGroceryRef.current &&
            inFlightGroceryRef.current.uid === user.uid &&
            inFlightGroceryRef.current.session === startSession &&
            inFlightGroceryRef.current.seq === groceryReadSeqRef.current
        ) {
            return inFlightGroceryRef.current.promise;
        }
        const myGrocerySeq = ++groceryReadSeqRef.current;
        dispatch({ type: 'SET_LOADING_GROCERY', payload: true });
        const request = withTimeout(shoppingService.getGroceryList(user.uid), 'Grocery list load')
            .then((list) => {
                if (sessionRef.current !== user || !isCurrentReadSequence(storeSessionRef.current, startSession, groceryReadSeqRef.current, myGrocerySeq)) return null;
                dispatch({ type: 'SET_GROCERY_ITEMS', payload: list });
                return list;
            })
            .catch((err) => {
                if (sessionRef.current !== user || !isCurrentReadSequence(storeSessionRef.current, startSession, groceryReadSeqRef.current, myGrocerySeq)) return null;
                console.error(err);
                dispatch({ type: 'SET_GROCERY_ERROR', payload: "Could not load your grocery list. Please try again." });
                return null;
            });
        const tracked = { uid: user.uid, session: startSession, seq: myGrocerySeq, promise: request };
        inFlightGroceryRef.current = tracked;
        void request.finally(() => {
            if (inFlightGroceryRef.current === tracked) {
                inFlightGroceryRef.current = null;
            }
        });
        return request;
    }, [user]);

    const updatePlan = useCallback(async (updates: Partial<MealPlan>) => {
        const activePlan = stateRef.current.activePlan;
        if (!user || sessionRef.current !== user || !activePlan?.id) return;
        planReadSeqRef.current += 1;

        // Optimistic update (shallow merge for responsiveness)
        const updatedPlan = { ...activePlan, ...updates } as MealPlan;
        dispatch({ type: 'UPDATE_PLAN_OPTIMISTIC', payload: updatedPlan });

        try {
            await trackSave(planService.updateMealPlan(user.uid, activePlan.id, updates));
        } catch (err) {
            console.error("Failed to update plan", err);
            // Revert or fetch fresh on error
            refreshPlan();
        }
    }, [user, refreshPlan]);

    const performMealTick = useCallback(async (planId: string, mealId: string, isEaten: boolean, before?: MealPlan) => {
        if (!user || sessionRef.current !== user || !planId) return false;
        const affectsCurrentWeek = before?.weekStart === getWeekStartKey() || stateRef.current.activePlan?.id === planId;
        const supersededPlanRead = affectsCurrentWeek && (inFlightPlanRef.current !== null || !stateRef.current.planReady);
        if (affectsCurrentWeek) {
            // Prevent a delayed pre-tick startup/refresh plan read from overwriting
            // this tick with stale uneaten state on Dashboard.
            planReadSeqRef.current += 1;
            weekTapRef.current += 1;
            if (supersededPlanRead) {
                inFlightPlanRef.current = null;
                if (!stateRef.current.planReady) {
                    dispatch({ type: 'SET_LOADING_PLAN', payload: false });
                }
            }
        }
        const weekTap = weekTapRef.current;
        const ownTicks = ownTicksRef.current.get(planId) ?? new Map<string, boolean>();
        ownTicks.set(mealId, isEaten);
        ownTicksRef.current.set(planId, ownTicks);

        /**
         * AUD-132: the write follows the plan on screen, not the store's
         * activePlan.
         *
         * activePlan is always the CURRENT week -- the initial load asks for
         * getWeekStartKey() -- and the planner only called this when the two
         * matched. A tick on last week or next week therefore changed the
         * screen and was never sent. Ticking also does not mark the planner
         * dirty, so Confirm Plan stayed disabled and there was no way to save
         * it by hand either: the tick simply vanished on reload.
         *
         * AUD-016: the meal is found by id, so there is no day index left to go
         * out of range.
         */
        dispatch({ type: 'SET_MEAL_EATEN', payload: { planId, mealId, isEaten } });

        /**
         * G-B: a refused tick used to stay on screen. The catch only refreshed
         * activePlan, and the planner shows its draft first, so the tick stayed
         * with no message -- and the next Confirm Plan saved it. Undo only this
         * meal, in the draft too, unless a newer tap on it is still waiting.
         *
         * Offline is not a refusal: the write waits in the queue and this await
         * simply has not finished, so nothing is undone.
         */
        const key = `${planId}/${mealId}`;
        const localTick = before ? draftMetadataRef.current[before.weekStart]?.tickIntents[mealId] : undefined;
        const tap = ++mealTapRef.current;
        startMealTick(pendingMealTicksRef.current, key, tap, !isEaten);
        try {
            // AUD-022: one key of the mealStatus map, no day index needed.
            await trackSave(planService.toggleMealStatus(user.uid, planId, mealId, isEaten));
            settleMealTick(pendingMealTicksRef.current, key, tap, true, isEaten);
            // Reconcile the superseded startup plan read immediately (bounded by
            // refreshPlan's 10s timeout) instead of waiting on unbounded acknowledgeOwnTicks.
            if (supersededPlanRead && sessionRef.current === user) {
                void refreshPlan();
            }
            await acknowledgeOwnTicks(planId, weekTap, before);
            return true;
        } catch (err) {
            console.error(err);
            const saved = settleMealTick(pendingMealTicksRef.current, key, tap, false, isEaten);
            if (saved === null) return true;
            // AUD-015: never write a late answer into the next account's state.
            if (sessionRef.current === user) {
                dispatch({ type: 'SET_MEAL_EATEN', payload: { planId, mealId, isEaten: saved } });
                ownTicks.set(mealId, saved);
                // Persist the rollback only when no newer local tap, in any tab, owns it.
                for (const [week, plan] of Object.entries(planDraftsRef.current)) {
                    if (plan.id !== planId) continue;
                    persistDraftWeek(week, current => {
                        if (!current || current.plan.id !== planId || current.metadata.tickIntents[mealId] !== localTick) return undefined;
                        return { ...current, plan: withMealEaten(current.plan, mealId, saved) };
                    });
                }
                if (supersededPlanRead) {
                    void refreshPlan();
                }
                await acknowledgeOwnTicks(planId, weekTap, before ? withMealEaten(before, mealId, saved) : undefined);
            }
            return false;
        }
    }, [user, persistDraftWeek, acknowledgeOwnTicks, refreshPlan]);

    const toggleMealCompletion = useCallback((planId: string, mealId: string, isEaten: boolean, before?: MealPlan) => {
        const tasks = planTickTasksRef.current.get(planId) ?? new Set<Promise<boolean>>();
        if (tasks.size === 0) {
            // G35: earlier ticks are answered. Replaying them could undo a newer tick of another device.
            ownTicksRef.current.delete(planId);
            if (before) planTickBasesRef.current.set(planId, before);
        }
        const task = performMealTick(planId, mealId, isEaten, before);
        tasks.add(task);
        planTickTasksRef.current.set(planId, tasks);
        const settled = () => {
            tasks.delete(task);
            if (tasks.size === 0 && planTickTasksRef.current.get(planId) === tasks) {
                planTickTasksRef.current.delete(planId);
                planTickBasesRef.current.delete(planId);
                // G35: the server has answered every tick. The open planner reads the week
                // once more, so it shows what is really saved, also from another device.
                dispatch({ type: 'READ_PLAN_AGAIN' });
            }
        };
        void task.then(settled, settled);
        return task;
    }, [performMealTick]);

    const toggleGroceryCheck = useCallback(async (itemId: string, isChecked: boolean) => {
        if (!user || sessionRef.current !== user) return false;
        const supersededRefresh = inFlightGroceryRef.current !== null;
        groceryReadSeqRef.current += 1;
        if (supersededRefresh) {
            // A grocery refresh (e.g. post-Add-to-List) was still in flight; mark
            // readiness unverified so GA3 cannot trust the pre-refresh list, and
            // reconcile once this tick settles.
            inFlightGroceryRef.current = null;
            dispatch({ type: 'SET_GROCERY_UNVERIFIED' });
        }

        // AUD-018: the reducer computes this, so two quick taps cannot both read
        // the same stale list and have the second overwrite the first.
        dispatch({ type: 'TOGGLE_GROCERY_OPTIMISTIC', payload: { itemId, isChecked } });

        try {
            await trackSave(shoppingService.toggleGroceryItem(user.uid, itemId, isChecked));
            if (supersededRefresh && sessionRef.current === user) {
                await refreshGrocery();
            }
            return true;
        } catch (err) {
            console.error(err);
            await refreshGrocery();
            return false;
        }
    }, [user, refreshGrocery]);

    const addGroceryItem = useCallback(async (item: Omit<GroceryItem, 'id'>) => {
        if (!user || sessionRef.current !== user) return false;
        if (inFlightGroceryRef.current !== null) {
            groceryReadSeqRef.current += 1;
            inFlightGroceryRef.current = null;
            dispatch({ type: 'SET_GROCERY_UNVERIFIED' });
        }

        try {
            await trackSave(shoppingService.addGroceryItem(user.uid, item));
            if (sessionRef.current === user) {
                // Mark unverified until the post-write refresh returns so
                // ShoppingList never shows a false empty state and GA3 waits.
                dispatch({ type: 'SET_GROCERY_UNVERIFIED' });
            }
            await refreshGrocery();
            return true;
        } catch (err) {
            console.error(err);
            await refreshGrocery(); // Revert
            return false;
        }
    }, [user, refreshGrocery]);

    const deleteGroceryItem = useCallback(async (itemId: string) => {
        if (!user || sessionRef.current !== user) return false;
        const supersededRefresh = inFlightGroceryRef.current !== null;
        groceryReadSeqRef.current += 1;
        if (supersededRefresh) {
            inFlightGroceryRef.current = null;
            dispatch({ type: 'SET_GROCERY_UNVERIFIED' });
        }
        // AUD-018: as above.
        dispatch({ type: 'REMOVE_GROCERY_OPTIMISTIC', payload: { itemId } });

        try {
            await trackSave(shoppingService.deleteGroceryItem(user.uid, itemId));
            if (supersededRefresh && sessionRef.current === user) {
                await refreshGrocery();
            }
            return true;
        } catch (err) {
            console.error(err);
            await refreshGrocery();
            return false;
        }
    }, [user, refreshGrocery]);

    // N5: no optimistic update. The list is read again after the delete, and also when it failed.
    const clearCheckedGroceryItems = useCallback(async () => {
        if (!user || sessionRef.current !== user) return false;
        if (inFlightGroceryRef.current !== null) {
            groceryReadSeqRef.current += 1;
            inFlightGroceryRef.current = null;
            dispatch({ type: 'SET_GROCERY_UNVERIFIED' });
        }

        try {
            await trackSave(shoppingService.clearCheckedItems(user.uid));
            if (sessionRef.current === user) {
                dispatch({ type: 'SET_GROCERY_UNVERIFIED' });
            }
            await refreshGrocery();
            return true;
        } catch (err) {
            console.error(err);
            await refreshGrocery();
            return false;
        }
    }, [user, refreshGrocery]);

    const setSelectedDay = useCallback((date: string) => {
        dispatch({ type: 'SET_SELECTED_DAY', payload: date });
    }, []);

    const setDraftPlan = useCallback((plan: MealPlan | null, options: PlanDraftOptions = {}) => {
        if (!user || sessionRef.current !== user) return;
        if (!options.transient) {
            const week = options.weekStart ?? plan?.weekStart ?? stateRef.current.draftPlan?.weekStart;
            if (!week) return;
            const lease = pendingPlanConfirmsRef.current.get(`${user.uid}/${week}`);
            if (!plan && lease) return;
            if (options.expectedPlan && planDraftsRef.current[week] !== options.expectedPlan) return;
            const previous = Object.hasOwn(options, 'sourceMetadata') ? options.sourceMetadata : draftMetadataRef.current[week];
            const revision = crypto.randomUUID();
            if (lease && previous && lease.revisions.has(previous.revision)) lease.revisions.add(revision);
            const next = plan ? {
                plan,
                metadata: {
                    baseVersion: previous ? previous.baseVersion : resolveSavedVersion(options.basePlan ?? plan),
                    revision,
                    tickIntents: { ...previous?.tickIntents, ...(options.localTick && { [options.localTick]: crypto.randomUUID() }) },
                },
            } : null;
            const kept = persistDraftWeek(week, () => next);
            if (!plan && !kept) return;
        }
        dispatch({ type: 'SET_DRAFT_PLAN', payload: plan });
    }, [user, persistDraftWeek, resolveSavedVersion]);

    const confirmPlan = useCallback(async (snapshot: MealPlan, replacement?: SavedPlanVersion | null): Promise<MealPlan | null> => {
        if (!user || sessionRef.current !== user) return null;
        const week = snapshot.weekStart;
        const key = `${user.uid}/${week}`;
        const metadata = draftMetadataRef.current[week];
        if (!metadata || pendingPlanConfirmsRef.current.has(key)) return null;
        const lease = { revisions: new Set([metadata.revision]) };
        pendingPlanConfirmsRef.current.set(key, lease);
        dispatch({ type: 'SET_CONFIRMING_PLAN', payload: { week, saving: true } });
        const planId = metadata.baseVersion?.id ?? snapshot.id ?? '';
        const ticks = [...(planTickTasksRef.current.get(planId) ?? [])];
        const waiting = ownTicksRef.current.get(planId) ?? new Map<string, boolean>();
        const startingSerial = ownVersionSerialRef.current;
        try {
            await Promise.allSettled(ticks);
            if (sessionRef.current !== user) return null;
            let plan = snapshot;
            let expectedVersion = replacement === undefined ? metadata.baseVersion : replacement;
            if (ticks.length) {
                plan = applyDraftTicks(plan, waiting, metadata.tickIntents);
                const own = ownVersionsRef.current.get(planId);
                if (own?.kind === 'tick' && own.serial > startingSerial
                    && own.ancestors.some(old => sameSavedPlanVersion(old, expectedVersion))) expectedVersion = own.version;
            }
            const input = planSaveInput(plan);
            const result: { version?: CommittedPlanVersion } = {};
            // This draft is durable locally; only failed local writes need the leave guard.
            const id = await planService.saveMealPlan(user.uid, input, {
                expectedVersion, onCommitted: version => { result.version = version; },
            });
            if (sessionRef.current !== user) return null;
            const version = result.version;
            if (!version) throw new Error('The saved plan version was not returned');
            const savedPlan: MealPlan = { ...plan, ...input, id,
                mealStatus: extractMealStatus(input).mealStatus,
                updatedAt: new Timestamp(version.seconds, version.nanoseconds) };
            ownVersionsRef.current.set(id, {
                version, ancestors: [metadata.baseVersion, expectedVersion], plan: savedPlan, ticks: new Map(),
                serial: ++ownVersionSerialRef.current, kind: 'confirm',
            });
            persistDraftWeek(week, (current, stored) => {
                if (!current) return undefined;
                if (current.metadata.revision === metadata.revision) {
                    const memory = unkeptDraftsRef.current[week];
                    if (memory && stored && stored.metadata.revision !== metadata.revision
                        && stored.metadata.revision !== unkeptStoredRevisionsRef.current[week]) return stored;
                    return null;
                }
                if (!lease.revisions.has(current.metadata.revision)) return undefined;
                return { plan: { ...current.plan, id }, metadata: { ...current.metadata, baseVersion: version } };
            });
            if (savedPlan.weekStart === getWeekStartKey()) {
                // Supersede any delayed startup/refresh plan read so it cannot
                // overwrite this newly confirmed current-week plan.
                planReadSeqRef.current += 1;
            }
            dispatch({ type: 'SET_PLAN_SAVED', payload: savedPlan });
            return savedPlan;
        } finally {
            if (pendingPlanConfirmsRef.current.get(key) === lease) pendingPlanConfirmsRef.current.delete(key);
            if (sessionRef.current === user) dispatch({ type: 'SET_CONFIRMING_PLAN', payload: { week, saving: false } });
        }
    }, [user, persistDraftWeek]);

    // Another device can have saved other settings since this page read them. Read once more after
    // a save, so every page shows what is saved. If this read fails, nothing changes: the save is done.
    const readSettingsAgain = useCallback((uid: string, session: number) => {
        const readSeq = settingsReadSeqRef.current;
        void userService.getUserSettings(uid).then((saved) => {
            if (!isCurrentReadSequence(storeSessionRef.current, session, settingsReadSeqRef.current, readSeq)) return;
            if (saved && !isIncompleteReplacementSettings(stateRef.current.userSettings, saved)) {
                dispatch({ type: 'SET_USER_SETTINGS', payload: saved });
            }
        }).catch(() => undefined);
    }, []);

    const updateSettings = useCallback(async (settings: Partial<UserSettings>) => {
        const assertSession = () => {
            if (!user || sessionRef.current !== user || auth.currentUser !== user) {
                throw new Error('Your sign-in changed. Please retry from your current account.');
            }
        };
        assertSession();
        const originSession = storeSessionRef.current;
        const sent = withGoalStart(stateRef.current.userSettings, settings);
        await withSettingsWriteOrigin(originSession, () => userService.updateUserSettings(user!.uid, sent));
        assertSession();
        const hadPendingCrossSessionReconcile = needsCrossSessionSettingsReconcileRef.current;
        // Supersede any earlier settings read/reconciliation so a late response
        // can never overwrite this committed edit or reopen completed onboarding.
        settingsReadSeqRef.current += 1;
        // Publishing completion early unmounts onboarding and destroys its
        // draft on rejection. Merge only the committed fields into current state.
        dispatch({ type: 'MERGE_USER_SETTINGS', payload: sent });
        if (hadPendingCrossSessionReconcile) {
            // A partial save superseded an outstanding cross-session reconciliation;
            // schedule a fresh authoritative read after this commit so unrelated
            // fields from the earlier cross-session write also reach the store.
            startCrossSessionSettingsReconcile(user!.uid, originSession);
        } else readSettingsAgain(user!.uid, originSession);
    }, [user, startCrossSessionSettingsReconcile, readSettingsAgain]);

    const saveCheckIn = useCallback(async (data: userService.WeightCheckIn) => {
        if (!user || sessionRef.current !== user || auth.currentUser !== user) {
            throw new Error('Your sign-in changed. Please retry from your current account.');
        }
        const originSession = storeSessionRef.current;
        await withSettingsWriteOrigin(originSession, () => userService.saveWeightCheckIn(user.uid, data));
        if (sessionRef.current !== user || auth.currentUser !== user) {
            throw new Error('Your sign-in changed. Please retry from your current account.');
        }
        const hadPendingCrossSessionReconcile = needsCrossSessionSettingsReconcileRef.current;
        settingsReadSeqRef.current += 1;
        dispatch({ type: 'MERGE_USER_SETTINGS', payload: { currentWeight: data.weight } });
        if (hadPendingCrossSessionReconcile) {
            startCrossSessionSettingsReconcile(user.uid, originSession);
        } else readSettingsAgain(user.uid, originSession);
    }, [user, startCrossSessionSettingsReconcile, readSettingsAgain]);

    // AUD-014: every action above now has a stable identity, so this value only
    // changes when the state it exposes actually changes.
    const value = useMemo(() => ({
        ...state,
        refreshPlan,
        refreshGrocery,
        updatePlan,
        toggleMealCompletion,
        toggleGroceryCheck,
        addGroceryItem,
        deleteGroceryItem,
        clearCheckedGroceryItems,
        setSelectedDay,
        setDraftPlan,
        confirmPlan,
        updateSettings,
        saveCheckIn,
        retrySavedData,
        retrySettingsReconcile,
    }), [
        state,
        refreshPlan,
        refreshGrocery,
        updatePlan,
        toggleMealCompletion,
        toggleGroceryCheck,
        addGroceryItem,
        deleteGroceryItem,
        clearCheckedGroceryItems,
        setSelectedDay,
        setDraftPlan,
        confirmPlan,
        updateSettings,
        saveCheckIn,
        retrySavedData,
        retrySettingsReconcile,
    ]);

    return (
        <AppContext.Provider value={value}>
            {children}
        </AppContext.Provider>
    );
}

export function useAppStore() {
    const context = useContext(AppContext);
    if (context === undefined) {
        throw new Error('useAppStore must be used within an AppProvider');
    }
    return context;
}
